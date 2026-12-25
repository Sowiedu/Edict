// =============================================================================
// End-to-End Integration Tests: Rattle-Beater Verification & Codegen Pipeline
// =============================================================================
// Exercises the full wired pipeline:
//   compact auto-ID AST → check() (contracts + record invariants + termination
//   + proven-safe bounds-check analysis + cryptographic VerificationVerdict)
//   → compile() (Stage 2 clean multi-export + Stage 0 bounds-check erasure)
//   → generateTsBridge()

import { describe, it, expect } from "vitest";
import {
    check,
    compile,
    compileWithSelfHosted,
    verifyVerdictIntegrity,
    generateTsBridge,
    verifyRecordInvariants,
    runDirect,
} from "../../src/index.js";
import type { EdictModule } from "../../src/ast/nodes.js";

describe("Rattle-Beater E2E Pipeline (check → verdict → compile → bridge)", () => {
    it("certifies a compact auto-ID module with total:true, record invariants, proven-safe array_get, and multi-export", async () => {
        const compactMod = {
            k: "mod",
            n: "rattle_beater_e2e",
            im: [],
            ds: [
                {
                    k: "rec",
                    n: "Bounds",
                    fs: [
                        { k: "f", n: "lo", t: { k: "b", n: "Int" } },
                        { k: "f", n: "hi", t: { k: "b", n: "Int" } },
                        { k: "f", n: "tag", t: { k: "b", n: "String" } },
                    ],
                    invariants: [
                        {
                            k: "post",
                            cd: {
                                k: "bin",
                                op: "<=",
                                l: { k: "id", n: "lo" },
                                r: { k: "id", n: "hi" },
                            },
                        },
                        {
                            k: "post",
                            cd: {
                                k: "bin",
                                op: ">=",
                                l: { k: "c", fn: { k: "id", n: "string_length" }, as: [{ k: "id", n: "tag" }] },
                                r: { k: "lit", v: 1 },
                            },
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "sum_to",
                    ex: true,
                    total: true,
                    ps: [{ k: "p", n: "n", t: { k: "b", n: "Int" } }],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [
                        {
                            k: "pre",
                            cd: { k: "bin", op: ">=", l: { k: "id", n: "n" }, r: { k: "lit", v: 0 } },
                        },
                    ],
                    b: [
                        {
                            k: "if",
                            cd: { k: "bin", op: "<=", l: { k: "id", n: "n" }, r: { k: "lit", v: 0 } },
                            th: [{ k: "lit", v: 0 }],
                            el: [
                                {
                                    k: "bin",
                                    op: "+",
                                    l: { k: "id", n: "n" },
                                    r: {
                                        k: "c",
                                        fn: { k: "id", n: "sum_to" },
                                        as: [{ k: "bin", op: "-", l: { k: "id", n: "n" }, r: { k: "lit", v: 1 } }],
                                    },
                                },
                            ],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "make_bounds",
                    ex: true,
                    total: true,
                    ps: [
                        { k: "p", n: "a", t: { k: "b", n: "Int" } },
                        { k: "p", n: "b", t: { k: "b", n: "Int" } },
                    ],
                    fx: ["pure"],
                    rt: { k: "n", n: "Bounds" },
                    ct: [],
                    b: [
                        {
                            k: "if",
                            cd: { k: "bin", op: "<=", l: { k: "id", n: "a" }, r: { k: "id", n: "b" } },
                            th: [
                                {
                                    k: "rexp",
                                    n: "Bounds",
                                    fs: [
                                        { k: "fi", n: "lo", v: { k: "id", n: "a" } },
                                        { k: "fi", n: "hi", v: { k: "id", n: "b" } },
                                        { k: "fi", n: "tag", v: { k: "lit", v: "ok" } },
                                    ],
                                },
                            ],
                            el: [
                                {
                                    k: "rexp",
                                    n: "Bounds",
                                    fs: [
                                        { k: "fi", n: "lo", v: { k: "id", n: "b" } },
                                        { k: "fi", n: "hi", v: { k: "id", n: "a" } },
                                        { k: "fi", n: "tag", v: { k: "lit", v: "swapped" } },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "safe_lookup",
                    ex: true,
                    total: true,
                    ps: [{ k: "p", n: "idx", t: { k: "b", n: "Int" } }],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [
                        {
                            k: "let",
                            n: "xs",
                            t: { k: "arr", element: { k: "b", n: "Int" } },
                            v: { k: "arr", es: [{ k: "lit", v: 10 }, { k: "lit", v: 20 }, { k: "lit", v: 30 }] },
                        },
                        {
                            k: "if",
                            cd: {
                                k: "bin",
                                op: "and",
                                l: { k: "bin", op: ">=", l: { k: "id", n: "idx" }, r: { k: "lit", v: 0 } },
                                r: {
                                    k: "bin",
                                    op: "<",
                                    l: { k: "id", n: "idx" },
                                    r: { k: "c", fn: { k: "id", n: "array_length" }, as: [{ k: "id", n: "xs" }] },
                                },
                            },
                            th: [
                                {
                                    k: "c",
                                    fn: { k: "id", n: "array_get" },
                                    as: [{ k: "id", n: "xs" }, { k: "id", n: "idx" }],
                                },
                            ],
                            el: [{ k: "lit", v: -1 }],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "main",
                    total: true,
                    ps: [],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [
                        {
                            k: "bin",
                            op: "+",
                            l: { k: "c", fn: { k: "id", n: "sum_to" }, as: [{ k: "lit", v: 5 }] },
                            r: { k: "c", fn: { k: "id", n: "safe_lookup" }, as: [{ k: "lit", v: 2 }] },
                        },
                    ],
                },
            ],
        };

        const ck = await check(compactMod);
        expect(ck.ok).toBe(true);
        expect(ck.verdict).toBeDefined();
        expect(ck.verdict!.status).toBe("verified");
        expect(ck.verdict!.guarantees.zeroImportWasm).toBe(true);
        expect(ck.verdict!.guarantees.deterministic).toBe(true);
        expect(ck.verdict!.guarantees.totalFunctions).toContain("sum_to");
        expect(ck.verdict!.guarantees.totalFunctions).toContain("safe_lookup");
        expect(ck.verdict!.guarantees.boundsChecksEliminated).toBeGreaterThanOrEqual(1);
        expect(ck.provenSafeNodes?.size).toBeGreaterThanOrEqual(1);
        expect(verifyVerdictIntegrity(ck.module!, ck.verdict!)).toBe(true);

        // Compile with bounds-check erasure (Stage 0) and Stage 2 compact AST directly
        const erased = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            provenSafeNodes: ck.provenSafeNodes,
            emitWat: true,
        });
        expect(erased.ok).toBe(true);
        if (erased.ok) {
            expect(erased.wat).not.toContain("call $array_get");
            const r = await runDirect(erased.wasm, "main");
            expect(r.returnValue).toBe(45); // sum_to(5)=15 + safe_lookup(2)=30
        }

        // Stage 2 directly accepts compact auto-ID AST and emits 0-import multi-export WASM
        const sh = compileWithSelfHosted(compactMod as unknown as EdictModule);
        expect(sh).not.toBeNull();
        expect(sh!.ok).toBe(true);
        if (sh && sh.ok) {
            const wasmMod = new WebAssembly.Module(sh.wasm);
            expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);
            const inst = new WebAssembly.Instance(wasmMod);
            expect((inst.exports.sum_to as (n: number) => number)(5)).toBe(15);
            expect((inst.exports.safe_lookup as (i: number) => number)(1)).toBe(20);
            expect((inst.exports.main as () => number)()).toBe(45);
        }

        // Generated TS bridge has zero external imports and includes all 3 exports
        const bridgeTs = generateTsBridge(ck.module!);
        expect(bridgeTs).not.toMatch(/from\s+["']edict-lang/);
        expect(bridgeTs).toContain("sum_to(");
        expect(bridgeTs).toContain("make_bounds(");
        expect(bridgeTs).toContain("safe_lookup(");
    });

    it("check() rejects violated record invariants (including Z3 nonlinear fallback, match/block/let sites)", async () => {
        const badMod: EdictModule = {
            kind: "module",
            id: "mod-bad-inv",
            name: "bad_inv",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-sq",
                    name: "Square",
                    fields: [
                        { kind: "field", id: "f-x", name: "x", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-y", name: "y", type: { kind: "basic", name: "Int" } },
                    ],
                    invariants: [
                        {
                            kind: "post",
                            id: "inv-sq",
                            condition: {
                                kind: "binop",
                                id: "b-eq",
                                op: "==",
                                left: {
                                    kind: "binop",
                                    id: "b-mul",
                                    op: "*",
                                    left: { kind: "ident", id: "i-x1", name: "x" },
                                    right: { kind: "ident", id: "i-x2", name: "x" },
                                },
                                right: { kind: "ident", id: "i-y", name: "y" },
                            },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-mk",
                    name: "make_bad",
                    params: [{ kind: "param", id: "p-a", name: "a", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "named", name: "Square" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-k",
                            name: "k",
                            type: { kind: "basic", name: "Int" },
                            value: { kind: "binop", id: "b-add", op: "+", left: { kind: "ident", id: "i-a", name: "a" }, right: { kind: "literal", id: "l-1", value: 1 } },
                        },
                        {
                            kind: "match",
                            id: "m-1",
                            target: { kind: "ident", id: "i-a2", name: "a" },
                            arms: [
                                {
                                    kind: "arm",
                                    id: "arm-0",
                                    pattern: { kind: "literal_pattern", value: 0 },
                                    body: [
                                        {
                                            kind: "block",
                                            id: "blk-0",
                                            body: [
                                                {
                                                    kind: "record_expr",
                                                    id: "re-good",
                                                    name: "Square",
                                                    fields: [
                                                        { kind: "field_init", name: "x", value: { kind: "literal", id: "l-0a", value: 0 } },
                                                        { kind: "field_init", name: "y", value: { kind: "literal", id: "l-0b", value: 0 } },
                                                    ],
                                                },
                                            ],
                                        },
                                    ],
                                },
                                {
                                    kind: "arm",
                                    id: "arm-w",
                                    pattern: { kind: "wildcard" },
                                    body: [
                                        {
                                            kind: "record_expr",
                                            id: "re-bad",
                                            name: "Square",
                                            fields: [
                                                { kind: "field_init", name: "x", value: { kind: "ident", id: "i-k", name: "k" } },
                                                { kind: "field_init", name: "y", value: { kind: "ident", id: "i-a3", name: "a" } },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const res = await check(badMod);
        expect(res.ok).toBe(false);
        expect(res.errors[0]!.error).toBe("record_invariant_violation");
    });

    it("check() rejects non-terminating total: true function", async () => {
        const badTotal: EdictModule = {
            kind: "module",
            id: "mod-bad-tot",
            name: "bad_tot",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-loop",
                    name: "loop_forever",
                    total: true,
                    params: [{ kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "c-rec",
                            fn: { kind: "ident", id: "i-self", name: "loop_forever" },
                            args: [{ kind: "binop", id: "b-inc", op: "+", left: { kind: "ident", id: "i-n", name: "n" }, right: { kind: "literal", id: "l-1", value: 1 } }],
                        },
                    ],
                },
            ],
        };

        const res = await check(badTotal);
        expect(res.ok).toBe(false);
        expect(res.errors[0]!.error).toBe("termination_not_proven");
    });

    it("handles record invariants with string param propagation, enum fields, arrays, and non-boolean/unsupported errors", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-extra-inv",
            name: "extra_inv",
            imports: [],
            definitions: [
                {
                    kind: "enum",
                    id: "en-st",
                    name: "Status",
                    variants: [
                        { kind: "variant", id: "v-ok", name: "OkStatus", fields: [] },
                        { kind: "variant", id: "v-bad", name: "BadStatus", fields: [] },
                    ],
                },
                {
                    kind: "record",
                    id: "rec-msg",
                    name: "Msg",
                    fields: [
                        { kind: "field", id: "f-s", name: "text", type: { kind: "basic", name: "String" } },
                        { kind: "field", id: "f-st", name: "st", type: { kind: "named", name: "Status" } },
                    ],
                    invariants: [
                        {
                            kind: "post",
                            id: "inv-len",
                            condition: {
                                kind: "binop",
                                id: "b-ge",
                                op: ">=",
                                left: { kind: "call", id: "c-sl", fn: { kind: "ident", id: "i-sl", name: "string_length" }, args: [{ kind: "ident", id: "i-txt", name: "text" }] },
                                right: { kind: "literal", id: "l-0", value: 0 },
                            },
                        },
                        {
                            kind: "post",
                            id: "inv-nonbool",
                            condition: { kind: "literal", id: "l-42", value: 42 },
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-wrap",
                    name: "wrap",
                    params: [
                        { kind: "param", id: "p-s", name: "s", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "p-st", name: "st", type: { kind: "named", name: "Status" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "array", element: { kind: "named", name: "Msg" } },
                    contracts: [],
                    body: [
                        {
                            kind: "array",
                            id: "arr-m",
                            elements: [
                                {
                                    kind: "record_expr",
                                    id: "re-m",
                                    name: "Msg",
                                    fields: [
                                        { kind: "field_init", name: "text", value: { kind: "ident", id: "i-s", name: "s" } },
                                        { kind: "field_init", name: "st", value: { kind: "ident", id: "i-st", name: "st" } },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const errs = await verifyRecordInvariants(mod);
        // inv-len is proven; inv-nonbool triggers undecidable_predicate
        expect(errs).toHaveLength(1);
        expect(errs[0]!.error).toBe("undecidable_predicate");
    });
});

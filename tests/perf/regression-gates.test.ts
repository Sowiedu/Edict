// =============================================================================
// Compiler & Runtime Regression Gates
// =============================================================================
// Permanent CI gates ensuring the four major performance and scalability wins
// never regress:
//   1. WASM-native array & string ops with COW (no OOM, fast execution)
//   2. Tier 1 sound contract solver (uncached contracts without Z3 startup lag)
//   3. Sub-millisecond incremental checking for single-function edits

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EdictModule } from "../../src/ast/nodes.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { contractVerify, clearVerificationCache } from "../../src/contracts/verify.js";
import { incrementalCheck } from "../../src/incremental/check.js";
import { applyPatches } from "../../src/patch/apply.js";
import { resolve as resolveNames } from "../../src/resolver/resolve.js";
import { typeCheck } from "../../src/checker/check.js";

function idGen(prefix: string) {
    let n = 0;
    return () => `${prefix}-${++n}`;
}

function makeArrayPushAndReadModule(n: number): EdictModule {
    const id = idGen("arr");
    return {
        kind: "module",
        id: id(),
        name: "perf_arr",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: id(),
                name: "build",
                params: [
                    { kind: "param", id: id(), name: "i", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: id(), name: "acc", type: { kind: "array", element: { kind: "basic", name: "Int" } } },
                ],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "basic", name: "Int" } },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: id(),
                        condition: {
                            kind: "binop",
                            id: id(),
                            op: ">=",
                            left: { kind: "ident", id: id(), name: "i" },
                            right: { kind: "literal", id: id(), value: n },
                        },
                        then: [{ kind: "ident", id: id(), name: "acc" }],
                        else: [
                            {
                                kind: "call",
                                id: id(),
                                fn: { kind: "ident", id: id(), name: "build" },
                                args: [
                                    {
                                        kind: "binop",
                                        id: id(),
                                        op: "+",
                                        left: { kind: "ident", id: id(), name: "i" },
                                        right: { kind: "literal", id: id(), value: 1 },
                                    },
                                    {
                                        kind: "call",
                                        id: id(),
                                        fn: { kind: "ident", id: id(), name: "array_push" },
                                        args: [
                                            { kind: "ident", id: id(), name: "acc" },
                                            { kind: "ident", id: id(), name: "i" },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: id(),
                name: "sum",
                params: [
                    { kind: "param", id: id(), name: "a", type: { kind: "array", element: { kind: "basic", name: "Int" } } },
                    { kind: "param", id: id(), name: "i", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: id(), name: "acc", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: id(),
                        condition: {
                            kind: "binop",
                            id: id(),
                            op: ">=",
                            left: { kind: "ident", id: id(), name: "i" },
                            right: { kind: "literal", id: id(), value: n },
                        },
                        then: [{ kind: "ident", id: id(), name: "acc" }],
                        else: [
                            {
                                kind: "call",
                                id: id(),
                                fn: { kind: "ident", id: id(), name: "sum" },
                                args: [
                                    { kind: "ident", id: id(), name: "a" },
                                    {
                                        kind: "binop",
                                        id: id(),
                                        op: "+",
                                        left: { kind: "ident", id: id(), name: "i" },
                                        right: { kind: "literal", id: id(), value: 1 },
                                    },
                                    {
                                        kind: "binop",
                                        id: id(),
                                        op: "+",
                                        left: { kind: "ident", id: id(), name: "acc" },
                                        right: {
                                            kind: "call",
                                            id: id(),
                                            fn: { kind: "ident", id: id(), name: "array_get" },
                                            args: [
                                                { kind: "ident", id: id(), name: "a" },
                                                { kind: "ident", id: id(), name: "i" },
                                            ],
                                        },
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: id(),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        id: id(),
                        name: "a",
                        type: { kind: "array", element: { kind: "basic", name: "Int" } },
                        value: {
                            kind: "call",
                            id: id(),
                            fn: { kind: "ident", id: id(), name: "build" },
                            args: [
                                { kind: "literal", id: id(), value: 0 },
                                { kind: "array", id: id(), elements: [] },
                            ],
                        },
                    },
                    {
                        kind: "call",
                        id: id(),
                        fn: { kind: "ident", id: id(), name: "sum" },
                        args: [
                            { kind: "ident", id: id(), name: "a" },
                            { kind: "literal", id: id(), value: 0 },
                            { kind: "literal", id: id(), value: 0 },
                        ],
                    },
                ],
            },
        ],
    };
}

function makeStringAppendModule(n: number): EdictModule {
    const id = idGen("str");
    return {
        kind: "module",
        id: id(),
        name: "perf_str",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: id(),
                name: "build",
                params: [
                    { kind: "param", id: id(), name: "i", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: id(), name: "acc", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: id(),
                        condition: {
                            kind: "binop",
                            id: id(),
                            op: ">=",
                            left: { kind: "ident", id: id(), name: "i" },
                            right: { kind: "literal", id: id(), value: n },
                        },
                        then: [{ kind: "ident", id: id(), name: "acc" }],
                        else: [
                            {
                                kind: "call",
                                id: id(),
                                fn: { kind: "ident", id: id(), name: "build" },
                                args: [
                                    {
                                        kind: "binop",
                                        id: id(),
                                        op: "+",
                                        left: { kind: "ident", id: id(), name: "i" },
                                        right: { kind: "literal", id: id(), value: 1 },
                                    },
                                    {
                                        kind: "call",
                                        id: id(),
                                        fn: { kind: "ident", id: id(), name: "string_concat" },
                                        args: [
                                            { kind: "ident", id: id(), name: "acc" },
                                            { kind: "literal", id: id(), value: "a" },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: id(),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: id(),
                        fn: { kind: "ident", id: id(), name: "string_length" },
                        args: [
                            {
                                kind: "call",
                                id: id(),
                                fn: { kind: "ident", id: id(), name: "build" },
                                args: [
                                    { kind: "literal", id: id(), value: 0 },
                                    { kind: "literal", id: id(), value: "" },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
    };
}

describe("compiler and runtime regression gates", () => {
    it("runs 100k array pushes + 100k reads inside WASM fast without OOM", async () => {
        const mod = makeArrayPushAndReadModule(100_000);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
        expect(comp.ok).toBe(true);
        if (!comp.ok) return;

        // Warmup + timed run
        const first = await runDirect(comp.wasm, "main");
        expect(first.exitCode).toBe(0);
        // sum(0..99999) wrapped to signed i32: 4999950000 | 0 = 704982704
        expect(first.returnValue).toBe((4_999_950_000) | 0);

        const t0 = performance.now();
        const second = await runDirect(comp.wasm, "main");
        const elapsedMs = performance.now() - t0;
        expect(second.exitCode).toBe(0);
        // Generous CI threshold (< 250ms; typically ~1ms on Apple Silicon, previously OOM at 5k)
        expect(elapsedMs).toBeLessThan(250);
    });

    it("runs 100k string appends inside WASM fast without OOM", async () => {
        const mod = makeStringAppendModule(100_000);
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
        expect(comp.ok).toBe(true);
        if (!comp.ok) return;

        const first = await runDirect(comp.wasm, "main");
        expect(first.exitCode).toBe(0);
        expect(first.returnValue).toBe(100_000);

        const t0 = performance.now();
        const second = await runDirect(comp.wasm, "main");
        const elapsedMs = performance.now() - t0;
        expect(second.exitCode).toBe(0);
        // Generous CI threshold (< 250ms; typically ~1ms, previously ~440x slower / OOM)
        expect(elapsedMs).toBeLessThan(250);
    });

    it("verifies uncached linear contracts via Tier 1 solver without Z3 startup delay", async () => {
        const contractsJson = readFileSync(
            resolve(process.cwd(), "examples/contracts.edict.json"),
            "utf8",
        );
        const mod = JSON.parse(contractsJson) as EdictModule;
        const resolveErrs = resolveNames(mod);
        expect(resolveErrs).toEqual([]);
        const { errors: tcErrs, typeInfo } = typeCheck(mod);
        expect(tcErrs).toEqual([]);

        // Warmup JIT
        clearVerificationCache();
        const warm = await contractVerify(mod, { typeInfo });
        expect(warm.errors).toEqual([]);

        // Timed uncached run
        clearVerificationCache();
        const t0 = performance.now();
        const res = await contractVerify(mod, { typeInfo });
        const elapsedMs = performance.now() - t0;

        expect(res.errors).toEqual([]);
        // Generous CI threshold (< 50ms; typically < 1ms, previously ~150-600ms via Z3)
        expect(elapsedMs).toBeLessThan(50);
    });

    it("re-checks a single-function edit on the 20k-node self-hosted compiler incrementally", async () => {
        const compilerPath = resolve(process.cwd(), "bootstrap/compiler.edict.json");
        const baseAst = JSON.parse(readFileSync(compilerPath, "utf8")) as EdictModule;

        // Populate incremental cache via initial full check
        const initial = await check(baseAst);
        expect(initial.ok).toBe(true);

        // Find any function definition containing an integer literal to patch
        let targetFnName = "";
        let targetLitId: string | null = null;
        let origValue = 0;
        const findLit = (node: unknown): void => {
            if (!node || typeof node !== "object" || targetLitId) return;
            const rec = node as Record<string, unknown>;
            if (rec.kind === "literal" && typeof rec.value === "number" && Number.isInteger(rec.value) && typeof rec.id === "string") {
                targetLitId = rec.id;
                origValue = rec.value;
                return;
            }
            for (const v of Object.values(rec)) {
                if (Array.isArray(v)) v.forEach(findLit);
                else findLit(v);
            }
        };
        for (const d of baseAst.definitions) {
            if (d.kind === "fn") {
                findLit(d.body);
                if (targetLitId) {
                    targetFnName = d.name;
                    break;
                }
            }
        }
        expect(targetLitId).not.toBeNull();

        // Warmup + timed single-function edit
        const patched1 = applyPatches(baseAst, [
            { nodeId: targetLitId!, op: "replace", field: "value", value: origValue + 1 },
        ]);
        expect(patched1.ok).toBe(true);
        if (!patched1.ok) return;
        const warmRes = await incrementalCheck(baseAst, patched1.ast);
        expect(warmRes.ok).toBe(true);
        expect(warmRes.rechecked).toContain(targetFnName);

        const patched2 = applyPatches(patched1.ast, [
            { nodeId: targetLitId!, op: "replace", field: "value", value: origValue },
        ]);
        expect(patched2.ok).toBe(true);
        if (!patched2.ok) return;

        const t0 = performance.now();
        const incRes = await incrementalCheck(patched1.ast, patched2.ast);
        const elapsedMs = performance.now() - t0;

        expect(incRes.ok).toBe(true);
        expect(incRes.rechecked).toContain(targetFnName);
        expect(incRes.skipped.length).toBeGreaterThan(150);
        // Generous CI threshold (< 100ms under V8 coverage on the 41k-node compiler; full check is ~300-500ms)
        expect(elapsedMs).toBeLessThan(100);
    });
});

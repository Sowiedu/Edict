// =============================================================================
// Self-Hosted Default Compiler Driver & Backend Parity Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    isSelfHostedCompilerAvailable,
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
} from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule } from "../../src/ast/nodes.js";

function loadExample(name: string): EdictModule {
    return JSON.parse(readFileSync(resolve(process.cwd(), "examples", name), "utf8")) as EdictModule;
}

describe("Self-Hosted Compiler Default Driver", () => {
    it("reports Stage 2 compiler binary as available", () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
    });

    it("uses Stage 2 self-hosted compiler by default and supports backend: 'typescript' opt-out", async () => {
        const mod = loadExample("fibonacci.edict.json");
        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        const shComp = compile(ck.module!, { typeInfo: ck.typeInfo });
        const tsComp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        expect(shComp.ok).toBe(true);
        expect(tsComp.ok).toBe(true);
        if (!shComp.ok || !tsComp.ok) return;

        // Stage 2 binary is distinct (smaller, tree-shaken) from Stage 0 TS binary
        expect(Buffer.compare(shComp.wasm, tsComp.wasm)).not.toBe(0);
        expect(shComp.wasm.length).toBeLessThanOrEqual(tsComp.wasm.length);

        const rSh = await runDirect(shComp.wasm, "main");
        const rTs = await runDirect(tsComp.wasm, "main");
        expect(rSh.returnValue).toBe(55);
        expect(rTs.returnValue).toBe(55);
    });

    it("checkAndCompileWithSelfHosted compiles valid programs and rejects broken ones with structured errors", async () => {
        const good = loadExample("arithmetic.edict.json");
        const goodRes = checkAndCompileWithSelfHosted(good);
        expect(goodRes).not.toBeNull();
        expect(goodRes!.ok).toBe(true);
        if (goodRes && goodRes.ok) {
            const run = await runDirect(goodRes.wasm, "main");
            expect(run.returnValue).toBe(7);
        }

        const broken = {
            kind: "module",
            id: "mod-bad",
            name: "bad",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bad",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "lit-bad", value: "not-an-int" }],
                },
            ],
        } as unknown as EdictModule;

        const badRes = checkAndCompileWithSelfHosted(broken);
        expect(badRes).not.toBeNull();
        expect(badRes!.ok).toBe(false);
        if (badRes && !badRes.ok) {
            expect(badRes.errors.length).toBeGreaterThan(0);
            expect(badRes.errors[0]!.error).toBe("type_mismatch");
        }
    });

    it("compileWithSelfHosted matches backend: 'typescript' across complex examples (arrays, enums, records, closures, HOFs, strings)", async () => {
        const examples = [
            "arrays.edict.json",
            "enums.edict.json",
            "records.edict.json",
            "closures.edict.json",
            "higher-order-functions.edict.json",
            "string-processing.edict.json",
            "option.edict.json",
            "result_error_handling.edict.json",
            "int64.edict.json",
            "math.edict.json",
            "dash-replace.edict.json",
            "constants.edict.json",
            "mutual-recursion.edict.json",
            "unit-types.edict.json",
            "types.edict.json",
            "hello.edict.json",
            "contracts.edict.json",
            "confidence-types.edict.json",
            "freshness-types.edict.json",
            "provenance-tracking.edict.json",
            "provenance-chains.edict.json",
            "blame-tracking.edict.json",
            "approval-gates.edict.json",
            "effect-polymorphism.edict.json",
        ];

        for (const name of examples) {
            const mod = loadExample(name);
            const ck = await check(mod);
            expect(ck.ok, name).toBe(true);

            const shComp = compileWithSelfHosted(ck.module!);
            const tsComp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
            expect(shComp?.ok, `SH ${name}`).toBe(true);
            expect(tsComp.ok, `TS ${name}`).toBe(true);
            if (!shComp?.ok || !tsComp.ok) continue;

            const rSh = await runDirect(shComp.wasm, "main");
            const rTs = await runDirect(tsComp.wasm, "main");
            expect(rSh.exitCode, name).toBe(rTs.exitCode);
            expect(rSh.returnValue, name).toBe(rTs.returnValue);
            expect(rSh.output, name).toBe(rTs.output);
        }
    });

    it("matches backend: 'typescript' on string interpolation, tuples, float/int64 ops, and match patterns", async () => {
        let seq = 0;
        const id = () => `dp-${++seq}`;
        const INT = { kind: "basic", name: "Int" } as const;
        const FLT = { kind: "basic", name: "Float" } as const;
        const STR = { kind: "basic", name: "String" } as const;
        const I64 = { kind: "basic", name: "Int64" } as const;

        const mod: EdictModule = {
            kind: "module",
            id: id(),
            name: "dual_parity",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: id(),
                    name: "matchStr",
                    params: [{ kind: "param", id: id(), name: "s", type: STR }],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "match",
                            id: id(),
                            target: { kind: "ident", id: id(), name: "s" },
                            arms: [
                                { kind: "arm", id: id(), pattern: { kind: "literal_pattern", value: "a" }, body: [{ kind: "literal", id: id(), value: 1 }] },
                                { kind: "arm", id: id(), pattern: { kind: "literal_pattern", value: "b" }, body: [{ kind: "literal", id: id(), value: 2 }] },
                                { kind: "arm", id: id(), pattern: { kind: "wildcard" }, body: [{ kind: "literal", id: id(), value: 9 }] },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: id(),
                    name: "main",
                    params: [],
                    effects: ["io"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: id(),
                            name: "tup",
                            type: { kind: "tuple", elements: [INT, STR, FLT] },
                            value: {
                                kind: "tuple_expr",
                                id: id(),
                                elements: [
                                    { kind: "literal", id: id(), value: 10 },
                                    { kind: "literal", id: id(), value: "b" },
                                    { kind: "literal", id: id(), value: 2.5 },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: id(),
                            name: "big",
                            type: I64,
                            value: {
                                kind: "binop",
                                id: id(),
                                op: "+",
                                left: { kind: "literal", id: id(), value: 100, type: I64 },
                                right: { kind: "literal", id: id(), value: 23, type: I64 },
                            },
                        },
                        {
                            kind: "let",
                            id: id(),
                            name: "msg",
                            type: STR,
                            value: {
                                kind: "string_interp",
                                id: id(),
                                parts: [
                                    { kind: "literal", id: id(), value: "v=" },
                                    { kind: "access", id: id(), target: { kind: "ident", id: id(), name: "tup" }, field: "0" },
                                    { kind: "literal", id: id(), value: ":" },
                                    { kind: "access", id: id(), target: { kind: "ident", id: id(), name: "tup" }, field: "1" },
                                    { kind: "literal", id: id(), value: ":" },
                                    { kind: "ident", id: id(), name: "big" },
                                ],
                            },
                        },
                        {
                            kind: "call",
                            id: id(),
                            fn: { kind: "ident", id: id(), name: "print" },
                            args: [{ kind: "ident", id: id(), name: "msg" }],
                        },
                        {
                            kind: "binop",
                            id: id(),
                            op: "+",
                            left: {
                                kind: "call",
                                id: id(),
                                fn: { kind: "ident", id: id(), name: "matchStr" },
                                args: [{ kind: "access", id: id(), target: { kind: "ident", id: id(), name: "tup" }, field: "1" }],
                            },
                            right: {
                                kind: "call",
                                id: id(),
                                fn: { kind: "ident", id: id(), name: "floatToInt" },
                                args: [
                                    {
                                        kind: "binop",
                                        id: id(),
                                        op: "*",
                                        left: { kind: "access", id: id(), target: { kind: "ident", id: id(), name: "tup" }, field: "2" },
                                        right: { kind: "literal", id: id(), value: 4.0, type: FLT },
                                    },
                                ],
                            },
                        },
                    ],
                },
            ],
        };

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const shComp = compile(ck.module!, { typeInfo: ck.typeInfo });
        const tsComp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        expect(shComp.ok).toBe(true);
        expect(tsComp.ok).toBe(true);
        if (!shComp.ok || !tsComp.ok) return;

        const rSh = await runDirect(shComp.wasm, "main");
        const rTs = await runDirect(tsComp.wasm, "main");
        expect(rSh.exitCode).toBe(0);
        expect(rTs.exitCode).toBe(0);
        expect(rSh.output).toBe("v=10:b:123");
        expect(rTs.output).toBe("v=10:b:123");
        expect(rSh.returnValue).toBe(12);
        expect(rTs.returnValue).toBe(12);
    });
});

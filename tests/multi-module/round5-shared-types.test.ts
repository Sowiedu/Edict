// =============================================================================
// Round 5 - Multi-Module Shared RecordDef, EnumDef, and TypeDef Tests (p5-6b)
// =============================================================================

import { describe, it, expect } from "vitest";
import { checkMultiModule, compileMultiModule } from "../../src/multi-module.js";
import { verifyVerdictIntegrity } from "../../src/contracts/verdict.js";
import { buildAbiManifest, generateTsBridge } from "../../src/codegen/ts-bridge.js";
import type { EdictModule } from "../../src/ast/nodes.js";

function buildSharedDomainModules() {
    // Module A: defines SharedRec, SharedEnum, SharedScore (TypeDef), and helper_fn returning Option<SharedRec>
    const modA: EdictModule = {
        kind: "module",
        id: "mod-domain-a",
        name: "domain_a",
        imports: [],
        definitions: [
            {
                kind: "type",
                id: "ty-score-a",
                name: "SharedScore",
                definition: { kind: "basic", name: "Float" },
            },
            {
                kind: "enum",
                id: "en-status-a",
                name: "SharedEnum",
                variants: [
                    { kind: "variant", id: "v-ok-a", name: "Active", fields: [] },
                    { kind: "variant", id: "v-paused-a", name: "Paused", fields: [] },
                ],
            },
            {
                kind: "record",
                id: "rec-shared-a",
                name: "SharedRec",
                fields: [
                    { kind: "field", id: "f-code-a", name: "code", type: { kind: "basic", name: "Int" } },
                    { kind: "field", id: "f-score-a", name: "score", type: { kind: "named", name: "SharedScore" } },
                    { kind: "field", id: "f-state-a", name: "state", type: { kind: "named", name: "SharedEnum" } },
                ],
            },
            {
                kind: "fn",
                id: "fn-helper-a",
                name: "helper_fn",
                params: [
                    { kind: "param", id: "p-code-a", name: "code", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-score-a", name: "score", type: { kind: "named", name: "SharedScore" } },
                ],
                effects: ["pure"],
                returnType: { kind: "option", inner: { kind: "named", name: "SharedRec" } },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: "if-valid-a",
                        condition: {
                            kind: "binop",
                            id: "b-pos-a",
                            op: ">",
                            left: { kind: "ident", id: "i-code-a", name: "code" },
                            right: { kind: "literal", id: "l-0-a", value: 0 },
                        },
                        then: [
                            {
                                kind: "record_expr",
                                id: "re-sh-a",
                                name: "SharedRec",
                                fields: [
                                    { kind: "field_init", name: "code", value: { kind: "ident", id: "i-c2-a", name: "code" } },
                                    { kind: "field_init", name: "score", value: { kind: "ident", id: "i-s2-a", name: "score" } },
                                    {
                                        kind: "field_init",
                                        name: "state",
                                        value: {
                                            kind: "enum_constructor",
                                            id: "ec-act-a",
                                            enumName: "SharedEnum",
                                            variant: "Active",
                                            fields: [],
                                        },
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
    };

    // Module B: imports SharedRec, SharedEnum, SharedScore, helper_fn from domain_a
    const modB: EdictModule = {
        kind: "module",
        id: "mod-consumer-b",
        name: "consumer_b",
        imports: [
            {
                kind: "import",
                id: "imp-domain-a",
                module: "domain_a",
                names: ["SharedRec", "SharedEnum", "SharedScore", "helper_fn"],
            },
        ],
        definitions: [
            {
                kind: "fn",
                id: "fn-eval-shared",
                name: "eval_shared",
                export: true,
                params: [
                    { kind: "param", id: "p-code-b", name: "code", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-score-b", name: "score", type: { kind: "named", name: "SharedScore" } },
                ],
                effects: ["pure"],
                returnType: { kind: "named", name: "SharedScore" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        id: "let-res-b",
                        name: "maybe_rec",
                        type: { kind: "option", inner: { kind: "named", name: "SharedRec" } },
                        value: {
                            kind: "call",
                            id: "call-helper-b",
                            fn: { kind: "ident", id: "i-helper-b", name: "helper_fn" },
                            args: [
                                { kind: "ident", id: "i-cb", name: "code" },
                                { kind: "ident", id: "i-sb", name: "score" },
                            ],
                        },
                    },
                    {
                        kind: "match",
                        id: "m-opt-b",
                        target: { kind: "ident", id: "i-mrec", name: "maybe_rec" },
                        arms: [
                            {
                                kind: "arm",
                                id: "arm-some-b",
                                pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "rec" }] },
                                body: [
                                    {
                                        kind: "let",
                                        id: "let-st-b",
                                        name: "bonus",
                                        value: {
                                            kind: "match",
                                            id: "m-en-b",
                                            target: {
                                                kind: "access",
                                                id: "acc-st-b",
                                                target: { kind: "ident", id: "i-rec1", name: "rec" },
                                                field: "state",
                                            },
                                            arms: [
                                                {
                                                    kind: "arm",
                                                    id: "arm-act-b",
                                                    pattern: { kind: "constructor", name: "Active", fields: [] },
                                                    body: [{ kind: "literal", id: "l-bonus-1", value: 10.5 }],
                                                },
                                                {
                                                    kind: "arm",
                                                    id: "arm-pau-b",
                                                    pattern: { kind: "constructor", name: "Paused", fields: [] },
                                                    body: [{ kind: "literal", id: "l-bonus-0", value: 0 }],
                                                },
                                            ],
                                        },
                                    },
                                    {
                                        kind: "binop",
                                        id: "b-add-b",
                                        op: "+",
                                        left: {
                                            kind: "access",
                                            id: "acc-sc-b",
                                            target: { kind: "ident", id: "i-rec2", name: "rec" },
                                            field: "score",
                                        },
                                        right: { kind: "ident", id: "i-bon", name: "bonus" },
                                    },
                                ],
                            },
                            {
                                kind: "arm",
                                id: "arm-none-b",
                                pattern: { kind: "constructor", name: "None", fields: [] },
                                body: [{ kind: "literal", id: "l-def-0", value: 0 }],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: "fn-make-shared",
                name: "make_shared",
                export: true,
                params: [
                    { kind: "param", id: "p-mk-c", name: "code", type: { kind: "basic", name: "Int" } },
                    { kind: "param", id: "p-mk-s", name: "score", type: { kind: "named", name: "SharedScore" } },
                ],
                effects: ["pure"],
                returnType: { kind: "option", inner: { kind: "named", name: "SharedRec" } },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: "c-mk-h",
                        fn: { kind: "ident", id: "i-mk-h", name: "helper_fn" },
                        args: [
                            { kind: "ident", id: "i-mk-c", name: "code" },
                            { kind: "ident", id: "i-mk-s", name: "score" },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: "fn-safe-code",
                name: "safe_code",
                export: true,
                params: [
                    { kind: "param", id: "p-sc", name: "n", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [
                    {
                        kind: "post",
                        id: "post-sc",
                        condition: {
                            kind: "binop",
                            id: "b-post-sc",
                            op: ">=",
                            left: { kind: "ident", id: "i-res-sc", name: "result" },
                            right: { kind: "literal", id: "l-0-sc", value: 0 },
                        },
                    },
                ],
                body: [
                    {
                        kind: "if",
                        id: "if-sc",
                        condition: {
                            kind: "binop",
                            id: "b-lt0-sc",
                            op: "<",
                            left: { kind: "ident", id: "i-n1", name: "n" },
                            right: { kind: "literal", id: "l-0-sc2", value: 0 },
                        },
                        then: [{ kind: "literal", id: "l-0-sc3", value: 0 }],
                        else: [{ kind: "ident", id: "i-n2", name: "n" }],
                    },
                ],
            },
        ],
    };

    return { modA, modB };
}

describe("p5-6 (b) [P2]: importing & sharing RecordDef, EnumDef, and TypeDef across compileMultiModule()", () => {
    it("links modules importing SharedRec, SharedEnum, SharedScore (TypeDef), and helper returning Option<SharedRec> into ONE zero-import verified WASM binary with TS bridge parity", async () => {
        const { modA, modB } = buildSharedDomainModules();

        for (const opts of [undefined, { backend: "typescript" as const }]) {
            const res = await compileMultiModule([modB, modA], opts);
            expect(res.errors).toEqual([]);
            expect(res.ok).toBe(true);
            expect(res.wasm).toBeInstanceOf(Uint8Array);
            expect(res.mergedModule).toBeDefined();
            expect(res.moduleOrder).toEqual(["domain_a", "consumer_b"]);

            // Shared types remain PUBLIC (unmangled) in merged module
            const defNames = res.mergedModule!.definitions.map(d => d.name);
            expect(defNames).toContain("SharedRec");
            expect(defNames).toContain("SharedEnum");
            expect(defNames).toContain("SharedScore");
            expect(defNames).toContain("helper_fn");
            expect(res.mergedModule!.imports).toEqual([]);

            // Verified SHA-256 verdict
            expect(res.verdict).toBeDefined();
            expect(res.verdict!.status).toBe("verified");
            expect(verifyVerdictIntegrity(res.mergedModule!, res.verdict!)).toBe(true);
            expect(res.verdict!.guarantees.zeroImportWasm).toBe(true);

            // ONE zero-import WASM binary
            const wasmMod = new WebAssembly.Module(res.wasm! as BufferSource);
            expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);

            const inst = new WebAssembly.Instance(wasmMod, {});
            const evalShared = inst.exports.eval_shared as (code: number, score: number) => number;
            const safeCode = inst.exports.safe_code as (n: number) => number;

            // Active SharedRec: 4.5 + 10.5 = 15.0; None (code <= 0): 0.0
            expect(evalShared(7, 4.5)).toBeCloseTo(15.0);
            expect(evalShared(0, 4.5)).toBeCloseTo(0.0);
            expect(safeCode(-5)).toBe(0);
            expect(safeCode(9)).toBe(9);

            // __abi_hash & generateTsBridge() parity
            const manifest = buildAbiManifest(res.mergedModule!);
            expect(res.abiManifest!.abiHash).toBe(manifest.abiHash);
            expect((inst.exports.__abi_hash as () => number)()).toBe(manifest.abiHash);

            const bridgeTs = generateTsBridge(res.mergedModule!);
            expect(bridgeTs).toContain("export type SharedScore = number;");
            expect(bridgeTs).toContain("export interface SharedRec");
            expect(bridgeTs).toContain("export type SharedEnum");
            expect(bridgeTs).toContain("eval_shared(code: number, score: SharedScore): SharedScore;");
            expect(bridgeTs).toContain("make_shared(code: number, score: SharedScore): (SharedRec) | null;");
            expect(bridgeTs).toContain(`EXPECTED_ABI_HASH: number = ${manifest.abiHash}`);
        }
    });

    it("keeps imported SharedRec public while private-mangling a 3rd module's unrelated private SharedRec, and deduplicates identical re-declarations (even with invariants: [])", async () => {
        const { modA, modB } = buildSharedDomainModules();

        // Add an identical re-declaration of SharedRec (with empty invariants: []) into modB
        const modBWithDup: EdictModule = {
            ...modB,
            definitions: [
                {
                    kind: "record",
                    id: "rec-shared-b-dup",
                    name: "SharedRec",
                    fields: [
                        { kind: "field", id: "f-code-b2", name: "code", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "f-score-b2", name: "score", type: { kind: "named", name: "SharedScore" } },
                        { kind: "field", id: "f-state-b2", name: "state", type: { kind: "named", name: "SharedEnum" } },
                    ],
                    invariants: [],
                },
                ...modB.definitions,
            ],
        };

        // 3rd module with a private colliding SharedRec (different fields)
        const modC: EdictModule = {
            kind: "module",
            id: "mod-other-c",
            name: "other_c",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-shared-c-priv",
                    name: "SharedRec",
                    fields: [
                        { kind: "field", id: "f-only-c", name: "flag", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-use-priv-c",
                    name: "use_other_c",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-c-r",
                            name: "r",
                            value: {
                                kind: "record_expr",
                                id: "re-c-r",
                                name: "SharedRec",
                                fields: [{ kind: "field_init", name: "flag", value: { kind: "literal", id: "l-c-99", value: 99 } }],
                            },
                        },
                        { kind: "access", id: "acc-c-flag", target: { kind: "ident", id: "i-c-r", name: "r" }, field: "flag" },
                    ],
                },
            ],
        };

        const res = await compileMultiModule([modBWithDup, modC, modA]);
        expect(res.errors).toEqual([]);
        expect(res.ok).toBe(true);

        // Exactly ONE unmangled SharedRec, plus C's mangled private copy
        expect(res.mergedModule!.definitions.filter(d => d.kind === "record" && d.name === "SharedRec")).toHaveLength(1);
        expect(res.mergedModule!.definitions.some(d => d.kind === "record" && d.name === "__m_other_c__SharedRec")).toBe(true);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(res.wasm! as BufferSource), {});
        expect((inst.exports.eval_shared as (c: number, s: number) => number)(1, 2.5)).toBeCloseTo(13.0);
        expect((inst.exports.use_other_c as () => number)()).toBe(99);
    });

    it("reports duplicate_definition when a consumer imports SharedRec and locally re-declares it incompatibly", async () => {
        const { modA, modB } = buildSharedDomainModules();
        const modBConflict: EdictModule = {
            ...modB,
            definitions: [
                {
                    kind: "record",
                    id: "rec-shared-conflict",
                    name: "SharedRec",
                    fields: [
                        { kind: "field", id: "f-bad", name: "wrong", type: { kind: "basic", name: "String" } },
                    ],
                },
                ...modB.definitions,
            ],
        };

        const res = await checkMultiModule([modA, modBConflict]);
        expect(res.ok).toBe(false);
        expect(res.errors.some(e => e.error === "duplicate_definition")).toBe(true);
    });
});

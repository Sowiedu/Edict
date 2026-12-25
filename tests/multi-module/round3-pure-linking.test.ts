// =============================================================================
// Round 3 Mission Control - Pure Multi-Module Linking (p3-8a)
// =============================================================================
// Tests compileMultiModule() & checkMultiModule() linking shared types, library
// helpers, and an app module into ONE zero-import WASM binary with SHA-256
// verification verdict, __abi_hash, multi-export execution, and TS bridge parity.

import { describe, it, expect } from "vitest";
import { checkMultiModule, compileMultiModule } from "../../src/multi-module.js";
import { verifyVerdictIntegrity } from "../../src/contracts/verdict.js";
import { buildAbiManifest, generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { checkAndCompileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import type { EdictModule } from "../../src/ast/nodes.js";

// =============================================================================
// Fixture: 3-module Mission Control project (types + helpers + app)
// =============================================================================

const typesModule: EdictModule = {
    kind: "module",
    id: "mod-types-r3",
    name: "types",
    imports: [],
    definitions: [
        {
            kind: "record",
            id: "rec-sensor-r3",
            name: "SensorReading",
            fields: [
                { kind: "field", id: "fld-id-r3", name: "id", type: { kind: "basic", name: "Int" } },
                { kind: "field", id: "fld-ts-r3", name: "ts_ms", type: { kind: "basic", name: "Int64" } },
                { kind: "field", id: "fld-val-r3", name: "value", type: { kind: "basic", name: "Float" } },
            ],
        },
        {
            kind: "enum",
            id: "enum-status-r3",
            name: "AlertLevel",
            variants: [
                { kind: "variant", id: "var-nom-r3", name: "Nominal", fields: [] },
                { kind: "variant", id: "var-crit-r3", name: "Critical", fields: [] },
            ],
        },
    ],
};

const helpersModule: EdictModule = {
    kind: "module",
    id: "mod-helpers-r3",
    name: "helpers",
    imports: [
        { kind: "import", id: "imp-types-helpers-r3", module: "types", names: ["SensorReading", "AlertLevel"] },
    ],
    definitions: [
        {
            kind: "fn",
            id: "fn-clamp-score-r3",
            name: "clamp_score",
            export: true,
            params: [
                { kind: "param", id: "p-raw-r3", name: "raw", type: { kind: "basic", name: "Int" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [
                {
                    kind: "post",
                    id: "post-clamp-r3",
                    condition: {
                        kind: "binop",
                        id: "b-clamp-and",
                        op: "and",
                        left: {
                            kind: "binop",
                            id: "b-clamp-ge",
                            op: ">=",
                            left: { kind: "ident", id: "id-res-1", name: "result" },
                            right: { kind: "literal", id: "lit-0-r3", value: 0 },
                        },
                        right: {
                            kind: "binop",
                            id: "b-clamp-le",
                            op: "<=",
                            left: { kind: "ident", id: "id-res-2", name: "result" },
                            right: { kind: "literal", id: "lit-100-r3", value: 100 },
                        },
                    },
                },
            ],
            body: [
                {
                    kind: "if",
                    id: "if-lo-r3",
                    condition: {
                        kind: "binop",
                        id: "b-lo-r3",
                        op: "<",
                        left: { kind: "ident", id: "id-raw-1", name: "raw" },
                        right: { kind: "literal", id: "lit-0b-r3", value: 0 },
                    },
                    then: [{ kind: "literal", id: "lit-0c-r3", value: 0 }],
                    else: [
                        {
                            kind: "if",
                            id: "if-hi-r3",
                            condition: {
                                kind: "binop",
                                id: "b-hi-r3",
                                op: ">",
                                left: { kind: "ident", id: "id-raw-2", name: "raw" },
                                right: { kind: "literal", id: "lit-100b-r3", value: 100 },
                            },
                            then: [{ kind: "literal", id: "lit-100c-r3", value: 100 }],
                            else: [{ kind: "ident", id: "id-raw-3", name: "raw" }],
                        },
                    ],
                },
            ],
        },
        {
            kind: "fn",
            id: "fn-reading-bonus-r3",
            name: "reading_bonus",
            params: [
                { kind: "param", id: "p-rd-r3", name: "r", type: { kind: "named", name: "SensorReading" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Float" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    id: "b-val-plus-1",
                    op: "+",
                    left: {
                        kind: "access",
                        id: "acc-val-r3",
                        target: { kind: "ident", id: "id-rd-r3", name: "r" },
                        field: "value",
                    },
                    right: { kind: "literal", id: "lit-1-flt", value: 1 },
                },
            ],
        },
    ],
};

const appModule: EdictModule = {
    kind: "module",
    id: "mod-app-r3",
    name: "app",
    imports: [
        { kind: "import", id: "imp-types-app-r3", module: "types", names: ["SensorReading"] },
        { kind: "import", id: "imp-helpers-app-r3", module: "helpers", names: ["clamp_score", "reading_bonus"] },
    ],
    definitions: [
        {
            kind: "fn",
            id: "fn-eval-sensor-r3",
            name: "evaluate_sensor",
            export: true,
            params: [
                { kind: "param", id: "p-base-r3", name: "base", type: { kind: "basic", name: "Int" } },
                { kind: "param", id: "p-v-r3", name: "v", type: { kind: "basic", name: "Float" } },
            ],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Float" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    id: "let-rd-r3",
                    name: "rd",
                    value: {
                        kind: "record_expr",
                        id: "re-rd-r3",
                        name: "SensorReading",
                        fields: [
                            { kind: "field_init", name: "id", value: { kind: "ident", id: "id-base-r3", name: "base" } },
                            { kind: "field_init", name: "ts_ms", value: { kind: "literal", id: "lit-ts-r3", value: 1700000000555, type: { kind: "basic", name: "Int64" } } },
                            { kind: "field_init", name: "value", value: { kind: "ident", id: "id-v-r3", name: "v" } },
                        ],
                    },
                },
                {
                    kind: "call",
                    id: "call-bonus-r3",
                    fn: { kind: "ident", id: "id-bonus-r3", name: "reading_bonus" },
                    args: [{ kind: "ident", id: "id-rd-use-r3", name: "rd" }],
                },
            ],
        },
        {
            kind: "fn",
            id: "fn-main-r3",
            name: "main",
            params: [],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    id: "call-clamp-main-r3",
                    fn: { kind: "ident", id: "id-clamp-main-r3", name: "clamp_score" },
                    args: [{ kind: "literal", id: "lit-142-r3", value: 142 }],
                },
            ],
        },
    ],
};

// =============================================================================
// Tests
// =============================================================================

describe("p3-8 (a) [P2]: compileMultiModule pure linking into ONE zero-import WASM binary", () => {
    it("links shared types + helpers + app into one zero-import WASM binary with verified verdict, __abi_hash, multi-export, and TS bridge parity", async () => {
        // Pass modules out of topological order to verify sorting
        const res = await compileMultiModule([appModule, helpersModule, typesModule]);

        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.wasm).toBeInstanceOf(Uint8Array);
        expect(res.mergedModule).toBeDefined();
        expect(res.moduleOrder).toEqual(["types", "helpers", "app"]);

        // Zero leftover internal imports on mergedModule
        expect(res.mergedModule!.imports).toEqual([]);

        // Tamper-evident SHA-256 verification verdict on merged module
        expect(res.verdict).toBeDefined();
        expect(res.verdict!.status).toBe("verified");
        expect(verifyVerdictIntegrity(res.mergedModule!, res.verdict!)).toBe(true);
        expect(res.verdict!.provenContracts.length).toBeGreaterThanOrEqual(1);
        expect(res.verdict!.guarantees.zeroImportWasm).toBe(true);

        // Compile result produces ONE zero-import WASM binary
        const wasmMod = new WebAssembly.Module(res.wasm! as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);

        const inst = new WebAssembly.Instance(wasmMod, {});

        // Multi-export execution across library & app modules
        expect((inst.exports.main as () => number)()).toBe(100);
        expect((inst.exports.clamp_score as (n: number) => number)(-5)).toBe(0);
        expect((inst.exports.clamp_score as (n: number) => number)(42)).toBe(42);
        expect((inst.exports.clamp_score as (n: number) => number)(250)).toBe(100);
        expect((inst.exports.evaluate_sensor as (b: number, v: number) => number)(7, 19.5)).toBeCloseTo(20.5);

        // __abi_hash parity between WASM export, compileMultiModule abiManifest, and buildAbiManifest(mergedModule)
        const manifest = buildAbiManifest(res.mergedModule!);
        expect(res.abiManifest).toBeDefined();
        expect(res.abiManifest!.abiHash).toBe(manifest.abiHash);
        expect((inst.exports.__abi_hash as () => number)()).toBe(manifest.abiHash);
        expect(manifest.exports.map(e => e.name)).toEqual(["clamp_score", "evaluate_sensor", "main"]);

        // generateTsBridge(mergedModule) compatibility & ABI hash parity
        const bridgeTs = generateTsBridge(res.mergedModule!);
        expect(bridgeTs).toContain("export interface SensorReading");
        expect(bridgeTs).toContain("clamp_score(raw: number): number;");
        expect(bridgeTs).toContain("evaluate_sensor(base: number, v: number): number;");
        expect(bridgeTs).toContain(`EXPECTED_ABI_HASH: number = ${manifest.abiHash}`);
    });

    it("links compact/auto-ID modules cleanly without cross-module duplicate_id collisions", async () => {
        // Two modules with NO manual node IDs (independent expandCompact starts IDs from 1 in each)
        const libMod = {
            kind: "module",
            name: "compact_lib",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    name: "triple",
                    export: true,
                    params: [{ kind: "param", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "binop", op: "*", left: { kind: "ident", name: "x" }, right: { kind: "literal", value: 3 } }],
                },
            ],
        };
        const appMod = {
            kind: "module",
            name: "compact_app",
            imports: [{ kind: "import", module: "compact_lib", names: ["triple"] }],
            definitions: [
                {
                    kind: "fn",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "call", fn: { kind: "ident", name: "triple" }, args: [{ kind: "literal", value: 14 }] }],
                },
            ],
        };

        const res = await compileMultiModule([appMod, libMod]);
        expect(res.ok).toBe(true);
        expect(res.mergedModule!.imports).toEqual([]);
        const mod = new WebAssembly.Module(res.wasm! as BufferSource);
        expect(WebAssembly.Module.imports(mod)).toHaveLength(0);
        const inst = new WebAssembly.Instance(mod, {});
        expect((inst.exports.main as () => number)()).toBe(42);
        expect((inst.exports.triple as (x: number) => number)(7)).toBe(21);
    });

    it("deduplicates structurally identical shared record/enum definitions across modules without duplicate_definition errors", async () => {
        const modA: EdictModule = {
            kind: "module",
            id: "mod-a-dup",
            name: "lib_a",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-shared-a",
                    name: "Point",
                    fields: [
                        { kind: "field", id: "fa-x", name: "x", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "fa-y", name: "y", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-sum-pt",
                    name: "sum_pt",
                    export: true,
                    params: [{ kind: "param", id: "pa-p", name: "p", type: { kind: "named", name: "Point" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "binop",
                            id: "ba-add",
                            op: "+",
                            left: { kind: "access", id: "aa-x", target: { kind: "ident", id: "ia-1", name: "p" }, field: "x" },
                            right: { kind: "access", id: "aa-y", target: { kind: "ident", id: "ia-2", name: "p" }, field: "y" },
                        },
                    ],
                },
            ],
        };

        const modB: EdictModule = {
            kind: "module",
            id: "mod-b-dup",
            name: "app_b",
            imports: [{ kind: "import", id: "imp-a-dup", module: "lib_a", names: ["sum_pt"] }],
            definitions: [
                // Structurally identical copy of Point (different node IDs)
                {
                    kind: "record",
                    id: "rec-shared-b",
                    name: "Point",
                    fields: [
                        { kind: "field", id: "fb-x", name: "x", type: { kind: "basic", name: "Int" } },
                        { kind: "field", id: "fb-y", name: "y", type: { kind: "basic", name: "Int" } },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-main-b",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "cb-sum",
                            fn: { kind: "ident", id: "ib-sum", name: "sum_pt" },
                            args: [
                                {
                                    kind: "record_expr",
                                    id: "rb-pt",
                                    name: "Point",
                                    fields: [
                                        { kind: "field_init", name: "x", value: { kind: "literal", id: "lb-1", value: 11 } },
                                        { kind: "field_init", name: "y", value: { kind: "literal", id: "lb-2", value: 31 } },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const res = await compileMultiModule([modA, modB]);
        expect(res.ok).toBe(true);
        expect(res.mergedModule!.definitions.filter(d => d.kind === "record" && d.name === "Point")).toHaveLength(1);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(res.wasm! as BufferSource), {});
        expect((inst.exports.main as () => number)()).toBe(42);
    });

    it("still reports duplicate_definition when two modules define conflicting records with the same name", async () => {
        const mod1: EdictModule = {
            kind: "module",
            id: "mod-c1",
            name: "c1",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-c1",
                    name: "Cfg",
                    fields: [{ kind: "field", id: "fc1-a", name: "a", type: { kind: "basic", name: "Int" } }],
                },
            ],
        };
        const mod2: EdictModule = {
            kind: "module",
            id: "mod-c2",
            name: "c2",
            imports: [],
            definitions: [
                {
                    kind: "record",
                    id: "rec-c2",
                    name: "Cfg",
                    fields: [{ kind: "field", id: "fc2-b", name: "b", type: { kind: "basic", name: "Float" } }],
                },
            ],
        };

        const res = await checkMultiModule([mod1, mod2]);
        expect(res.ok).toBe(false);
        expect(res.errors.some(e => e.error === "duplicate_definition")).toBe(true);
    });

    it("handles checkAndCompileWithSelfHosted cleanly on linked mergedModule and module arrays", async () => {
        const ck = await checkMultiModule([typesModule, helpersModule, appModule]);
        expect(ck.ok).toBe(true);
        expect(ck.verdict?.status).toBe("verified");

        const shMerged = checkAndCompileWithSelfHosted(ck.mergedModule!);
        expect(shMerged).not.toBeNull();
        expect(shMerged!.ok).toBe(true);
        if (shMerged!.ok) {
            const wasmMod = new WebAssembly.Module(shMerged!.wasm as BufferSource);
            expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);
            const inst = new WebAssembly.Instance(wasmMod, {});
            expect((inst.exports.main as () => number)()).toBe(100);
            expect((inst.exports.evaluate_sensor as (b: number, v: number) => number)(1, 9.5)).toBeCloseTo(10.5);
        }
    });
});

// =============================================================================
// Round 8 - AST / Compact / Multi-Module Polish (p8-5)
// =============================================================================
// Verifies:
// 1. VALID_BASIC_TYPE_NAMES includes "Void" and "Bytes".
// 2. Compact AST KEY_MAP maps "pn" -> "paramNames" and round-trips FunctionType
//    paramNames cleanly through expandCompact() and compactAst(), including
//    inside Import.types.
// 3. checkMultiModule() and compileMultiModule() honor options.moduleName and
//    default mergedModule.name to "merged" when omitted.

import { describe, it, expect } from "vitest";
import { VALID_BASIC_TYPE_NAMES } from "../../src/ast/nodes.js";
import {
    KEY_MAP,
    expandCompact,
    compactAst,
    compactSchemaReference,
} from "../../src/compact/expand.js";
import {
    checkMultiModule,
    compileMultiModule,
} from "../../src/multi-module.js";
import { generateTsBridge } from "../../src/codegen/ts-bridge.js";

describe("p8-5: VALID_BASIC_TYPE_NAMES includes Void and Bytes", () => {
    it("contains all seven basic type names including Void and Bytes", () => {
        expect(VALID_BASIC_TYPE_NAMES).toContain("Void");
        expect(VALID_BASIC_TYPE_NAMES).toContain("Bytes");
        expect([...VALID_BASIC_TYPE_NAMES]).toEqual([
            "Int",
            "Int64",
            "Float",
            "String",
            "Bool",
            "Void",
            "Bytes",
        ]);
    });
});

describe("p8-5: Compact AST paramNames shorthand (pn)", () => {
    it("registers pn -> paramNames in KEY_MAP and compactSchemaReference()", () => {
        expect(KEY_MAP.pn).toBe("paramNames");
        expect(compactSchemaReference().keyMap.pn).toBe("paramNames");
    });

    it("expands compact fn_type with pn and round-trips via compactAst()", () => {
        const compactFnType = {
            k: "ft",
            ps: [
                { k: "b", n: "String" },
                { k: "b", n: "Bytes" },
            ],
            pn: ["key", "data"],
            fx: ["io"],
            rt: { k: "b", n: "Void" },
        };

        const expanded = expandCompact(compactFnType);
        expect(expanded).toEqual({
            kind: "fn_type",
            params: [
                { kind: "basic", name: "String" },
                { kind: "basic", name: "Bytes" },
            ],
            paramNames: ["key", "data"],
            effects: ["io"],
            returnType: { kind: "basic", name: "Void" },
        });

        // Also supports full kind "fn_type" with compact keys
        const expandedFullKind = expandCompact({
            k: "fn_type",
            ps: [{ k: "b", n: "String" }, { k: "b", n: "Int" }],
            pn: ["key", "ttl"],
            fx: ["io"],
            rt: { k: "b", n: "Bool" },
        });
        expect(expandedFullKind).toEqual({
            kind: "fn_type",
            params: [
                { kind: "basic", name: "String" },
                { kind: "basic", name: "Int" },
            ],
            paramNames: ["key", "ttl"],
            effects: ["io"],
            returnType: { kind: "basic", name: "Bool" },
        });

        // Round-trip back to compact format using "pn"
        const compacted = compactAst(expanded);
        expect(compacted).toEqual(compactFnType);
        expect(expandCompact(compacted)).toEqual(expanded);
    });

    it("round-trips FunctionType.paramNames inside Import.types and preserves named host params in generateTsBridge()", () => {
        const compactModule = {
            k: "mod",
            n: "kv_writer",
            im: [
                {
                    k: "imp",
                    md: "store",
                    ns: ["putObject"],
                    ts: {
                        putObject: {
                            k: "ft",
                            ps: [
                                { k: "b", n: "String" },
                                { k: "b", n: "Bytes" },
                            ],
                            pn: ["key", "payload"],
                            fx: ["io"],
                            rt: { k: "b", n: "Void" },
                        },
                    },
                },
            ],
            ds: [
                {
                    k: "fn",
                    n: "main",
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [{ k: "lit", v: 0 }],
                },
            ],
        };

        const expanded = expandCompact(compactModule) as {
            imports: Array<{ types?: Record<string, { paramNames?: string[] }> }>;
        };
        expect(expanded.imports[0]?.types?.putObject?.paramNames).toEqual(["key", "payload"]);

        const recompacted = compactAst(expanded) as {
            im: Array<{ ts?: Record<string, { pn?: string[] }> }>;
        };
        expect(recompacted.im[0]?.ts?.putObject?.pn).toEqual(["key", "payload"]);

        // Re-expanding preserves identical paramNames and feeds directly into generateTsBridge
        const reexpanded = expandCompact(recompacted);
        const bridge = generateTsBridge(reexpanded as Parameters<typeof generateTsBridge>[0]);
        expect(bridge).toContain("putObject(key: string, payload: Uint8Array): void;");
    });
});

describe("p8-5: Multi-module moduleName option", () => {
    const mathMod = {
        kind: "module",
        id: "mod-math-001",
        name: "math_lib",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn-double-001",
                name: "doubleVal",
                params: [
                    { kind: "param", id: "p-x-001", name: "x", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "binop",
                        id: "bin-mul-001",
                        op: "*",
                        left: { kind: "ident", id: "id-x-001", name: "x" },
                        right: { kind: "literal", id: "lit-2-001", value: 2 },
                    },
                ],
            },
        ],
    };

    const appMod = {
        kind: "module",
        id: "mod-app-001",
        name: "app_entry",
        imports: [
            {
                kind: "import",
                id: "imp-math-001",
                module: "math_lib",
                names: ["doubleVal"],
            },
        ],
        definitions: [
            {
                kind: "fn",
                id: "fn-main-001",
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: "call-dbl-001",
                        fn: { kind: "ident", id: "id-dbl-001", name: "doubleVal" },
                        args: [{ kind: "literal", id: "lit-21-001", value: 21 }],
                    },
                ],
            },
        ],
    };

    it("defaults mergedModule.name to 'merged' when moduleName is omitted", async () => {
        const checked = await checkMultiModule([mathMod, appMod]);
        expect(checked.ok).toBe(true);
        expect(checked.mergedModule?.name).toBe("merged");

        const compiled = await compileMultiModule([mathMod, appMod], { backend: "typescript" });
        expect(compiled.ok).toBe(true);
        expect(compiled.mergedModule?.name).toBe("merged");
    });

    it("sets mergedModule.name to options.moduleName in both checkMultiModule and compileMultiModule", async () => {
        const checked = await checkMultiModule([mathMod, appMod], {
            moduleName: "custom_bundle",
        });
        expect(checked.ok).toBe(true);
        expect(checked.mergedModule?.name).toBe("custom_bundle");

        const compiled = await compileMultiModule([mathMod, appMod], {
            backend: "typescript",
            moduleName: "custom_bundle",
        });
        expect(compiled.ok).toBe(true);
        expect(compiled.mergedModule?.name).toBe("custom_bundle");

        const bridge = generateTsBridge(compiled.mergedModule!);
        expect(bridge).toContain('for Edict module "custom_bundle"');
    });
});

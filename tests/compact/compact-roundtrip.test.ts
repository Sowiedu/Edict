// =============================================================================
// Compact AST Serializer (`compactAst`) & Round-Trip Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
    compactAst,
    expandCompact,
    isCompactAst,
} from "../../src/compact/expand.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { buildAbiManifest } from "../../src/codegen/ts-bridge.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const examplesDir = resolve(__dirname, "..", "..", "examples");

function loadExample(name: string): unknown {
    return JSON.parse(readFileSync(resolve(examplesDir, `${name}.edict.json`), "utf-8"));
}

describe("compactAst — serialization rules", () => {
    it("abbreviates kind and keys, strips IDs by default, and omits empty default arrays", () => {
        const mod = {
            kind: "module",
            id: "mod-001",
            name: "demo",
            imports: [],
            definitions: [
                {
                    kind: "enum",
                    id: "en-001",
                    name: "Color",
                    variants: [
                        { kind: "variant", id: "v-1", name: "Red", fields: [] },
                        {
                            kind: "variant",
                            id: "v-2",
                            name: "Rgb",
                            fields: [
                                { kind: "field", id: "f-1", name: "r", type: { kind: "basic", name: "Int" } },
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "lit-1", value: 7 }],
                },
            ],
        };

        const snapshot = structuredClone(mod);
        const compact = compactAst(mod) as Record<string, unknown>;

        // Original is never mutated
        expect(mod).toEqual(snapshot);

        expect(isCompactAst(compact)).toBe(true);
        expect(compact.k).toBe("mod");
        expect(compact.n).toBe("demo");
        expect("i" in compact).toBe(false);
        expect("im" in compact).toBe(false); // empty imports omitted

        const defs = compact.ds as Record<string, unknown>[];
        const colorEnum = defs[0]!;
        expect(colorEnum.k).toBe("en");
        expect("i" in colorEnum).toBe(false);
        const variants = colorEnum.vs as Record<string, unknown>[];
        expect(variants[0]).toEqual({ k: "var", n: "Red" }); // empty fields omitted

        const mainFn = defs[1]!;
        expect(mainFn.k).toBe("fn");
        expect(mainFn.ex).toBe(true);
        expect("i" in mainFn).toBe(false);
        expect("ps" in mainFn).toBe(false); // empty params omitted
        expect("ct" in mainFn).toBe(false); // empty contracts omitted
        expect(mainFn.b).toEqual([{ k: "lit", v: 7 }]);

        // Compact form is meaningfully smaller
        expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(mod).length * 0.65);
    });

    it("preserves node IDs as 'i' when stripIds is false", () => {
        const mod = loadExample("hello");
        const compact = compactAst(mod, { stripIds: false }) as Record<string, unknown>;
        expect(compact.k).toBe("mod");
        expect(compact.i).toBe("mod-hello-001");
        const defs = compact.ds as Record<string, unknown>[];
        expect(defs[0]!.i).toBe("fn-main-001");
    });

    it("is idempotent on already-compact ASTs", () => {
        const mod = loadExample("arithmetic");
        const c1 = compactAst(mod);
        const c2 = compactAst(c1);
        expect(c2).toEqual(c1);
    });

    it("preserves plain dictionary keys inside import.types verbatim", () => {
        const modWithTypedImport = {
            kind: "module",
            id: "mod-imp",
            name: "typed_imp",
            imports: [
                {
                    kind: "import",
                    id: "imp-1",
                    module: "host",
                    names: ["value", "name"],
                    types: {
                        value: {
                            kind: "fn_type",
                            params: [{ kind: "basic", name: "Int" }],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "Int" },
                        },
                        name: {
                            kind: "fn_type",
                            params: [],
                            effects: ["io"],
                            returnType: { kind: "basic", name: "String" },
                        },
                    },
                },
            ],
            definitions: [],
        };

        const compact = compactAst(modWithTypedImport) as Record<string, unknown>;
        const imp = (compact.im as Record<string, unknown>[])[0]!;
        const typesMap = imp.ts as Record<string, Record<string, unknown>>;
        // Keys "value" and "name" are NOT abbreviated to "v" or "n"
        expect(Object.keys(typesMap).sort()).toEqual(["name", "value"]);
        expect(typesMap.value!.k).toBe("ft");

        const expanded = expandCompact(compact) as Record<string, unknown>;
        const expImp = (expanded.imports as Record<string, unknown>[])[0]!;
        const expTypes = expImp.types as Record<string, Record<string, unknown>>;
        expect(Object.keys(expTypes).sort()).toEqual(["name", "value"]);
        expect(expTypes.value!.kind).toBe("fn_type");
    });
});

describe("compactAst — E2E round-trip through check() and compile()", () => {
    const sampleExamples = [
        "hello",
        "arithmetic",
        "fibonacci",
        "records",
        "enums",
        "closures",
        "contracts",
    ];

    for (const name of sampleExamples) {
        it(`round-trips example "${name}" through compactAst → expandCompact → check → compile identically`, async () => {
            const original = loadExample(name);
            const compact = compactAst(original);
            expect(isCompactAst(compact)).toBe(true);

            const expanded = expandCompact(compact);

            const [origCheck, rtCheck] = await Promise.all([
                check(original),
                check(expanded),
            ]);
            expect(origCheck.ok).toBe(true);
            expect(rtCheck.ok).toBe(true);

            const origComp = compile(origCheck.module!, {
                backend: "typescript",
                typeInfo: origCheck.typeInfo,
            });
            const rtComp = compile(rtCheck.module!, {
                backend: "typescript",
                typeInfo: rtCheck.typeInfo,
            });
            expect(origComp.ok).toBe(true);
            expect(rtComp.ok).toBe(true);
            if (!origComp.ok || !rtComp.ok) return;

            // Identical ABI manifest and identical compiled WASM bytes
            expect(buildAbiManifest(rtCheck.module!)).toEqual(buildAbiManifest(origCheck.module!));
            expect(Array.from(rtComp.wasm)).toEqual(Array.from(origComp.wasm));

            // Identical runtime behavior
            const [origRun, rtRun] = await Promise.all([
                runDirect(origComp.wasm, "main"),
                runDirect(rtComp.wasm, "main"),
            ]);
            expect(rtRun.exitCode).toBe(origRun.exitCode);
            expect(rtRun.output).toBe(origRun.output);
            expect(rtRun.returnValue).toBe(origRun.returnValue);
        });
    }
});

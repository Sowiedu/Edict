// =============================================================================
// Round 18: Diagnostic & Lint Warning for Modules with Zero Exported Functions
// =============================================================================

import { describe, it, expect } from "vitest";
import type { EdictModule, Expression, FunctionDef, Param } from "../../src/ast/nodes.js";
import { check } from "../../src/check.js";
import { checkBrowser } from "../../src/check-browser.js";
import { checkBrowserFull } from "../../src/check-browser-full.js";
import { checkMultiModule } from "../../src/multi-module.js";
import { lint } from "../../src/lint/lint.js";
import { noExportedFunctions } from "../../src/lint/warnings.js";
import {
    findUnexportedModuleFunctions,
    collectModuleDiagnostics,
} from "../../src/checker/module-diagnostics.js";

// =============================================================================
// AST Builder Helpers
// =============================================================================

const T_INT = { kind: "basic", name: "Int" } as const;
const T_STR = { kind: "basic", name: "String" } as const;

let nextId = 1;
function uid(prefix: string): string {
    return `${prefix}-${nextId++}`;
}

function lit(value: string | number | boolean, id?: string): Expression {
    return { kind: "literal", id: id ?? uid("lit"), value };
}

function ident(name: string, id?: string): Expression {
    return { kind: "ident", id: id ?? uid("id"), name };
}

function param(name: string, type: Param["type"] = T_INT): Param {
    return { kind: "param", id: uid("param"), name, type };
}

function makeFn(
    name: string,
    params: Param[],
    returnType: FunctionDef["returnType"],
    body: Expression[],
    options?: {
        id?: string;
        export?: boolean;
        contracts?: FunctionDef["contracts"];
    },
): FunctionDef {
    const fn: FunctionDef = {
        kind: "fn",
        id: options?.id ?? uid(`fn-${name}`),
        name,
        params,
        effects: ["pure"],
        returnType,
        contracts: options?.contracts ?? [],
        body,
    };
    if (options?.export !== undefined) {
        fn.export = options.export;
    }
    return fn;
}

function makeModule(
    definitions: EdictModule["definitions"],
    name = "export_diag_test",
    id?: string,
): EdictModule {
    return {
        kind: "module",
        id: id ?? uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

const EXPECTED_DETAIL =
    "module_has_functions_but_no_main_or_export_true;wasm_has_only_runtime_exports";

// =============================================================================
// 1. Direct unit tests for module-diagnostics & warning factory
// =============================================================================

describe("findUnexportedModuleFunctions & collectModuleDiagnostics", () => {
    it("returns info when module defines functions with neither main nor export: true", () => {
        const mod = makeModule(
            [
                makeFn("alpha", [param("x")], T_INT, [ident("x")], { id: "fn-alpha-01" }),
                makeFn("beta", [param("y")], T_INT, [ident("y")], { id: "fn-beta-02", export: false }),
            ],
            "my_lib",
            "mod-unexported-01",
        );

        expect(findUnexportedModuleFunctions(mod)).toEqual({
            moduleId: "mod-unexported-01",
            moduleName: "my_lib",
            functionNames: ["alpha", "beta"],
            firstFunctionId: "fn-alpha-01",
        });

        expect(collectModuleDiagnostics(mod)).toEqual([
            {
                diagnostic: "no_exported_functions",
                functionName: "my_lib",
                nodeId: "mod-unexported-01",
                phase: "checker",
                detail: EXPECTED_DETAIL,
            },
        ]);
    });

    it("returns null for empty / type-only / const-only modules", () => {
        const emptyMod = makeModule([], "empty_mod");
        const typeConstMod = makeModule([
            {
                kind: "type",
                id: uid("type"),
                name: "Score",
                definition: T_INT,
            },
            {
                kind: "record",
                id: uid("rec"),
                name: "Point",
                fields: [
                    { kind: "field", id: uid("f"), name: "x", type: T_INT },
                    { kind: "field", id: uid("f"), name: "y", type: T_INT },
                ],
            },
            {
                kind: "const",
                id: uid("const"),
                name: "LIMIT",
                type: T_INT,
                value: lit(100),
            },
        ], "types_only");

        expect(findUnexportedModuleFunctions(emptyMod)).toBeNull();
        expect(collectModuleDiagnostics(emptyMod)).toEqual([]);
        expect(findUnexportedModuleFunctions(typeConstMod)).toBeNull();
        expect(collectModuleDiagnostics(typeConstMod)).toEqual([]);
    });

    it("noExportedFunctions factory builds expected shape with and without suggestion", () => {
        const withSuggestion = noExportedFunctions("mod-1", "math", ["add", "sub"], "fn-add");
        expect(withSuggestion).toEqual({
            warning: "no_exported_functions",
            severity: "warning",
            nodeId: "mod-1",
            moduleName: "math",
            functionNames: ["add", "sub"],
            suggestion: {
                nodeId: "fn-add",
                field: "export",
                value: true,
            },
        });

        const withoutSuggestion = noExportedFunctions("mod-2", "math", ["add"]);
        expect(withoutSuggestion).toEqual({
            warning: "no_exported_functions",
            severity: "warning",
            nodeId: "mod-2",
            moduleName: "math",
            functionNames: ["add"],
        });
        expect("suggestion" in withoutSuggestion).toBe(false);
    });
});

// =============================================================================
// 2. Modules with 1+ functions and zero exports across all pipeline entrypoints
// =============================================================================

describe("modules with zero exported functions", () => {
    it("emits no_exported_functions in lint(), check(), checkBrowser(), and checkBrowserFull() while staying ok and verified", async () => {
        const mod = makeModule(
            [
                makeFn(
                    "inc",
                    [param("x")],
                    T_INT,
                    [
                        {
                            kind: "binop",
                            id: uid("add"),
                            op: "+",
                            left: ident("x"),
                            right: lit(1),
                        },
                    ],
                    {
                        id: "fn-inc-001",
                        contracts: [
                            {
                                kind: "post",
                                id: uid("post"),
                                condition: {
                                    kind: "binop",
                                    id: uid("gt"),
                                    op: ">",
                                    left: ident("result"),
                                    right: ident("x"),
                                },
                            },
                        ],
                    },
                ),
                makeFn("helper", [param("s", T_STR)], T_STR, [ident("s")], { id: "fn-helper-002" }),
            ],
            "unexported_mod",
            "mod-zero-exp-001",
        );

        // lint()
        const warnings = lint(mod);
        const noExpWarnings = warnings.filter(w => w.warning === "no_exported_functions");
        expect(noExpWarnings).toEqual([
            {
                warning: "no_exported_functions",
                severity: "warning",
                nodeId: "mod-zero-exp-001",
                moduleName: "unexported_mod",
                functionNames: ["inc", "helper"],
                suggestion: {
                    nodeId: "fn-inc-001",
                    field: "export",
                    value: true,
                },
            },
        ]);

        // check()
        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(true);
        expect(checkRes.errors).toEqual([]);
        const checkNoExp = (checkRes.diagnostics ?? []).filter(
            d => d.diagnostic === "no_exported_functions",
        );
        expect(checkNoExp).toEqual([
            {
                diagnostic: "no_exported_functions",
                functionName: "unexported_mod",
                nodeId: "mod-zero-exp-001",
                phase: "checker",
                detail: EXPECTED_DETAIL,
            },
        ]);
        // Non-blocking: coverage and verdict remain verified
        expect(checkRes.coverage?.effects).toEqual({ checked: 2, skipped: 0, total: 2 });
        expect(checkRes.coverage?.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });
        expect(checkRes.verdict?.status).toBe("verified");
        expect(checkRes.verdict?.skippedContracts).toEqual([]);
        expect(checkRes.verdict?.trustedAxioms).toEqual([]);

        // checkBrowser()
        const browserRes = checkBrowser(mod);
        expect(browserRes.ok).toBe(true);
        if (!browserRes.ok) return;
        expect(
            browserRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions"),
        ).toEqual([
            {
                diagnostic: "no_exported_functions",
                functionName: "unexported_mod",
                nodeId: "mod-zero-exp-001",
                phase: "checker",
                detail: EXPECTED_DETAIL,
            },
        ]);

        // checkBrowserFull()
        const browserFullRes = checkBrowserFull(mod);
        expect(browserFullRes.ok).toBe(true);
        if (!browserFullRes.ok) return;
        expect(
            browserFullRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions"),
        ).toEqual([
            {
                diagnostic: "no_exported_functions",
                functionName: "unexported_mod",
                nodeId: "mod-zero-exp-001",
                phase: "checker",
                detail: EXPECTED_DETAIL,
            },
        ]);
        expect(browserFullRes.coverage.effects).toEqual({ checked: 2, skipped: 0, total: 2 });
        expect(browserFullRes.coverage.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });
    });

    it("emits no_exported_functions in checkMultiModule() when merged bundle has no exports", async () => {
        const modA: EdictModule = {
            kind: "module",
            id: uid("mod-a"),
            name: "util",
            imports: [],
            definitions: [
                makeFn("double", [param("x")], T_INT, [
                    { kind: "binop", id: uid("mul"), op: "*", left: ident("x"), right: lit(2) },
                ]),
            ],
        };
        const modB: EdictModule = {
            kind: "module",
            id: uid("mod-b"),
            name: "logic",
            imports: [
                { kind: "import", id: uid("imp"), module: "util", names: ["double"] },
            ],
            definitions: [
                makeFn("quadruple", [param("x")], T_INT, [
                    {
                        kind: "call",
                        id: uid("call1"),
                        fn: ident("double"),
                        args: [
                            {
                                kind: "call",
                                id: uid("call2"),
                                fn: ident("double"),
                                args: [ident("x")],
                            },
                        ],
                    },
                ]),
            ],
        };

        const res = await checkMultiModule([modA, modB]);
        expect(res.ok).toBe(true);
        expect(res.verdict?.status).toBe("verified");
        const noExp = (res.diagnostics ?? []).filter(
            d => d.diagnostic === "no_exported_functions",
        );
        expect(noExp).toHaveLength(1);
        expect(noExp[0]).toMatchObject({
            diagnostic: "no_exported_functions",
            phase: "checker",
            detail: EXPECTED_DETAIL,
        });
    });
});

// =============================================================================
// 3. Zero false positives for exported functions, main, type-only, multi-module
// =============================================================================

describe("modules that must NOT emit no_exported_functions", () => {
    it("emits zero warnings/diagnostics when at least one function has export: true (no main)", async () => {
        const mod = makeModule([
            makeFn("internal", [param("x")], T_INT, [ident("x")]),
            makeFn("api", [param("x")], T_INT, [ident("x")], { export: true }),
        ]);

        expect(lint(mod).filter(w => w.warning === "no_exported_functions")).toEqual([]);

        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(true);
        expect(checkRes.diagnostics?.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);
        expect(checkRes.verdict?.status).toBe("verified");

        const browserRes = checkBrowser(mod);
        expect(browserRes.ok).toBe(true);
        if (browserRes.ok) {
            expect(browserRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);
        }

        const browserFullRes = checkBrowserFull(mod);
        expect(browserFullRes.ok).toBe(true);
        if (browserFullRes.ok) {
            expect(browserFullRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);
        }
    });

    it("emits zero warnings/diagnostics when module defines main (without export: true)", async () => {
        const mod = makeModule([
            makeFn("helper", [param("x")], T_INT, [ident("x")]),
            makeFn("main", [], T_INT, [lit(42)]),
        ]);

        expect(lint(mod).filter(w => w.warning === "no_exported_functions")).toEqual([]);

        const checkRes = await check(mod);
        expect(checkRes.ok).toBe(true);
        expect(checkRes.diagnostics?.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);

        const browserRes = checkBrowser(mod);
        expect(browserRes.ok).toBe(true);
        if (browserRes.ok) {
            expect(browserRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);
        }

        const browserFullRes = checkBrowserFull(mod);
        expect(browserFullRes.ok).toBe(true);
        if (browserFullRes.ok) {
            expect(browserFullRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);
        }
    });

    it("emits zero warnings/diagnostics for type-only and empty-definitions modules", async () => {
        const emptyMod = makeModule([], "empty_only");
        const typeOnlyMod = makeModule(
            [
                {
                    kind: "type",
                    id: uid("t"),
                    name: "Count",
                    definition: T_INT,
                },
                {
                    kind: "const",
                    id: uid("c"),
                    name: "ZERO",
                    type: T_INT,
                    value: lit(0),
                },
            ],
            "types_and_consts",
        );

        for (const mod of [emptyMod, typeOnlyMod]) {
            expect(lint(mod).filter(w => w.warning === "no_exported_functions")).toEqual([]);

            const checkRes = await check(mod);
            expect(checkRes.ok).toBe(true);
            expect(checkRes.diagnostics?.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);

            const browserRes = checkBrowser(mod);
            expect(browserRes.ok).toBe(true);
            if (browserRes.ok) {
                expect(browserRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);
            }

            const browserFullRes = checkBrowserFull(mod);
            expect(browserFullRes.ok).toBe(true);
            if (browserFullRes.ok) {
                expect(browserFullRes.diagnostics.filter(d => d.diagnostic === "no_exported_functions")).toEqual([]);
            }
        }
    });

    it("emits zero no_exported_functions in checkMultiModule() when sub-module A is unexported helper and sub-module B exports a function", async () => {
        const modA: EdictModule = {
            kind: "module",
            id: uid("mod-helper"),
            name: "helpers",
            imports: [],
            definitions: [
                makeFn("triple", [param("x")], T_INT, [
                    { kind: "binop", id: uid("mul"), op: "*", left: ident("x"), right: lit(3) },
                ]),
            ],
        };
        const modB: EdictModule = {
            kind: "module",
            id: uid("mod-entry"),
            name: "api",
            imports: [
                { kind: "import", id: uid("imp"), module: "helpers", names: ["triple"] },
            ],
            definitions: [
                makeFn(
                    "compute",
                    [param("x")],
                    T_INT,
                    [{ kind: "call", id: uid("call"), fn: ident("triple"), args: [ident("x")] }],
                    { export: true },
                ),
            ],
        };

        const res = await checkMultiModule([modA, modB]);
        expect(res.ok).toBe(true);
        expect(res.verdict?.status).toBe("verified");
        expect(
            (res.diagnostics ?? []).filter(d => d.diagnostic === "no_exported_functions"),
        ).toEqual([]);
    });
});

// =============================================================================
// 4. Compact AST (`ex: true` vs omitted `ex`)
// =============================================================================

describe("compact AST support via check()", () => {
    it("emits no_exported_functions when compact fn omits `ex`, and clears it with `ex: true`", async () => {
        const compactUnexported = {
            k: "mod",
            i: "mod-compact-unexp",
            n: "compact_lib",
            im: [],
            ds: [
                {
                    k: "fn",
                    i: "fn-compact-add",
                    n: "add",
                    ps: [
                        { k: "p", i: "p-a", n: "a", t: { k: "b", n: "Int" } },
                        { k: "p", i: "p-b", n: "b", t: { k: "b", n: "Int" } },
                    ],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [
                        {
                            k: "bin",
                            i: "bin-1",
                            op: "+",
                            l: { k: "id", i: "id-a", n: "a" },
                            r: { k: "id", i: "id-b", n: "b" },
                        },
                    ],
                },
            ],
        };

        const resUnexp = await check(compactUnexported);
        expect(resUnexp.ok).toBe(true);
        expect(resUnexp.verdict?.status).toBe("verified");
        expect(
            (resUnexp.diagnostics ?? []).filter(d => d.diagnostic === "no_exported_functions"),
        ).toEqual([
            {
                diagnostic: "no_exported_functions",
                functionName: "compact_lib",
                nodeId: "mod-compact-unexp",
                phase: "checker",
                detail: EXPECTED_DETAIL,
            },
        ]);

        const compactExported = {
            ...compactUnexported,
            i: "mod-compact-exp",
            ds: [
                {
                    ...compactUnexported.ds[0],
                    ex: true,
                },
            ],
        };

        const resExp = await check(compactExported);
        expect(resExp.ok).toBe(true);
        expect(resExp.verdict?.status).toBe("verified");
        expect(
            (resExp.diagnostics ?? []).filter(d => d.diagnostic === "no_exported_functions"),
        ).toEqual([]);
    });
});

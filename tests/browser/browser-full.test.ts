// =============================================================================
// Browser-Full Bundle Tests — verify full browser pipeline (compile + run)
// =============================================================================
// Tests the browser-full entry point which adds codegen (binaryen) and
// browser WASM execution to the lightweight browser bundle.

import { describe, it, expect } from "vitest";
import {
    // Re-exported from browser.ts
    validate,
    checkBrowser,
    // New in browser-full
    checkBrowserFull,
    compile,
    compileBrowser,
    compileBrowserFull,
    runBrowser,
    runBrowserDirect,
    runInterpreted,
    isZ3Initialized,
    isZ3Ready,
    resetZ3,
    BrowserHostAdapter,
} from "../../src/browser-full.js";
import { check } from "../../src/check.js";
import type {
    CompileBrowserResult,
    CompileBrowserFullResult,
} from "../../src/browser-full.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** fn main() -> Int { 2 + 3 } */
const addProgram = {
    kind: "module",
    id: "mod-add",
    name: "add_test",
    imports: [],
    definitions: [{
        kind: "fn",
        id: "fn-main-001",
        name: "main",
        params: [],
        effects: [],
        returnType: { kind: "basic", name: "Int" },
        contracts: [],
        body: [{
            kind: "binop",
            id: "binop-001",
            op: "+",
            left: { kind: "literal", id: "lit-001", value: 2 },
            right: { kind: "literal", id: "lit-002", value: 3 },
        }],
    }],
};

/** fn main() -> Int { print("hello"); 0 } */
const printProgram = {
    kind: "module",
    id: "mod-print",
    name: "print_test",
    imports: [],
    definitions: [{
        kind: "fn",
        id: "fn-main-001",
        name: "main",
        params: [],
        effects: ["io"],
        returnType: { kind: "basic", name: "Int" },
        contracts: [],
        body: [
            {
                kind: "call",
                id: "call-001",
                fn: { kind: "ident", id: "ident-001", name: "print" },
                args: [{ kind: "literal", id: "lit-001", value: "hello" }],
            },
            { kind: "literal", id: "lit-002", value: 0 },
        ],
    }],
};

/** Invalid module: unknown function */
const invalidModule = {
    kind: "module",
    id: "mod-bad",
    name: "bad",
    imports: [],
    definitions: [{
        kind: "fn",
        id: "fn-main-001",
        name: "main",
        params: [],
        effects: [],
        returnType: { kind: "basic", name: "Int" },
        contracts: [],
        body: [{
            kind: "call",
            id: "call-bad",
            fn: { kind: "ident", id: "ident-bad", name: "nonexistent_function" },
            args: [],
        }],
    }],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("browser-full", () => {
    describe("exports", () => {
        it("re-exports lightweight browser APIs", () => {
            expect(typeof validate).toBe("function");
            expect(typeof checkBrowser).toBe("function");
        });

        it("exports compile function", () => {
            expect(typeof compile).toBe("function");
        });

        it("exports convenience wrappers", () => {
            expect(typeof compileBrowser).toBe("function");
            expect(typeof compileBrowserFull).toBe("function");
        });

        it("exports browser runner", () => {
            expect(typeof runBrowserDirect).toBe("function");
        });

        it("exports BrowserHostAdapter", () => {
            expect(typeof BrowserHostAdapter).toBe("function");
        });

        it("exports Z3 status check", () => {
            expect(typeof isZ3Initialized).toBe("function");
        });
    });

    describe("compileBrowser (no Z3)", () => {
        it("compiles a valid module to WASM", () => {
            const result: CompileBrowserResult = compileBrowser(addProgram);
            expect(result.ok).toBe(true);
            expect(result.wasm).toBeInstanceOf(Uint8Array);
            expect(result.wasm!.length).toBeGreaterThan(0);
            expect(result.errors).toEqual([]);
        });

        it("returns errors for invalid module", () => {
            const result: CompileBrowserResult = compileBrowser(invalidModule);
            expect(result.ok).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
            expect(result.wasm).toBeUndefined();
        });

        it("returns errors for non-object input", () => {
            const result: CompileBrowserResult = compileBrowser("not a module");
            expect(result.ok).toBe(false);
        });

        it("returns typeInfo on success", () => {
            const result: CompileBrowserResult = compileBrowser(addProgram);
            expect(result.ok).toBe(true);
            expect(result.typeInfo).toBeDefined();
        });
    });

    describe("compileBrowserFull (async, with optional Z3)", () => {
        it("compiles a valid module to WASM", async () => {
            const result: CompileBrowserFullResult = await compileBrowserFull(addProgram);
            expect(result.ok).toBe(true);
            expect(result.wasm).toBeInstanceOf(Uint8Array);
            expect(result.wasm!.length).toBeGreaterThan(0);
            expect(result.errors).toEqual([]);
        });

        it("returns errors for invalid module", async () => {
            const result: CompileBrowserFullResult = await compileBrowserFull(invalidModule);
            expect(result.ok).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
        });
    });

    describe("runBrowserDirect", () => {
        it("executes compiled WASM and returns result", async () => {
            const compileResult = compileBrowser(addProgram);
            expect(compileResult.ok).toBe(true);

            const runResult = await runBrowserDirect(compileResult.wasm!);
            expect(runResult.exitCode).toBe(0);
            expect(runResult.returnValue).toBe(5); // 2 + 3
        });

        it("captures print output", async () => {
            const compileResult = compileBrowser(printProgram);
            expect(compileResult.ok).toBe(true);

            const runResult = await runBrowserDirect(compileResult.wasm!);
            expect(runResult.exitCode).toBe(0);
            expect(runResult.output).toContain("hello");
        });

        it("returns error for invalid WASM", async () => {
            const result = await runBrowserDirect(new Uint8Array([0, 1, 2, 3]));
            expect(result.exitCode).toBe(1);
            expect(result.output).toContain("WASM instantiation error");
        });

        it("returns error for missing entry function", async () => {
            const compileResult = compileBrowser(addProgram);
            expect(compileResult.ok).toBe(true);

            const result = await runBrowserDirect(compileResult.wasm!, "nonexistent");
            expect(result.exitCode).toBe(1);
        });
    });

    describe("end-to-end: compile → run", () => {
        it("compiles and runs arithmetic", async () => {
            const compiled = compileBrowser(addProgram);
            expect(compiled.ok).toBe(true);

            const run = await runBrowserDirect(compiled.wasm!);
            expect(run.exitCode).toBe(0);
            expect(run.returnValue).toBe(5);
        });

        it("compiles and runs print", async () => {
            const compiled = compileBrowser(printProgram);
            expect(compiled.ok).toBe(true);

            const run = await runBrowserDirect(compiled.wasm!);
            expect(run.exitCode).toBe(0);
            expect(run.output).toContain("hello");
            expect(run.returnValue).toBe(0);
        });
    });

    // -----------------------------------------------------------------------
    // Z3 Integration — contract verification in browser-full pipeline
    // -----------------------------------------------------------------------

    describe("Z3 contract verification", () => {
        it("initializes Z3 successfully", async () => {
            const { initEdictBrowser } = await import("../../src/browser-full.js");
            const result = await initEdictBrowser();
            expect(result.ok).toBe(true);
        });

        it("isZ3Initialized returns true after init", async () => {
            // Z3 was initialized in the previous test (lazy singleton)
            expect(isZ3Initialized()).toBe(true);
        });

        it("compileBrowserFull proves a valid postcondition", async () => {
            /** fn absolute(x: Int) -> Int { post: result >= 0; if x < 0 then -x else x } */
            const contractProgram = {
                kind: "module",
                id: "mod-contract",
                name: "contract_test",
                imports: [],
                definitions: [{
                    kind: "fn",
                    id: "fn-absolute",
                    name: "absolute",
                    params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [{
                        kind: "post",
                        id: "post-nonneg",
                        condition: {
                            kind: "binop", id: "cond-gte", op: ">=",
                            left: { kind: "ident", id: "id-result", name: "result" },
                            right: { kind: "literal", id: "lit-0", value: 0 },
                        },
                    }],
                    body: [{
                        kind: "if",
                        id: "if-neg",
                        condition: {
                            kind: "binop", id: "cmp-lt", op: "<",
                            left: { kind: "ident", id: "id-x-cmp", name: "x" },
                            right: { kind: "literal", id: "lit-0-cmp", value: 0 },
                        },
                        then: [{
                            kind: "unop", id: "neg-x", op: "-",
                            operand: { kind: "ident", id: "id-x-neg", name: "x" },
                        }],
                        else: [{ kind: "ident", id: "id-x-ret", name: "x" }],
                    }],
                }, {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "call",
                        id: "call-abs",
                        fn: { kind: "ident", id: "id-absolute", name: "absolute" },
                        args: [{ kind: "literal", id: "lit-neg-7", value: -7 }],
                    }],
                }],
            };

            const result = await compileBrowserFull(contractProgram);
            expect(result.ok).toBe(true);
            expect(result.wasm).toBeInstanceOf(Uint8Array);
            expect(result.errors).toEqual([]);
            // Z3 should have verified the contract — coverage should be present
            expect(result.coverage).toBeDefined();
        });

        it("compileBrowserFull detects a contract violation", async () => {
            /** fn bad(x: Int) -> Int { post: result > 0; x } — fails when x <= 0 */
            const failingProgram = {
                kind: "module",
                id: "mod-fail",
                name: "fail_test",
                imports: [],
                definitions: [{
                    kind: "fn",
                    id: "fn-bad",
                    name: "main",
                    params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [{
                        kind: "post",
                        id: "post-positive",
                        condition: {
                            kind: "binop", id: "cond-gt", op: ">",
                            left: { kind: "ident", id: "id-result", name: "result" },
                            right: { kind: "literal", id: "lit-0", value: 0 },
                        },
                    }],
                    body: [{ kind: "ident", id: "id-x-ret", name: "x" }],
                }],
            };

            const result = await compileBrowserFull(failingProgram);
            // Contract verification should fail — postcondition can't be proven
            expect(result.ok).toBe(false);
            expect(result.errors.length).toBeGreaterThan(0);
            expect(result.errors.some(e => e.error === "contract_failure")).toBe(true);
        });

        it("Q11: isZ3Initialized stays in sync with resetZ3() and isZ3Ready()", async () => {
            const { initEdictBrowser } = await import("../../src/browser-full.js");
            resetZ3();
            expect(isZ3Ready()).toBe(false);
            expect(isZ3Initialized()).toBe(false);

            const res = await initEdictBrowser();
            expect(res.ok).toBe(true);
            expect(isZ3Ready()).toBe(true);
            expect(isZ3Initialized()).toBe(true);
        });
    });

    // -----------------------------------------------------------------------
    // BUG-4 Regression — checkBrowserFull coverage & sound solver
    // -----------------------------------------------------------------------

    describe("BUG-4: checkBrowserFull coverage and sound solver", () => {
        it("reports skipped effect checks accurately (matches check())", async () => {
            const modWithExternalImport = {
                kind: "module",
                id: "mod-ext-eff",
                name: "ext_eff_test",
                imports: [{
                    kind: "import",
                    id: "imp-ext",
                    module: "ext",
                    names: ["extFn"],
                }],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-caller",
                        name: "caller",
                        params: [],
                        effects: ["io"],
                        returnType: { kind: "basic", name: "Int" },
                        contracts: [],
                        body: [{
                            kind: "call",
                            id: "call-ext",
                            fn: { kind: "ident", id: "id-ext", name: "extFn" },
                            args: [{ kind: "literal", id: "lit-1", value: 1 }],
                        }],
                    },
                    {
                        kind: "fn",
                        id: "fn-pure",
                        name: "pureFn",
                        params: [],
                        effects: ["pure"],
                        returnType: { kind: "basic", name: "Int" },
                        contracts: [],
                        body: [{ kind: "literal", id: "lit-2", value: 42 }],
                    },
                ],
            };

            const fullRes = await check(modWithExternalImport);
            const browserRes = checkBrowserFull(modWithExternalImport);

            expect(fullRes.ok).toBe(true);
            expect(browserRes.ok).toBe(true);
            if (browserRes.ok) {
                expect(browserRes.coverage.effects.skipped).toBe(1);
                expect(browserRes.coverage.effects.checked).toBe(1);
                expect(browserRes.coverage.effects.total).toBe(2);
                expect(browserRes.coverage).toEqual(fullRes.coverage);
            }
        });

        it("catches contract counterexamples outside legacy [-128, 128] bound using sound solver", () => {
            // Postcondition `result != 500` fails at x = 500 (outside legacy bounded search [-128, 128])
            const largeCounterexampleMod = {
                kind: "module",
                id: "mod-large-ce",
                name: "large_ce",
                imports: [],
                definitions: [{
                    kind: "fn",
                    id: "fn-check",
                    name: "checkLarge",
                    params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [
                        {
                            kind: "pre",
                            id: "pre-pos",
                            condition: {
                                kind: "binop",
                                id: "b-pos",
                                op: ">",
                                left: { kind: "ident", id: "i-x1", name: "x" },
                                right: { kind: "literal", id: "l-0", value: 0 },
                            },
                        },
                        {
                            kind: "post",
                            id: "post-neq500",
                            condition: {
                                kind: "binop",
                                id: "b-neq",
                                op: "!=",
                                left: { kind: "ident", id: "i-res", name: "result" },
                                right: { kind: "literal", id: "l-500", value: 500 },
                            },
                        },
                    ],
                    body: [{ kind: "ident", id: "i-x2", name: "x" }],
                }],
            };

            const res = checkBrowserFull(largeCounterexampleMod);
            expect(res.ok).toBe(false);
            expect(res.errors.some(e => e.error === "contract_failure")).toBe(true);
        });
    });

    // -----------------------------------------------------------------------
    // BUG-5 Regression — canonical host builtin names in runInterpreted & runBrowser
    // -----------------------------------------------------------------------

    describe("BUG-5: canonical host builtins in runInterpreted and runBrowser", () => {
        /** Calls floatToString, boolToString, toUpperCase, toLowerCase, string_indexOf, string_startsWith, string_endsWith, randomInt, now */
        const canonicalBuiltinsProgram = {
            kind: "module",
            id: "mod-builtins-canon",
            name: "canonical_builtins",
            imports: [],
            definitions: [{
                kind: "fn",
                id: "fn-main-canon",
                name: "main",
                params: [],
                effects: ["io", "reads"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call", id: "c-p1",
                        fn: { kind: "ident", id: "i-p1", name: "println" },
                        args: [{
                            kind: "call", id: "c-f2s",
                            fn: { kind: "ident", id: "i-f2s", name: "floatToString" },
                            args: [{ kind: "literal", id: "l-f", value: 3.5 }],
                        }],
                    },
                    {
                        kind: "call", id: "c-p2",
                        fn: { kind: "ident", id: "i-p2", name: "println" },
                        args: [{
                            kind: "call", id: "c-b2s",
                            fn: { kind: "ident", id: "i-b2s", name: "boolToString" },
                            args: [{ kind: "literal", id: "l-b", value: true }],
                        }],
                    },
                    {
                        kind: "call", id: "c-p3",
                        fn: { kind: "ident", id: "i-p3", name: "println" },
                        args: [{
                            kind: "call", id: "c-up",
                            fn: { kind: "ident", id: "i-up", name: "toUpperCase" },
                            args: [{ kind: "literal", id: "l-s1", value: "hi" }],
                        }],
                    },
                    {
                        kind: "call", id: "c-p4",
                        fn: { kind: "ident", id: "i-p4", name: "println" },
                        args: [{
                            kind: "call", id: "c-lo",
                            fn: { kind: "ident", id: "i-lo", name: "toLowerCase" },
                            args: [{ kind: "literal", id: "l-s2", value: "BYE" }],
                        }],
                    },
                    {
                        kind: "let", id: "let-idx", name: "idx",
                        type: { kind: "basic", name: "Int" },
                        value: {
                            kind: "call", id: "c-idx",
                            fn: { kind: "ident", id: "i-idx", name: "string_indexOf" },
                            args: [
                                { kind: "literal", id: "l-hay", value: "abcdef" },
                                { kind: "literal", id: "l-ndl", value: "cd" },
                            ],
                        },
                    },
                    {
                        kind: "let", id: "let-sw", name: "sw",
                        type: { kind: "basic", name: "Bool" },
                        value: {
                            kind: "call", id: "c-sw",
                            fn: { kind: "ident", id: "i-sw", name: "string_startsWith" },
                            args: [
                                { kind: "literal", id: "l-sw1", value: "hello" },
                                { kind: "literal", id: "l-sw2", value: "he" },
                            ],
                        },
                    },
                    {
                        kind: "let", id: "let-ew", name: "ew",
                        type: { kind: "basic", name: "Bool" },
                        value: {
                            kind: "call", id: "c-ew",
                            fn: { kind: "ident", id: "i-ew", name: "string_endsWith" },
                            args: [
                                { kind: "literal", id: "l-ew1", value: "hello" },
                                { kind: "literal", id: "l-ew2", value: "lo" },
                            ],
                        },
                    },
                    {
                        kind: "let", id: "let-rng", name: "rng",
                        type: { kind: "basic", name: "Int" },
                        value: {
                            kind: "call", id: "c-rng",
                            fn: { kind: "ident", id: "i-rng", name: "randomInt" },
                            args: [
                                { kind: "literal", id: "l-r1", value: 7 },
                                { kind: "literal", id: "l-r2", value: 7 },
                            ],
                        },
                    },
                    {
                        kind: "let", id: "let-ts", name: "ts",
                        type: { kind: "basic", name: "Int64" },
                        value: {
                            kind: "call", id: "c-now",
                            fn: { kind: "ident", id: "i-now", name: "now" },
                            args: [],
                        },
                    },
                    {
                        kind: "call", id: "c-p5",
                        fn: { kind: "ident", id: "i-p5", name: "println" },
                        args: [{
                            kind: "call", id: "c-b2s2",
                            fn: { kind: "ident", id: "i-b2s2", name: "boolToString" },
                            args: [{
                                kind: "binop", id: "b-and", op: "and",
                                left: { kind: "ident", id: "i-sw-ref", name: "sw" },
                                right: { kind: "ident", id: "i-ew-ref", name: "ew" },
                            }],
                        }],
                    },
                    {
                        kind: "binop", id: "b-ret", op: "+",
                        left: { kind: "ident", id: "i-idx-ref", name: "idx" },
                        right: { kind: "ident", id: "i-rng-ref", name: "rng" },
                    },
                ],
            }],
        };

        it("runInterpreted executes canonical camelCase host builtins without trapping", () => {
            const compiled = compileBrowser(canonicalBuiltinsProgram);
            expect(compiled.ok).toBe(true);

            const res = runInterpreted(Array.from(compiled.wasm!));
            expect(res.error).toBeUndefined();
            expect(res.exitCode).toBe(0);
            expect(res.returnValue).toBe(9); // idx (2) + rng (7)
            expect(res.output).toBe("3.5\ntrue\nHI\nbye\ntrue\n");
        });

        it("runBrowser Web Worker script executes canonical camelCase host builtins without syntax or link errors", async () => {
            const compiled = compileBrowser(canonicalBuiltinsProgram);
            expect(compiled.ok).toBe(true);

            // Simulate browser Worker/Blob/URL globals to execute runBrowser()'s inline workerScript
            const blobScripts = new Map<string, string>();
            const origWorker = (globalThis as Record<string, unknown>).Worker;
            const origBlob = (globalThis as Record<string, unknown>).Blob;
            const origCreateObjectURL = URL.createObjectURL;
            const origRevokeObjectURL = URL.revokeObjectURL;

            class FakeBlob {
                textContent: string;
                constructor(parts: string[]) {
                    this.textContent = parts.join("");
                }
            }

            class EvalWorker {
                onmessage: ((ev: { data: unknown }) => void) | null = null;
                onerror: ((err: { message: string }) => void) | null = null;
                private handler: ((ev: { data: unknown }) => Promise<void>) | null = null;

                constructor(url: string) {
                    const code = blobScripts.get(url)!;
                    const fakeSelf = {
                        onmessage: null as ((ev: { data: unknown }) => Promise<void>) | null,
                        postMessage: (data: unknown) => {
                            this.onmessage?.({ data });
                        },
                    };
                    // Compile and run the worker script — catches any syntax errors immediately
                    const initFn = new Function("self", code);
                    initFn(fakeSelf);
                    this.handler = fakeSelf.onmessage;
                }

                postMessage(data: unknown) {
                    queueMicrotask(() => {
                        this.handler?.({ data }).catch((err: Error) => {
                            this.onerror?.({ message: err.message });
                        });
                    });
                }

                terminate() {}
            }

            try {
                let urlSeq = 0;
                (globalThis as Record<string, unknown>).Blob = FakeBlob;
                (globalThis as Record<string, unknown>).Worker = EvalWorker;
                URL.createObjectURL = ((blob: unknown) => {
                    const u = `blob:test-${++urlSeq}`;
                    blobScripts.set(u, (blob as FakeBlob).textContent);
                    return u;
                }) as typeof URL.createObjectURL;
                URL.revokeObjectURL = ((u: string) => {
                    blobScripts.delete(u);
                }) as typeof URL.revokeObjectURL;

                const res = await runBrowser(compiled.wasm!, "main", { timeoutMs: 5_000 });
                expect(res.exitCode).toBe(0);
                expect(res.returnValue).toBe(9);
                expect(res.output).toBe("3.5\ntrue\nHI\nbye\ntrue\n");
            } finally {
                if (origWorker === undefined) delete (globalThis as Record<string, unknown>).Worker;
                else (globalThis as Record<string, unknown>).Worker = origWorker;
                if (origBlob === undefined) delete (globalThis as Record<string, unknown>).Blob;
                else (globalThis as Record<string, unknown>).Blob = origBlob;
                URL.createObjectURL = origCreateObjectURL;
                URL.revokeObjectURL = origRevokeObjectURL;
            }
        });
    });
});

// =============================================================================
// Round 13: Regex Argument-Swap & Dynamic Pattern Diagnostics Tests (p13-3)
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
import type { EdictModule, Expression, FunctionDef, Param } from "../../src/ast/nodes.js";
import { check } from "../../src/check.js";
import { checkBrowser } from "../../src/check-browser.js";
import { checkBrowserFull } from "../../src/check-browser-full.js";
import { checkMultiModule } from "../../src/multi-module.js";
import { lint } from "../../src/lint/lint.js";
import {
    regexReplaceSwappedArgs,
    dynamicRegexPattern,
} from "../../src/lint/warnings.js";
import { applyPatches } from "../../src/patch/apply.js";
import {
    looksLikeRegexPattern,
    findSwappedRegexReplaceCalls,
    findDynamicRegexPatternCalls,
} from "../../src/checker/regex-diagnostics.js";

// =============================================================================
// AST Builder Helpers
// =============================================================================

const T_STR = { kind: "basic", name: "String" } as const;
const T_INT = { kind: "basic", name: "Int" } as const;
const T_BOOL = { kind: "basic", name: "Bool" } as const;
const T_STR_ARR = { kind: "array", element: T_STR } as const;
const T_STR_ARR_ARR = { kind: "array", element: T_STR_ARR } as const;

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

function call(name: string, args: Expression[], id?: string): Expression {
    return {
        kind: "call",
        id: id ?? uid("call"),
        fn: ident(name),
        args,
    };
}

function param(name: string, type: Param["type"] = T_STR): Param {
    return { kind: "param", id: uid("param"), name, type };
}

function makeFn(
    name: string,
    params: Param[],
    returnType: FunctionDef["returnType"],
    body: Expression[],
    contracts: FunctionDef["contracts"] = [],
): FunctionDef {
    return {
        kind: "fn",
        id: uid(`fn-${name}`),
        name,
        export: true,
        params,
        effects: ["pure"],
        returnType,
        contracts,
        body,
    };
}

function makeModule(definitions: EdictModule["definitions"], name = "regex_diag_test"): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

// =============================================================================
// 1. looksLikeRegexPattern() heuristic precision
// =============================================================================

describe("looksLikeRegexPattern", () => {
    it("matches clear regex syntax", () => {
        const patterns = [
            "(?i)bot[0-9]+:[A-Za-z0-9_-]+",
            "(?m)^line",
            "(?-i)Case",
            "(?:foo|bar)",
            "(?=ahead)",
            "(?!neg)",
            "(?<=behind)x",
            "(?<!neg)x",
            "\\d+",
            "\\D",
            "\\w+",
            "\\W",
            "\\s+",
            "\\S+",
            "\\bword\\b",
            "\\B",
            "[0-9]",
            "[a-z]",
            "[^x]",
            "[A-Za-z0-9_-]+",
            "[aeiou]+",
            "[\\s_-]",
            ".*",
            ".+",
            "a{2,4}",
            "a{2,}",
            "(ab){3}",
            ".{5}",
            "(foo|bar)",
            "(\\w+)",
            "(ab)+",
            "^#",
            "^# ",
            "^hello$",
            "\\r?\\n",
            "foo\\.bar",
            "trailing+$",
        ];
        for (const p of patterns) {
            expect(looksLikeRegexPattern(p), `expected true for ${JSON.stringify(p)}`).toBe(true);
        }
    });

    it("rejects plain text literals, URLs, versions, bracketed labels, and placeholders", () => {
        const plainTexts = [
            "",
            "hello world",
            "foo-bar",
            "https://example.com/a?b=1",
            "https://example.com?a=1",
            "1.2.3",
            "status: ok",
            "plain literal text",
            "[redacted]",
            "[INFO] server started",
            "[2026-01-01] log entry",
            "[2020-05-09] log entry",
            "Hello {0}",
            "SSN: 123-45-6789",
            "price: 100$",
            "a + b = c",
            "foo | bar",
            "^",
            "C:\\Users\\alice",
        ];
        for (const s of plainTexts) {
            expect(looksLikeRegexPattern(s), `expected false for ${JSON.stringify(s)}`).toBe(false);
        }
    });
});

// =============================================================================
// 2. check() diagnostics & verification invariants
// =============================================================================

describe("check(): regex_replace_swapped_args diagnostic", () => {
    it("emits non-blocking regex_replace_swapped_args with clean coverage and verified verdict", async () => {
        const mod = makeModule([
            makeFn(
                "redact",
                [param("text")],
                T_STR,
                [
                    call(
                        "regexReplace",
                        [lit("(?i)bot[0-9]+:[A-Za-z0-9_-]+"), ident("text"), lit("[redacted]")],
                        "call-swapped-001",
                    ),
                ],
            ),
        ]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);

        const swapped = (res.diagnostics ?? []).filter(
            d => d.diagnostic === "regex_replace_swapped_args",
        );
        expect(swapped).toHaveLength(1);
        expect(swapped[0]).toEqual({
            diagnostic: "regex_replace_swapped_args",
            functionName: "redact",
            nodeId: "call-swapped-001",
            phase: "checker",
            detail: "expected_order=regexReplace(input,pattern,replacement);arg0_literal_looks_like_regex;arg1_dynamic_forces___regex_compile",
        });

        // Critical invariants: checker diagnostic must NOT count as skipped or degrade verdict
        expect(res.coverage?.contracts.skipped).toBe(0);
        expect(res.coverage?.effects.skipped).toBe(0);
        expect(res.coverage?.effects.checked).toBe(1);
        expect(res.verdict?.status).toBe("verified");
        expect(res.verdict?.trustedAxioms).toEqual([]);
        expect(res.verdict?.skippedContracts).toEqual([]);
    });

    it("preserves verified verdict and contract coverage alongside proven contracts", async () => {
        const mod = makeModule([
            makeFn(
                "inc",
                [param("x", T_INT)],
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
                [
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
            ),
            makeFn(
                "scrub",
                [param("text")],
                T_STR,
                [
                    call(
                        "regexReplace",
                        [lit("\\d{3}-\\d{4}"), ident("text"), lit("XXX")],
                        "call-swapped-002",
                    ),
                ],
            ),
        ]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.diagnostics?.some(d => d.diagnostic === "regex_replace_swapped_args")).toBe(true);
        expect(res.coverage?.contracts).toEqual({ proven: 1, skipped: 0, total: 1 });
        expect(res.coverage?.effects).toEqual({ checked: 2, skipped: 0, total: 2 });
        expect(res.verdict?.status).toBe("verified");
        expect(res.verdict?.provenContracts).toHaveLength(1);
        expect(res.verdict?.skippedContracts).toEqual([]);
    });

    it("emits zero diagnostics on correct regexReplace argument order", async () => {
        const mod = makeModule([
            makeFn(
                "redact",
                [param("text")],
                T_STR,
                [
                    call(
                        "regexReplace",
                        [ident("text"), lit("(?i)bot[0-9]+:[A-Za-z0-9_-]+"), lit("[redacted]")],
                    ),
                ],
            ),
        ]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("emits zero diagnostics on plain literal arg0 with dynamic pattern arg1", async () => {
        const mod = makeModule([
            makeFn(
                "replacePlain",
                [param("dynamicPat")],
                T_STR,
                [
                    call("regexReplace", [lit("plain literal text"), ident("dynamicPat"), lit("x")]),
                ],
            ),
            makeFn(
                "replaceUrl",
                [param("dynamicPat")],
                T_STR,
                [
                    call("regexReplace", [lit("https://example.com?a=1"), ident("dynamicPat"), lit("x")]),
                ],
            ),
            makeFn(
                "replaceBracketed",
                [param("dynamicPat")],
                T_STR,
                [
                    call("regexReplace", [lit("[redacted]"), ident("dynamicPat"), lit("x")]),
                ],
            ),
        ]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("emits zero diagnostics when both arg0 and arg1 are string literals", async () => {
        const mod = makeModule([
            makeFn(
                "bothLiterals",
                [],
                T_STR,
                [
                    call("regexReplace", [lit("[0-9]+"), lit("\\d"), lit("X")]),
                ],
            ),
        ]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toEqual([]);
    });

    it("does NOT emit dynamic_regex_pattern in check() diagnostics", async () => {
        const mod = makeModule([
            makeFn(
                "dynTest",
                [param("pat"), param("text")],
                T_BOOL,
                [call("regexTest", [ident("pat"), ident("text")])],
            ),
        ]);

        const res = await check(mod);
        expect(res.ok).toBe(true);
        expect(res.diagnostics).toEqual([]);
        expect(res.verdict?.status).toBe("verified");
    });

    it("respects shadowing by local parameters, let bindings, and module functions", async () => {
        const fnType = {
            kind: "fn_type",
            params: [T_STR, T_STR, T_STR],
            effects: ["pure"],
            returnType: T_STR,
        } as const;

        const modParamShadow = makeModule([
            makeFn(
                "withParam",
                [param("regexReplace", fnType), param("text")],
                T_STR,
                [
                    call("regexReplace", [lit("(?i)[a-z]+"), ident("text"), lit("x")]),
                ],
            ),
        ]);
        const resParam = await check(modParamShadow);
        expect(resParam.ok).toBe(true);
        expect(
            (resParam.diagnostics ?? []).filter(d => d.diagnostic === "regex_replace_swapped_args"),
        ).toEqual([]);

        const modLetShadow = makeModule([
            makeFn(
                "helper",
                [param("a"), param("b"), param("c")],
                T_STR,
                [ident("b")],
            ),
            makeFn(
                "withLet",
                [param("text")],
                T_STR,
                [
                    {
                        kind: "let",
                        id: uid("let"),
                        name: "regexReplace",
                        value: ident("helper"),
                    },
                    call("regexReplace", [lit("(?i)[a-z]+"), ident("text"), lit("x")]),
                ],
            ),
        ]);
        const resLet = await check(modLetShadow);
        expect(resLet.ok).toBe(true);
        expect(
            (resLet.diagnostics ?? []).filter(d => d.diagnostic === "regex_replace_swapped_args"),
        ).toEqual([]);

        // Scoping: let binding inside `then` branch does not shadow `else` branch,
        // and initializer of `let regexReplace = ...` is evaluated in the outer scope.
        const modScoped = makeModule([
            makeFn(
                "helper",
                [param("a"), param("b"), param("c")],
                T_STR,
                [ident("b")],
            ),
            makeFn(
                "scopedShadow",
                [param("flag", T_BOOL), param("text")],
                T_STR,
                [
                    {
                        kind: "if",
                        id: uid("if"),
                        condition: ident("flag"),
                        then: [
                            {
                                kind: "let",
                                id: uid("let"),
                                name: "regexReplace",
                                value: ident("helper"),
                            },
                            call("regexReplace", [lit("(?i)[a-z]+"), ident("text"), lit("x")], "call-shadowed-then"),
                        ],
                        else: [
                            call("regexReplace", [lit("(?i)[a-z]+"), ident("text"), lit("x")], "call-unshadowed-else"),
                        ],
                    },
                ],
            ),
        ]);
        const resScoped = await check(modScoped);
        expect(resScoped.ok).toBe(true);
        const scopedSwapped = (resScoped.diagnostics ?? []).filter(
            d => d.diagnostic === "regex_replace_swapped_args",
        );
        expect(scopedSwapped.map(d => d.nodeId)).toEqual(["call-unshadowed-else"]);
    });
});

// =============================================================================
// 3. checkBrowser(), checkBrowserFull(), and checkMultiModule()
// =============================================================================

describe("checkBrowser(), checkBrowserFull(), and checkMultiModule()", () => {
    it("checkBrowser() surfaces regex_replace_swapped_args cleanly", () => {
        const mod = makeModule([
            makeFn(
                "clean",
                [param("text")],
                T_STR,
                [
                    call(
                        "regexReplace",
                        [lit("(?i)bot[0-9]+:[A-Za-z0-9_-]+"), ident("text"), lit("[redacted]")],
                        "call-browser-001",
                    ),
                ],
            ),
        ]);

        const res = checkBrowser(mod);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.diagnostics).toHaveLength(1);
        expect(res.diagnostics[0]).toMatchObject({
            diagnostic: "regex_replace_swapped_args",
            functionName: "clean",
            nodeId: "call-browser-001",
            phase: "checker",
        });
    });

    it("checkBrowserFull() surfaces regex_replace_swapped_args without counting as skipped effect", () => {
        const mod = makeModule([
            makeFn(
                "clean",
                [param("text")],
                T_STR,
                [
                    call(
                        "regexReplace",
                        [lit("\\s+"), ident("text"), lit(" ")],
                        "call-bfull-001",
                    ),
                ],
            ),
        ]);

        const res = checkBrowserFull(mod);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.diagnostics).toHaveLength(1);
        expect(res.diagnostics[0]!.diagnostic).toBe("regex_replace_swapped_args");
        expect(res.coverage.effects).toEqual({ checked: 1, skipped: 0, total: 1 });
        expect(res.coverage.contracts).toEqual({ proven: 0, skipped: 0, total: 0 });
    });

    it("checkMultiModule() surfaces regex_replace_swapped_args once with zero duplicates", async () => {
        const modSanitize: EdictModule = {
            kind: "module",
            id: uid("mod-san"),
            name: "sanitize",
            imports: [],
            definitions: [
                makeFn(
                    "redactToken",
                    [param("text")],
                    T_STR,
                    [
                        call(
                            "regexReplace",
                            [lit("(?i)bot[0-9]+:[A-Za-z0-9_-]+"), ident("text"), lit("[redacted]")],
                            "call-multi-swapped",
                        ),
                    ],
                ),
            ],
        };

        const modApp: EdictModule = {
            kind: "module",
            id: uid("mod-app"),
            name: "app",
            imports: [
                {
                    kind: "import",
                    id: uid("imp"),
                    module: "sanitize",
                    names: ["redactToken"],
                },
            ],
            definitions: [
                makeFn(
                    "main",
                    [param("input")],
                    T_STR,
                    [call("redactToken", [ident("input")])],
                ),
            ],
        };

        const res = await checkMultiModule([modSanitize, modApp]);
        expect(res.ok).toBe(true);
        const swapped = (res.diagnostics ?? []).filter(
            d => d.diagnostic === "regex_replace_swapped_args",
        );
        expect(swapped).toHaveLength(1);
        expect(swapped[0]).toMatchObject({
            diagnostic: "regex_replace_swapped_args",
            functionName: "redactToken",
            nodeId: "call-multi-swapped",
            phase: "checker",
        });
        expect(res.coverage?.effects.skipped).toBe(0);
        expect(res.coverage?.contracts.skipped).toBe(0);
        expect(res.verdict?.status).toBe("verified");
    });
});

// =============================================================================
// 4. lint() warnings: regex_replace_swapped_args & dynamic_regex_pattern
// =============================================================================

describe("lint(): regex warnings", () => {
    it("emits regex_replace_swapped_args (and skips duplicate dynamic_regex_pattern) on swapped call", () => {
        const mod = makeModule([
            makeFn(
                "redact",
                [param("text")],
                T_STR,
                [
                    call(
                        "regexReplace",
                        [lit("(?i)bot[0-9]+:[A-Za-z0-9_-]+"), ident("text"), lit("[redacted]")],
                        "call-lint-swapped",
                    ),
                ],
            ),
        ]);

        const warnings = lint(mod);
        const swapped = warnings.filter(w => w.warning === "regex_replace_swapped_args");
        const dynamic = warnings.filter(w => w.warning === "dynamic_regex_pattern");

        expect(swapped).toHaveLength(1);
        expect(swapped[0]).toMatchObject({
            warning: "regex_replace_swapped_args",
            severity: "warning",
            nodeId: "call-lint-swapped",
            functionName: "redact",
            suspectedPattern: "(?i)bot[0-9]+:[A-Za-z0-9_-]+",
            expectedSignature: "regexReplace(input, pattern, replacement)",
        });
        expect(swapped[0]!.suggestion?.nodeId).toBe("call-lint-swapped");
        expect(swapped[0]!.suggestion?.field).toBe("args");

        // No duplicate dynamic_regex_pattern on the same call site
        expect(dynamic).toEqual([]);

        // Applying the FixSuggestion repairs the AST so both lint() and check() become clean
        const patched = applyPatches(mod, [
            {
                nodeId: swapped[0]!.suggestion!.nodeId!,
                op: "replace",
                field: swapped[0]!.suggestion!.field,
                value: swapped[0]!.suggestion!.value,
            },
        ]);
        expect(patched.ok).toBe(true);
        const afterLint = lint(patched.ast as EdictModule);
        expect(afterLint.filter(w => w.warning === "regex_replace_swapped_args")).toEqual([]);
        expect(afterLint.filter(w => w.warning === "dynamic_regex_pattern")).toEqual([]);
    });

    it("emits dynamic_regex_pattern with accurate patternArgIndex across all 7 regex builtins", () => {
        const mod = makeModule([
            makeFn("fTest", [param("pat"), param("s")], T_BOOL, [
                call("regexTest", [ident("pat"), ident("s")], "c-test"),
            ]),
            makeFn("fMatch", [param("pat"), param("s")], T_STR, [
                call("regexMatch", [ident("pat"), ident("s")], "c-match"),
            ]),
            makeFn("fCaptures", [param("pat"), param("s")], T_STR_ARR, [
                call("regexCaptures", [ident("pat"), ident("s")], "c-cap"),
            ]),
            makeFn("fCapturesAt", [param("pat"), param("s")], T_STR_ARR, [
                call("regexCapturesAt", [ident("pat"), ident("s"), lit(0)], "c-cap-at"),
            ]),
            makeFn("fMatchAll", [param("pat"), param("s")], T_STR_ARR, [
                call("regexMatchAll", [ident("pat"), ident("s")], "c-all"),
            ]),
            makeFn("fFindAllCaptures", [param("pat"), param("s")], T_STR_ARR_ARR, [
                call("regexFindAllCaptures", [ident("pat"), ident("s")], "c-find-all"),
            ]),
            makeFn("fReplace", [param("s"), param("pat")], T_STR, [
                call("regexReplace", [ident("s"), ident("pat"), lit("X")], "c-replace"),
            ]),
            makeFn("fReplacePlainLit", [param("pat")], T_STR, [
                call("regexReplace", [lit("plain literal text"), ident("pat"), lit("X")], "c-replace-plain"),
            ]),
        ]);

        const warnings = lint(mod);
        expect(warnings.filter(w => w.warning === "regex_replace_swapped_args")).toEqual([]);

        const dyn = warnings.filter(w => w.warning === "dynamic_regex_pattern");
        expect(dyn).toEqual([
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-test", functionName: "fTest", builtinName: "regexTest", patternArgIndex: 0 },
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-match", functionName: "fMatch", builtinName: "regexMatch", patternArgIndex: 0 },
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-cap", functionName: "fCaptures", builtinName: "regexCaptures", patternArgIndex: 0 },
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-cap-at", functionName: "fCapturesAt", builtinName: "regexCapturesAt", patternArgIndex: 0 },
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-all", functionName: "fMatchAll", builtinName: "regexMatchAll", patternArgIndex: 0 },
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-find-all", functionName: "fFindAllCaptures", builtinName: "regexFindAllCaptures", patternArgIndex: 0 },
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-replace", functionName: "fReplace", builtinName: "regexReplace", patternArgIndex: 1 },
            { warning: "dynamic_regex_pattern", severity: "warning", nodeId: "c-replace-plain", functionName: "fReplacePlainLit", builtinName: "regexReplace", patternArgIndex: 1 },
        ]);
    });

    it("emits zero regex warnings when all 7 regex builtins use string literal patterns", () => {
        const mod = makeModule([
            makeFn("fTest", [param("s")], T_BOOL, [
                call("regexTest", [lit("\\d+"), ident("s")]),
            ]),
            makeFn("fMatch", [param("s")], T_STR, [
                call("regexMatch", [lit("[a-z]+"), ident("s")]),
            ]),
            makeFn("fCaptures", [param("s")], T_STR_ARR, [
                call("regexCaptures", [lit("(\\w+):(\\d+)"), ident("s")]),
            ]),
            makeFn("fCapturesAt", [param("s")], T_STR_ARR, [
                call("regexCapturesAt", [lit("(\\w+)"), ident("s"), lit(0)]),
            ]),
            makeFn("fMatchAll", [param("s")], T_STR_ARR, [
                call("regexMatchAll", [lit("[0-9]+"), ident("s")]),
            ]),
            makeFn("fFindAllCaptures", [param("s")], T_STR_ARR_ARR, [
                call("regexFindAllCaptures", [lit("(\\w+)=(\\d+)"), ident("s")]),
            ]),
            makeFn("fReplace", [param("s")], T_STR, [
                call("regexReplace", [ident("s"), lit("(?i)bot[0-9]+:[A-Za-z0-9_-]+"), lit("[redacted]")]),
            ]),
        ]);

        const warnings = lint(mod);
        expect(warnings.filter(w => w.warning === "regex_replace_swapped_args")).toEqual([]);
        expect(warnings.filter(w => w.warning === "dynamic_regex_pattern")).toEqual([]);
    });

    it("respects local shadowing in lint() and direct helpers", () => {
        const mod = makeModule([
            makeFn("f", [param("regexTest"), param("pat"), param("s")], T_BOOL, [
                call("regexTest", [ident("pat"), ident("s")]),
            ]),
        ]);
        expect(findSwappedRegexReplaceCalls(mod)).toEqual([]);
        expect(findDynamicRegexPatternCalls(mod)).toEqual([]);
        const warnings = lint(mod);
        expect(warnings.filter(w => w.warning === "dynamic_regex_pattern")).toEqual([]);
    });

    it("emits zero regex warnings on examples/regex.edict.json", () => {
        const examplePath = pathResolve(process.cwd(), "examples/regex.edict.json");
        const exampleAst = JSON.parse(readFileSync(examplePath, "utf8")) as EdictModule;
        const warnings = lint(exampleAst);
        expect(warnings.filter(w => w.warning === "regex_replace_swapped_args")).toEqual([]);
        expect(warnings.filter(w => w.warning === "dynamic_regex_pattern")).toEqual([]);
    });

    it("warning factory functions produce expected shapes", () => {
        const w1 = regexReplaceSwappedArgs("c-1", "fnA", "\\d+");
        expect(w1).toEqual({
            warning: "regex_replace_swapped_args",
            severity: "warning",
            nodeId: "c-1",
            functionName: "fnA",
            suspectedPattern: "\\d+",
            expectedSignature: "regexReplace(input, pattern, replacement)",
        });

        const w2 = dynamicRegexPattern("c-2", "fnB", "regexReplace", 1);
        expect(w2).toEqual({
            warning: "dynamic_regex_pattern",
            severity: "warning",
            nodeId: "c-2",
            functionName: "fnB",
            builtinName: "regexReplace",
            patternArgIndex: 1,
        });
    });
});

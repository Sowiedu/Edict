// =============================================================================
// Resolver Suggestion Tests (p20-6: prefix / case / snake-camel normalization)
// =============================================================================

import { describe, it, expect } from "vitest";
import { findCandidates, levenshteinDistance } from "../../src/resolver/levenshtein.js";
import { check } from "../../src/check.js";
import { ALL_BUILTINS } from "../../src/builtins/builtin-meta.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const ALL_BUILTIN_NAMES = ALL_BUILTINS.map((b) => b.name);

function makeCallModule(calleeName: string, argValue: string | number = "hello"): EdictModule {
    return {
        kind: "module",
        id: "mod-p20-6",
        name: "p20_6_test",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn-main",
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: "call-bad",
                        fn: { kind: "ident", id: "id-bad", name: calleeName },
                        args: [{ kind: "literal", id: "lit-arg", value: argValue }],
                    },
                ],
            },
        ],
    };
}

describe("p20-6: normalized prefix/case/snake-camel suggestions in findCandidates", () => {
    it("suggests toLowerCase for string_toLowerCase and string_to_lower", () => {
        expect(findCandidates("string_toLowerCase", ALL_BUILTIN_NAMES)[0]).toBe("toLowerCase");
        expect(findCandidates("string_to_lower", ALL_BUILTIN_NAMES)[0]).toBe("toLowerCase");
        expect(findCandidates("to_lower_case", ALL_BUILTIN_NAMES)[0]).toBe("toLowerCase");
        expect(findCandidates("stringToLowerCase", ALL_BUILTIN_NAMES)[0]).toBe("toLowerCase");
    });

    it("suggests toUpperCase for string_toUpperCase and string_to_upper", () => {
        expect(findCandidates("string_toUpperCase", ALL_BUILTIN_NAMES)[0]).toBe("toUpperCase");
        expect(findCandidates("string_to_upper", ALL_BUILTIN_NAMES)[0]).toBe("toUpperCase");
        expect(findCandidates("to_upper_case", ALL_BUILTIN_NAMES)[0]).toBe("toUpperCase");
    });

    it("suggests domain-matched length builtins for str_len, string_len, and arr_len", () => {
        const strLenCands = findCandidates("str_len", ALL_BUILTIN_NAMES);
        expect(strLenCands[0]).toBe("string_length");
        expect(strLenCands).not.toContain("array_length");
        expect(strLenCands).not.toContain("json_len");

        const stringLenCands = findCandidates("string_len", ALL_BUILTIN_NAMES);
        expect(stringLenCands[0]).toBe("string_length");
        expect(stringLenCands).not.toContain("array_length");

        const arrLenCands = findCandidates("arr_len", ALL_BUILTIN_NAMES);
        expect(arrLenCands[0]).toBe("array_length");
        expect(arrLenCands).not.toContain("string_length");
        expect(arrLenCands).not.toContain("json_len");
    });

    it("handles snake_case / camelCase mismatches and domain prefixes across stdlib", () => {
        expect(findCandidates("int_to_string", ALL_BUILTIN_NAMES)[0]).toBe("intToString");
        expect(findCandidates("float_to_int", ALL_BUILTIN_NAMES)[0]).toBe("floatToInt");
        expect(findCandidates("regex_test", ALL_BUILTIN_NAMES)[0]).toBe("regexTest");
        expect(findCandidates("math_abs", ALL_BUILTIN_NAMES)[0]).toBe("abs");
        expect(findCandidates("math_sqrt", ALL_BUILTIN_NAMES)[0]).toBe("sqrt");
        expect(findCandidates("option_is_some", ALL_BUILTIN_NAMES)[0]).toBe("isSome");
        expect(findCandidates("result_is_ok", ALL_BUILTIN_NAMES)[0]).toBe("isOk");
        expect(findCandidates("str_concat", ALL_BUILTIN_NAMES)[0]).toBe("string_concat");
        expect(findCandidates("arr_push", ALL_BUILTIN_NAMES)[0]).toBe("array_push");
        expect(findCandidates("string_starts_with", ALL_BUILTIN_NAMES)[0]).toBe("string_startsWith");
    });

    it("ranks exact Levenshtein typos ahead of normalized matches and deduplicates", () => {
        const cands = findCandidates("cont", ["count", "count", "contrast", "string_count", "apple"]);
        expect(cands[0]).toBe("count");
        expect(new Set(cands).size).toBe(cands.length);
        expect(cands).not.toContain("apple");
        expect(levenshteinDistance("cont", "count")).toBe(1);
    });

    it("returns empty array for unrelated gibberish (no noisy garbage hints)", () => {
        expect(findCandidates("zzzzqqqqxxxx", ALL_BUILTIN_NAMES)).toEqual([]);
        expect(findCandidates("qwertyuiopasdf", ALL_BUILTIN_NAMES)).toEqual([]);
        expect(findCandidates("string_zzzzqqqq", ALL_BUILTIN_NAMES)).toEqual([]);
        expect(findCandidates("inner", ALL_BUILTIN_NAMES)).toEqual([]);
        expect(findCandidates("", ALL_BUILTIN_NAMES)).toEqual([]);
    });

    it("surfaces actionable undefined_reference candidates end-to-end through check()", async () => {
        for (const [wrongName, expectedSuggestion] of [
            ["string_toLowerCase", "toLowerCase"],
            ["string_to_lower", "toLowerCase"],
            ["string_to_upper", "toUpperCase"],
            ["str_len", "string_length"],
            ["arr_len", "array_length"],
        ] as const) {
            const result = await check(makeCallModule(wrongName));
            expect(result.ok).toBe(false);
            const undefErr = result.errors.find(
                (e) => e.error === "undefined_reference" && e.name === wrongName,
            );
            expect(undefErr, `Expected undefined_reference for ${wrongName}`).toBeDefined();
            expect((undefErr as { candidates: string[] }).candidates).toContain(expectedSuggestion);
            expect((undefErr as { candidates: string[] }).candidates[0]).toBe(expectedSuggestion);
        }

        const gibberishResult = await check(makeCallModule("zzzzqqqqxxxx"));
        expect(gibberishResult.ok).toBe(false);
        const gibErr = gibberishResult.errors.find(
            (e) => e.error === "undefined_reference" && e.name === "zzzzqqqqxxxx",
        );
        expect(gibErr).toBeDefined();
        expect((gibErr as { candidates: string[] }).candidates).toEqual([]);
    });
});

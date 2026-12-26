// =============================================================================
// Shared WASM Runtime Constants (Zero Stage 0 Dependencies)
// =============================================================================
// Standalone constants shared across the type checker, host runtime helpers,
// TS bridge generator, and WASM targets without importing Stage 0 codegen
// files (`wasm-runtime-builtins.ts`, `wasm-regex-builtins.ts`).

/** Magic header tag marking a growable heap array at `[ptr - 8]` (`"EDAR"`). */
export const ARRAY_MAGIC = 0x45444152; // "EDAR"

/** Magic header tag marking a growable heap string at `[ptr - 8]` (`"EDST"`). */
export const STRING_MAGIC = 0x45445354; // "EDST"

/**
 * Mapping from each public regex builtin name to its precompiled-NFA internal
 * helper (`__regex_*_nfa`) and the argument index holding the regex pattern
 * string literal. Used by Stage 0 and Stage 2 codegen to bake constant regex
 * literals into read-only WASM data segments and eliminate `__regex_compile`.
 */
export const REGEX_STATIC_NFA_MAP: Readonly<Record<string, { nfaFn: string; patternArgIndex: number }>> = Object.freeze({
    regexTest: { nfaFn: "__regex_test_nfa", patternArgIndex: 0 },
    regexMatch: { nfaFn: "__regex_match_nfa", patternArgIndex: 0 },
    regexCaptures: { nfaFn: "__regex_captures_nfa", patternArgIndex: 0 },
    regexCapturesAt: { nfaFn: "__regex_captures_at_nfa", patternArgIndex: 0 },
    regexMatchAll: { nfaFn: "__regex_match_all_nfa", patternArgIndex: 0 },
    regexFindAllCaptures: { nfaFn: "__regex_find_all_captures_nfa", patternArgIndex: 0 },
    regexReplace: { nfaFn: "__regex_replace_nfa", patternArgIndex: 1 },
});

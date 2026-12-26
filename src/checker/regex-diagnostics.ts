// =============================================================================
// Regex Diagnostics & Static-NFA Fallback Detection
// =============================================================================
// Shared pure-AST detectors for:
//   1. Accidental `regexReplace(pattern, input, replacement)` argument swaps
//      (canonical signature is `regexReplace(input, pattern, replacement)`).
//   2. Dynamic (non-literal) regex pattern arguments across all regex builtins,
//      which prevent compile-time static NFA baking and force `__regex_compile`.
//
// Builtin names and `patternArgIndex` are derived directly from
// `REGEX_STATIC_NFA_MAP` in `wasm-regex-builtins.ts` (single source of truth).

import type { EdictModule, Expression, Pattern } from "../ast/nodes.js";
import { REGEX_STATIC_NFA_MAP } from "../codegen/wasm-regex-builtins.js";
import {
    analysisDiagnostic,
    type AnalysisDiagnostic,
} from "../errors/structured-errors.js";

// =============================================================================
// Result Types
// =============================================================================

/** A `regexReplace` call whose first two arguments appear to be swapped. */
export interface SwappedRegexReplaceCall {
    nodeId: string;
    functionName: string;
    suspectedPattern: string;
    /** Suggested replacement `args` array with arg 0 and arg 1 swapped. */
    swappedArgs: [Expression, Expression, Expression];
}

/** A regex builtin call whose pattern argument is not a string literal. */
export interface DynamicRegexPatternCall {
    nodeId: string;
    functionName: string;
    builtinName: string;
    patternArgIndex: number;
}

// =============================================================================
// Structured Diagnostic Detail
// =============================================================================

const SWAPPED_REGEX_REPLACE_DETAIL =
    "expected_order=regexReplace(input,pattern,replacement);arg0_literal_looks_like_regex;arg1_dynamic_forces___regex_compile";

// =============================================================================
// High-Signal Regex Pattern Heuristic
// =============================================================================

/** Inline flags `(?i)` / `(?-m)` / `(?i:...)`, non-capturing `(?:`, lookarounds `(?=`, `(?!`, `(?<=`, `(?<!`. */
const INLINE_FLAG_OR_SPECIAL_GROUP_RE = /\(\?(?:[ims-]+(?::|\))|[:=!]|<[=!])/;

/** Regex shorthand & word-boundary escapes: `\d`, `\D`, `\w`, `\W`, `\s`, `\S`, `\b`, `\B`. */
const SHORTHAND_ESCAPE_RE = /\\[dDwWsSbB]/;

/** Escaped regex metacharacters: `\.`, `\(`, `\)`, `\[`, `\]`, `\{`, `\}`, `\+`, `\*`, `\?`, `\^`, `\$`, `\|`. */
const ESCAPED_METACHAR_RE = /\\[.()[\]{}+*?^$|]/;

/** Quantified control escapes such as `\r?\n`, `\t+`, `\n*`. */
const QUANTIFIED_CONTROL_ESCAPE_RE = /\\[rntfv][?*+]/;

/** Wildcard dot quantifiers `.*` or `.+`. */
const DOT_QUANTIFIER_RE = /\.\*|\.\+/;

/** Range braced quantifiers `{m,n}` or `{m,}`. */
const RANGE_QUANTIFIER_RE = /\{\d+,\d*\}/;

/** Exact-count braced quantifier `{m}` immediately following a regex atom (avoids `"Hello {0}"`). */
const ATOM_EXACT_QUANTIFIER_RE = /(?:[.)\]]|\\[a-zA-Z])\{\d+\}/;

/** Parenthesized alternation such as `(foo|bar)` or `(https?|ftp)`. */
const ALTERNATION_GROUP_RE = /\([^()]*\|[^()]*\)/;

/** Quantified parenthesized group such as `(ab)+`, `(foo)*`, `(bar)?`. */
const QUANTIFIED_GROUP_RE = /\([^()]+\)[+*?]/;

/** Start-of-input anchor `^` followed by a non-whitespace character (e.g. `^#`, `^prefix`, `^\s+`). */
const START_ANCHOR_RE = /^\^[^\s]/;

/** Full start-to-end anchored pattern `^...$`. */
const FULL_ANCHOR_RE = /^\^.*\$$/;

/** End-of-input anchor `$` combined with a preceding quantifier (e.g. `foo+$`, `a?$`). */
const QUANTIFIED_END_ANCHOR_RE = /^[^\s]*[+*?]\$$/;

/** Multi-digit hyphenated date/code token (e.g. `2020-05-09`) inside brackets. */
const MULTI_DIGIT_HYPHEN_RE = /\d{2,}-\d{2,}/;

/** Quantifier immediately following a closing `]` of a character class. */
const POST_CLASS_QUANTIFIER_RE = /^(?:[+*?]|\{\d+(?:,\d*)?\})/;

/**
 * Inspect unescaped `[...]` segments to distinguish real regex character classes
 * (e.g. `[0-9]`, `[a-z]`, `[^x]`, `[\s_-]`, `[aeiou]+`) from plain bracketed text
 * (e.g. `[redacted]`, `[INFO]`, `[2026-01-01]`).
 */
function hasRegexCharClass(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
        if (s[i] === "\\") {
            i++; // skip escaped character
            continue;
        }
        if (s[i] !== "[") continue;

        // Find matching unescaped `]` (a leading `]` or `^]` is literal inside a char class)
        let close = -1;
        let j = i + 1;
        if (j < s.length && s[j] === "^") j++;
        if (j < s.length && s[j] === "]") j++;
        for (; j < s.length; j++) {
            if (s[j] === "\\") {
                j++;
                continue;
            }
            if (s[j] === "]") {
                close = j;
                break;
            }
        }
        if (close === -1) continue;

        const inner = s.slice(i + 1, close);
        if (inner.length === 0) {
            i = close;
            continue;
        }

        // 1. Negated character class: `[^x]`, `[^\s]`, `[^0-9]`
        if (inner.startsWith("^") && inner.length >= 2) {
            return true;
        }

        // 2. Character class containing regex shorthand or control escapes: `[\d]`, `[\s_-]`, `[ \t]`
        if (/\\[dDwWsSbBnrftv]/.test(inner)) {
            return true;
        }

        // 3. Character class immediately followed by a quantifier: `[aeiou]+`, `[ \t]*`, `[0-9]{2,4}`
        if (POST_CLASS_QUANTIFIER_RE.test(s.slice(close + 1))) {
            return true;
        }

        // 4. Valid ascending ASCII character range (`a-z`, `A-Z`, `0-9`) without multi-digit date noise
        if (!MULTI_DIGIT_HYPHEN_RE.test(inner)) {
            for (let k = 1; k < inner.length - 1; k++) {
                if (inner[k] !== "-") continue;
                const lo = inner.charCodeAt(k - 1);
                const hi = inner.charCodeAt(k + 1);
                const isLowerRange = lo >= 97 && hi <= 122 && lo < hi;
                const isUpperRange = lo >= 65 && hi <= 90 && lo < hi;
                const isDigitRange = lo >= 48 && hi <= 57 && lo < hi;
                if (isLowerRange || isUpperRange || isDigitRange) {
                    return true;
                }
            }
        }

        i = close;
    }
    return false;
}

/**
 * Determine with high precision whether a string literal looks like a regular
 * expression pattern rather than plain input text or a URL.
 *
 * Designed for zero false positives on normal strings (`"hello world"`,
 * `"foo-bar"`, `"https://example.com/a?b=1"`, `"1.2.3"`, `""`, `"status: ok"`,
 * `"[redacted]"`) while catching standard regex syntax.
 *
 * @param value - String literal value to inspect
 * @returns `true` if `value` contains high-signal regex syntax
 */
export function looksLikeRegexPattern(value: string): boolean {
    if (value.length === 0) return false;
    if (INLINE_FLAG_OR_SPECIAL_GROUP_RE.test(value)) return true;
    if (SHORTHAND_ESCAPE_RE.test(value)) return true;
    if (ESCAPED_METACHAR_RE.test(value)) return true;
    if (QUANTIFIED_CONTROL_ESCAPE_RE.test(value)) return true;
    if (hasRegexCharClass(value)) return true;
    if (DOT_QUANTIFIER_RE.test(value)) return true;
    if (RANGE_QUANTIFIER_RE.test(value)) return true;
    if (ATOM_EXACT_QUANTIFIER_RE.test(value)) return true;
    if (ALTERNATION_GROUP_RE.test(value)) return true;
    if (QUANTIFIED_GROUP_RE.test(value)) return true;
    if (START_ANCHOR_RE.test(value)) return true;
    if (value.length >= 3 && FULL_ANCHOR_RE.test(value)) return true;
    if (QUANTIFIED_END_ANCHOR_RE.test(value)) return true;
    return false;
}

// =============================================================================
// Scope-Aware Module Walker for Regex Builtin Calls
// =============================================================================

interface RegexCallSite {
    nodeId: string;
    functionName: string;
    builtinName: string;
    patternArgIndex: number;
    args: Expression[];
}

function isStringLiteral(expr: Expression | undefined): expr is Expression & { kind: "literal"; value: string } {
    return expr !== undefined && expr.kind === "literal" && typeof expr.value === "string";
}

function collectPatternBindings(pattern: Pattern, out: Set<string>): void {
    switch (pattern.kind) {
        case "binding":
            out.add(pattern.name);
            break;
        case "constructor":
            for (const field of pattern.fields) {
                collectPatternBindings(field, out);
            }
            break;
        case "wildcard":
        case "literal_pattern":
            break;
    }
}

function collectRegexCallsInModule(module: EdictModule): RegexCallSite[] {
    const calls: RegexCallSite[] = [];

    // Module-level definitions (fn / const) shadow builtins of the same name.
    const moduleShadowed = new Set<string>();
    for (const def of module.definitions) {
        if (def.kind === "fn" || def.kind === "const") {
            moduleShadowed.add(def.name);
        }
    }

    function walkList(exprs: Expression[], fnName: string, shadowed: ReadonlySet<string>): void {
        let curShadowed = shadowed;
        for (const expr of exprs) {
            walkExpr(expr, fnName, curShadowed);
            if (expr.kind === "let") {
                const next = new Set(curShadowed);
                next.add(expr.name);
                curShadowed = next;
            }
        }
    }

    function walkExpr(expr: Expression, fnName: string, shadowed: ReadonlySet<string>): void {
        switch (expr.kind) {
            case "literal":
            case "ident":
                break;

            case "call": {
                if (
                    expr.fn.kind === "ident" &&
                    !shadowed.has(expr.fn.name) &&
                    Object.prototype.hasOwnProperty.call(REGEX_STATIC_NFA_MAP, expr.fn.name)
                ) {
                    const spec = REGEX_STATIC_NFA_MAP[expr.fn.name]!;
                    calls.push({
                        nodeId: expr.id,
                        functionName: fnName,
                        builtinName: expr.fn.name,
                        patternArgIndex: spec.patternArgIndex,
                        args: expr.args,
                    });
                }
                walkExpr(expr.fn, fnName, shadowed);
                for (const arg of expr.args) {
                    walkExpr(arg, fnName, shadowed);
                }
                break;
            }

            case "binop":
                walkExpr(expr.left, fnName, shadowed);
                walkExpr(expr.right, fnName, shadowed);
                break;

            case "unop":
                walkExpr(expr.operand, fnName, shadowed);
                break;

            case "if":
                walkExpr(expr.condition, fnName, shadowed);
                walkList(expr.then, fnName, shadowed);
                if (expr.else) {
                    walkList(expr.else, fnName, shadowed);
                }
                break;

            case "let":
                walkExpr(expr.value, fnName, shadowed);
                break;

            case "match":
                walkExpr(expr.target, fnName, shadowed);
                for (const arm of expr.arms) {
                    const armShadowed = new Set(shadowed);
                    collectPatternBindings(arm.pattern, armShadowed);
                    walkList(arm.body, fnName, armShadowed);
                }
                break;

            case "block":
                walkList(expr.body, fnName, shadowed);
                break;

            case "lambda": {
                const lamShadowed = new Set(shadowed);
                for (const p of expr.params) {
                    lamShadowed.add(p.name);
                }
                walkList(expr.body, fnName, lamShadowed);
                break;
            }

            case "array":
            case "tuple_expr":
                for (const el of expr.elements) {
                    walkExpr(el, fnName, shadowed);
                }
                break;

            case "record_expr":
            case "enum_constructor":
                for (const f of expr.fields) {
                    walkExpr(f.value, fnName, shadowed);
                }
                break;

            case "access":
                walkExpr(expr.target, fnName, shadowed);
                break;

            case "string_interp":
                for (const part of expr.parts) {
                    walkExpr(part, fnName, shadowed);
                }
                break;

            case "forall":
            case "exists": {
                walkExpr(expr.range.from, fnName, shadowed);
                walkExpr(expr.range.to, fnName, shadowed);
                const quantShadowed = new Set(shadowed);
                quantShadowed.add(expr.variable);
                walkExpr(expr.body, fnName, quantShadowed);
                break;
            }

            case "tool_call":
                for (const f of expr.args) {
                    walkExpr(f.value, fnName, shadowed);
                }
                if (expr.fallback) {
                    walkExpr(expr.fallback, fnName, shadowed);
                }
                break;

            default:
                void (expr as never);
        }
    }

    for (const def of module.definitions) {
        if (def.kind !== "fn") continue;
        const fnShadowed = new Set(moduleShadowed);
        for (const param of def.params) {
            fnShadowed.add(param.name);
        }
        walkList(def.body, def.name, fnShadowed);
    }

    return calls;
}

// =============================================================================
// Public Detectors
// =============================================================================

/**
 * Find `regexReplace(arg0, arg1, arg2)` calls where `arg0` is a string literal
 * matching regex syntax and `arg1` is a non-literal expression, indicating an
 * accidental swap of `(pattern, input, replacement)` vs `(input, pattern, replacement)`.
 *
 * @param module - Validated Edict module AST
 * @returns List of suspected swapped `regexReplace` call sites
 */
export function findSwappedRegexReplaceCalls(module: EdictModule): SwappedRegexReplaceCall[] {
    const hits: SwappedRegexReplaceCall[] = [];
    for (const site of collectRegexCallsInModule(module)) {
        if (site.builtinName !== "regexReplace" || site.args.length !== 3) continue;
        const arg0 = site.args[0]!;
        const arg1 = site.args[1]!;
        const arg2 = site.args[2]!;
        if (
            isStringLiteral(arg0) &&
            !isStringLiteral(arg1) &&
            looksLikeRegexPattern(arg0.value)
        ) {
            hits.push({
                nodeId: site.nodeId,
                functionName: site.functionName,
                suspectedPattern: arg0.value,
                swappedArgs: [arg1, arg0, arg2],
            });
        }
    }
    return hits;
}

/**
 * Find regex builtin calls where the pattern argument (indexed via
 * `REGEX_STATIC_NFA_MAP[name].patternArgIndex`) is not a string literal,
 * preventing compile-time static NFA baking and requiring runtime `__regex_compile`.
 *
 * @param module - Validated Edict module AST
 * @returns List of dynamic-pattern regex call sites
 */
export function findDynamicRegexPatternCalls(module: EdictModule): DynamicRegexPatternCall[] {
    const hits: DynamicRegexPatternCall[] = [];
    for (const site of collectRegexCallsInModule(module)) {
        if (site.patternArgIndex >= site.args.length) continue;
        const patArg = site.args[site.patternArgIndex];
        if (!isStringLiteral(patArg)) {
            hits.push({
                nodeId: site.nodeId,
                functionName: site.functionName,
                builtinName: site.builtinName,
                patternArgIndex: site.patternArgIndex,
            });
        }
    }
    return hits;
}

/**
 * Emit non-blocking `checker` diagnostics for suspected swapped `regexReplace`
 * arguments. Does not emit `dynamic_regex_pattern` (which is surfaced via `lint()`).
 *
 * @param module - Validated Edict module AST
 * @returns INFO-level analysis diagnostics for `check()` / `checkBrowser()`
 */
export function collectRegexDiagnostics(module: EdictModule): AnalysisDiagnostic[] {
    return findSwappedRegexReplaceCalls(module).map(hit =>
        analysisDiagnostic(
            "regex_replace_swapped_args",
            hit.functionName,
            hit.nodeId,
            "checker",
            SWAPPED_REGEX_REPLACE_DETAIL,
        ),
    );
}

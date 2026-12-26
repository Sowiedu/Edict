// =============================================================================
// Static Termination Verification (Rattle-Beater #3)
// =============================================================================
// 100% SOUND, fast, synchronous termination analysis for Edict modules.
//
// A function `f` is PROVEN TOTAL iff:
//   (a) `f.effects` contains "pure" (and no impure effects), AND every callee
//       of `f` is either a pure builtin or a proven-total user function; AND
//   (b) Either `f` is NOT part of any cycle in the call graph (acyclic →
//       trivially terminates), OR `f` is directly self-recursive and there
//       exists an Int parameter `p_k` such that at every recursive call site,
//       under `f`'s preconditions and enclosing branch guards, the Tier 1 sound
//       SMT solver proves BOTH `p_k >= 0` AND `0 <= arg_k < p_k`.
//
// Every function proven total is recorded in `totalFunctions` (even without
// explicit `total: true`). Any function declaring `total: true` that cannot be
// proven total emits a structured `termination_not_proven` error.

import type {
    EdictModule,
    EnumDef,
    Expression,
    FunctionDef,
    Pattern,
    RecordDef,
    TypeExpr,
} from "../ast/nodes.js";
import type { StructuredError } from "../errors/structured-errors.js";
import { terminationNotProven } from "../errors/structured-errors.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtin-meta.js";
import { createSoundBuiltinSolver } from "./solver/sound-solver.js";
import {
    applyLetBinding,
    createParamVariables,
    findUniqueEnumForVariant,
    isBoolSort,
    resolveParamType,
    translateExpr,
    type LetBindingInput,
    type TranslationContext,
} from "./translate.js";
import type { SolverContext } from "./solver-context.js";

// =============================================================================
// Public Types
// =============================================================================

/**
 * Result of static termination verification across a module.
 */
export interface TerminationResult {
    /** Structured errors for functions declaring `total: true` whose termination could not be proven. */
    errors: StructuredError[];
    /** Names of all functions in the module statically proven to terminate. */
    totalFunctions: string[];
}

// =============================================================================
// Internal Types
// =============================================================================

interface FunctionCallAnalysis {
    /** Direct calls to user-defined functions in this module. */
    userCallees: Set<string>;
    /** True if the function calls an imported, indirect, tool, non-pure builtin, or unknown callee. */
    hasUnprovenCallee: boolean;
    /** True if a self-recursive call happens inside an opaque/higher-order callback. */
    hasOpaqueSelfRecursion: boolean;
}

interface PathCondition {
    expr: Expression;
    /** Prefix length of `letBindings` in scope when this guard was evaluated. */
    letCount: number;
}

interface RecursiveCallSite {
    args: Expression[];
    pathConditions: PathCondition[];
    letBindings: LetBindingInput[];
}

// =============================================================================
// Helpers
// =============================================================================

function isPureFunction(fn: FunctionDef): boolean {
    return fn.effects.length > 0 && fn.effects.includes("pure") && fn.effects.every(e => e === "pure");
}

function isPureBuiltin(name: string): boolean {
    const builtin = BUILTIN_FUNCTIONS.get(name);
    if (!builtin) return false;
    return (
        builtin.type.effects.length > 0 &&
        builtin.type.effects.includes("pure") &&
        builtin.type.effects.every(e => e === "pure")
    );
}

function collectPatternBindings(pattern: Pattern, out: Set<string>): void {
    switch (pattern.kind) {
        case "binding":
            out.add(pattern.name);
            break;
        case "constructor":
            for (const f of pattern.fields) collectPatternBindings(f, out);
            break;
        case "literal_pattern":
        case "wildcard":
            break;
    }
}

/**
 * Analyze all calls made by `fn.body` while tracking lexical bindings so
 * calls through local variables/parameters are conservatively marked unproven.
 */
function analyzeFunctionCalls(
    fn: FunctionDef,
    userFns: Map<string, FunctionDef>,
    importedNames: Set<string>,
): FunctionCallAnalysis {
    const userCallees = new Set<string>();
    let hasUnprovenCallee = false;
    let hasOpaqueSelfRecursion = false;

    const initialLocals = new Set<string>(fn.params.map(p => p.name));

    function walkList(exprs: Expression[], locals: Set<string>, inOpaqueCallback: boolean): void {
        const scoped = new Set(locals);
        for (const expr of exprs) {
            walk(expr, scoped, inOpaqueCallback);
            if (expr.kind === "let") {
                scoped.add(expr.name);
            }
        }
    }

    function walk(expr: Expression, locals: Set<string>, inOpaqueCallback: boolean): void {
        switch (expr.kind) {
            case "tool_call":
                hasUnprovenCallee = true;
                for (const arg of expr.args) walk(arg.value, locals, inOpaqueCallback);
                if (expr.fallback) walk(expr.fallback, locals, inOpaqueCallback);
                break;

            case "call": {
                for (const arg of expr.args) walk(arg, locals, inOpaqueCallback);

                if (expr.fn.kind !== "ident") {
                    hasUnprovenCallee = true;
                    walk(expr.fn, locals, inOpaqueCallback);
                    break;
                }

                const calleeName = expr.fn.name;
                if (locals.has(calleeName)) {
                    // Indirect call through local function-valued variable/param
                    hasUnprovenCallee = true;
                    break;
                }

                if (userFns.has(calleeName)) {
                    userCallees.add(calleeName);
                    if (inOpaqueCallback && calleeName === fn.name) {
                        hasOpaqueSelfRecursion = true;
                    }
                    break;
                }

                if (importedNames.has(calleeName)) {
                    hasUnprovenCallee = true;
                    break;
                }

                if (isPureBuiltin(calleeName)) {
                    const builtin = BUILTIN_FUNCTIONS.get(calleeName)!;
                    // Check any higher-order callback parameters passed to pure builtins
                    for (let i = 0; i < builtin.type.params.length; i++) {
                        const paramType = builtin.type.params[i];
                        const arg = expr.args[i];
                        if (paramType?.kind !== "fn_type" || !arg) continue;

                        if (arg.kind === "ident" && !locals.has(arg.name) && userFns.has(arg.name)) {
                            userCallees.add(arg.name);
                            if (arg.name === fn.name) hasOpaqueSelfRecursion = true;
                        } else if (arg.kind === "lambda") {
                            const lambdaLocals = new Set(locals);
                            for (const lp of arg.params) lambdaLocals.add(lp.name);
                            walkList(arg.body, lambdaLocals, true);
                        } else if (arg.kind === "ident" && !locals.has(arg.name) && isPureBuiltin(arg.name)) {
                            // Passing a pure first-order builtin as callback is fine
                        } else {
                            hasUnprovenCallee = true;
                        }
                    }
                    break;
                }

                // Unknown or impure builtin callee
                hasUnprovenCallee = true;
                break;
            }

            case "if":
                walk(expr.condition, locals, inOpaqueCallback);
                walkList(expr.then, locals, inOpaqueCallback);
                if (expr.else) walkList(expr.else, locals, inOpaqueCallback);
                break;

            case "let":
                walk(expr.value, locals, inOpaqueCallback);
                break;

            case "match":
                walk(expr.target, locals, inOpaqueCallback);
                for (const arm of expr.arms) {
                    const armLocals = new Set(locals);
                    collectPatternBindings(arm.pattern, armLocals);
                    walkList(arm.body, armLocals, inOpaqueCallback);
                }
                break;

            case "block":
                walkList(expr.body, locals, inOpaqueCallback);
                break;

            case "binop":
                walk(expr.left, locals, inOpaqueCallback);
                walk(expr.right, locals, inOpaqueCallback);
                break;

            case "unop":
                walk(expr.operand, locals, inOpaqueCallback);
                break;

            case "array":
            case "tuple_expr":
                for (const el of expr.elements) walk(el, locals, inOpaqueCallback);
                break;

            case "record_expr":
            case "enum_constructor":
                for (const f of expr.fields) walk(f.value, locals, inOpaqueCallback);
                break;

            case "access":
                walk(expr.target, locals, inOpaqueCallback);
                break;

            case "string_interp":
                for (const part of expr.parts) walk(part, locals, inOpaqueCallback);
                break;

            case "forall":
            case "exists":
                walk(expr.range.from, locals, inOpaqueCallback);
                walk(expr.range.to, locals, inOpaqueCallback);
                walk(expr.body, locals, inOpaqueCallback);
                break;

            case "lambda":
                // Constructing a closure without invoking it terminates immediately
                break;

            case "literal":
            case "ident":
                break;
        }
    }

    walkList(fn.body, initialLocals, false);
    return { userCallees, hasUnprovenCallee, hasOpaqueSelfRecursion };
}

/**
 * Compute strongly connected components using Tarjan's algorithm.
 * Returns SCCs in reverse topological order (callees before callers).
 */
function computeSCCs(nodes: string[], edges: Map<string, Set<string>>): string[][] {
    let index = 0;
    const indices = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const sccs: string[][] = [];

    function strongConnect(v: string): void {
        indices.set(v, index);
        lowlink.set(v, index);
        index++;
        stack.push(v);
        onStack.add(v);

        const neighbors = edges.get(v);
        if (neighbors) {
            for (const w of neighbors) {
                if (!edges.has(w)) continue;
                if (!indices.has(w)) {
                    strongConnect(w);
                    lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
                } else if (onStack.has(w)) {
                    lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
                }
            }
        }

        if (lowlink.get(v) === indices.get(v)) {
            const component: string[] = [];
            while (true) {
                const w = stack.pop()!;
                onStack.delete(w);
                component.push(w);
                if (w === v) break;
            }
            sccs.push(component);
        }
    }

    for (const node of nodes) {
        if (!indices.has(node)) {
            strongConnect(node);
        }
    }

    return sccs;
}

/**
 * Collect all direct self-recursive call sites inside `fn.body`, capturing
 * enclosing branch guards (`if` and `match`) and in-scope `let` bindings.
 */
function collectRecursiveCallSites(fn: FunctionDef, module: EdictModule): RecursiveCallSite[] {
    const sites: RecursiveCallSite[] = [];
    const initialLocals = new Set<string>(fn.params.map(p => p.name));

    function walkList(
        list: Expression[],
        conditions: PathCondition[],
        letBindings: LetBindingInput[],
        locals: Set<string>,
    ): void {
        const currentLets = [...letBindings];
        const currentLocals = new Set(locals);
        for (const expr of list) {
            walk(expr, conditions, currentLets, currentLocals);
            if (expr.kind === "let") {
                currentLets.push({ name: expr.name, type: expr.type, value: expr.value });
                currentLocals.add(expr.name);
            }
        }
    }

    function walk(
        expr: Expression,
        conditions: PathCondition[],
        letBindings: LetBindingInput[],
        locals: Set<string>,
    ): void {
        switch (expr.kind) {
            case "call":
                for (const arg of expr.args) walk(arg, conditions, letBindings, locals);
                if (expr.fn.kind === "ident") {
                    if (expr.fn.name === fn.name && !locals.has(fn.name)) {
                        sites.push({
                            args: expr.args,
                            pathConditions: [...conditions],
                            letBindings: [...letBindings],
                        });
                    }
                } else {
                    walk(expr.fn, conditions, letBindings, locals);
                }
                break;

            case "if": {
                walk(expr.condition, conditions, letBindings, locals);
                const letCount = letBindings.length;
                walkList(
                    expr.then,
                    [...conditions, { expr: expr.condition, letCount }],
                    letBindings,
                    locals,
                );
                if (expr.else) {
                    const negated: Expression = {
                        kind: "unop",
                        id: "synth-term-not",
                        op: "not",
                        operand: expr.condition,
                    };
                    walkList(
                        expr.else,
                        [...conditions, { expr: negated, letCount }],
                        letBindings,
                        locals,
                    );
                }
                break;
            }

            case "let":
                walk(expr.value, conditions, letBindings, locals);
                break;

            case "match": {
                walk(expr.target, conditions, letBindings, locals);
                const letCount = letBindings.length;
                const negatedPrev: PathCondition[] = [];

                for (const arm of expr.arms) {
                    let armMatchCond: Expression | null = null;
                    if (arm.pattern.kind === "literal_pattern") {
                        armMatchCond = {
                            kind: "binop",
                            id: "synth-term-match-eq",
                            op: "==",
                            left: expr.target,
                            right: { kind: "literal", id: "synth-term-match-lit", value: arm.pattern.value },
                        };
                    } else if (arm.pattern.kind === "constructor" && arm.pattern.fields.length === 0) {
                        const enumDef = findUniqueEnumForVariant(module, arm.pattern.name);
                        if (enumDef) {
                            armMatchCond = {
                                kind: "binop",
                                id: "synth-term-match-eq",
                                op: "==",
                                left: expr.target,
                                right: {
                                    kind: "enum_constructor",
                                    id: "synth-term-match-enum",
                                    enumName: enumDef.name,
                                    variant: arm.pattern.name,
                                    fields: [],
                                },
                            };
                        }
                    }

                    const armConds = [...conditions, ...negatedPrev];
                    if (armMatchCond) {
                        armConds.push({ expr: armMatchCond, letCount });
                    }
                    const armLocals = new Set(locals);
                    collectPatternBindings(arm.pattern, armLocals);
                    walkList(arm.body, armConds, letBindings, armLocals);

                    if (armMatchCond) {
                        negatedPrev.push({
                            expr: {
                                kind: "unop",
                                id: "synth-term-match-not",
                                op: "not",
                                operand: armMatchCond,
                            },
                            letCount,
                        });
                    }
                }
                break;
            }

            case "block":
                walkList(expr.body, conditions, letBindings, locals);
                break;

            case "binop":
                walk(expr.left, conditions, letBindings, locals);
                walk(expr.right, conditions, letBindings, locals);
                break;

            case "unop":
                walk(expr.operand, conditions, letBindings, locals);
                break;

            case "array":
            case "tuple_expr":
                for (const el of expr.elements) walk(el, conditions, letBindings, locals);
                break;

            case "record_expr":
            case "enum_constructor":
                for (const f of expr.fields) walk(f.value, conditions, letBindings, locals);
                break;

            case "access":
                walk(expr.target, conditions, letBindings, locals);
                break;

            case "string_interp":
                for (const part of expr.parts) walk(part, conditions, letBindings, locals);
                break;

            case "forall":
            case "exists":
                walk(expr.range.from, conditions, letBindings, locals);
                walk(expr.range.to, conditions, letBindings, locals);
                walk(expr.body, conditions, letBindings, locals);
                break;

            case "tool_call":
                for (const arg of expr.args) walk(arg.value, conditions, letBindings, locals);
                if (expr.fallback) walk(expr.fallback, conditions, letBindings, locals);
                break;

            case "lambda":
            case "literal":
            case "ident":
                break;
        }
    }

    walkList(fn.body, [], [], initialLocals);
    return sites;
}

/**
 * Soundly decompose an assumed boolean condition into independent conjuncts.
 *
 * Splits top-level `and` conjunctions, applies De Morgan's law to `not(A or B)`,
 * and eliminates double negations `not(not(A))`. Translating each conjunct
 * independently lets the termination prover keep translatable guards (such as
 * `not(rem <= 0)`) even when another conjunct in the same branch guard contains
 * an untranslatable expression; dropping untranslatable conjuncts strictly
 * weakens assumptions and is 100% sound.
 */
function decomposeAssumedCondition(expr: Expression): Expression[] {
    if (expr.kind === "binop" && expr.op === "and") {
        return [
            ...decomposeAssumedCondition(expr.left),
            ...decomposeAssumedCondition(expr.right),
        ];
    }
    if (expr.kind === "unop" && expr.op === "not") {
        const inner = expr.operand;
        if (inner.kind === "binop" && inner.op === "or") {
            const notLeft: Expression = {
                kind: "unop",
                id: "synth-term-demorgan-not-l",
                op: "not",
                operand: inner.left,
            };
            const notRight: Expression = {
                kind: "unop",
                id: "synth-term-demorgan-not-r",
                op: "not",
                operand: inner.right,
            };
            return [
                ...decomposeAssumedCondition(notLeft),
                ...decomposeAssumedCondition(notRight),
            ];
        }
        if (inner.kind === "unop" && inner.op === "not") {
            return decomposeAssumedCondition(inner.operand);
        }
    }
    return [expr];
}

/**
 * Prove a single SMT obligation `assumptions => obligation` synchronously using Tier 1 solver.
 * Returns true iff `assumptions ∧ ¬obligation` is proven UNSAT.
 */
function proveObligationSync(
    ctx: SolverContext,
    assumptions: any[],
    obligation: any,
): boolean {
    if (!isBoolSort(obligation)) return false;
    const solver = new ctx.Solver();
    for (const a of assumptions) {
        if (!isBoolSort(a)) continue;
        try {
            solver.add(a);
        } catch {
            // Skip malformed non-boolean assumptions (weakening assumptions is sound)
        }
    }
    try {
        solver.add(ctx.Not(obligation));
    } catch {
        return false;
    }
    return solver.checkSync!() === "unsat";
}

/**
 * Attempt to prove termination of a directly self-recursive pure function by finding
 * an Int parameter `p_k` such that at every recursive call site, under `fn`'s
 * preconditions and enclosing branch guards, Tier 1 sound solver proves:
 *   1. `p_k >= 0`
 *   2. `arg_k >= 0`
 *   3. `arg_k < p_k`
 */
function proveDirectSelfRecursionTermination(fn: FunctionDef, module: EdictModule): boolean {
    const sites = collectRecursiveCallSites(fn, module);
    if (sites.length === 0) return true;

    // Every recursive call must match parameter arity
    if (sites.some(s => s.args.length !== fn.params.length)) return false;

    // Candidate decreasing measures: all Int parameters
    const intParamIndices: number[] = [];
    for (let i = 0; i < fn.params.length; i++) {
        const resolved = resolveParamType(fn.params[i]!.type, module);
        if (resolved?.kind === "basic" && resolved.name === "Int") {
            intParamIndices.push(i);
        }
    }
    if (intParamIndices.length === 0) return false;

    const ctx = createSoundBuiltinSolver();
    const tctx: TranslationContext = {
        ctx,
        variables: new Map(),
        errors: [],
        module,
        visitedFunctions: new Set([fn.name]),
    };
    createParamVariables(tctx, fn.params);

    // Translate function preconditions (weakening by skipping untranslatable conjuncts is sound)
    const preAssumptions: any[] = [...(tctx.paramConstraints ?? [])];
    let syncedPreConstraints = tctx.paramConstraints?.length ?? 0;
    tctx.inContractPredicate = true;
    for (const c of fn.contracts) {
        if (c.kind === "pre" && c.condition) {
            for (const conjunct of decomposeAssumedCondition(c.condition)) {
                const z3Pre = translateExpr(tctx, conjunct, c.id, fn.name);
                tctx.errors = [];
                while (syncedPreConstraints < (tctx.paramConstraints?.length ?? 0)) {
                    preAssumptions.push(tctx.paramConstraints![syncedPreConstraints]!);
                    syncedPreConstraints++;
                }
                if (z3Pre !== null && isBoolSort(z3Pre)) preAssumptions.push(z3Pre);
            }
        }
    }

    const baseVars = new Map(tctx.variables);
    const baseEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : new Map<string, EnumDef>();
    const baseRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : new Map<string, RecordDef>();
    const baseArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : new Map<string, TypeExpr>();
    const baseParamConstraintCount = tctx.paramConstraints?.length ?? 0;

    // Pre-translate each recursive call site's assumptions and arguments once
    const preparedSites: {
        rawArgs: Expression[];
        assumptions: any[];
        translatedArgs: (any | null)[];
        jsonLenVars: Map<string, any>;
    }[] = [];

    for (const site of sites) {
        tctx.variables = new Map(baseVars);
        tctx.enumVarTypes = new Map(baseEnumTypes);
        tctx.recordVarTypes = new Map(baseRecordTypes);
        tctx.arrayElementTypes = new Map(baseArrayElemTypes);
        if (tctx.paramConstraints) tctx.paramConstraints.length = baseParamConstraintCount;

        const siteAssumptions: any[] = [...preAssumptions];
        const flushSiteConstraints = () => {
            if (tctx.paramConstraints && tctx.paramConstraints.length > baseParamConstraintCount) {
                for (let i = baseParamConstraintCount; i < tctx.paramConstraints.length; i++) {
                    siteAssumptions.push(tctx.paramConstraints[i]!);
                }
                tctx.paramConstraints.length = baseParamConstraintCount;
            }
        };
        let appliedLets = 0;

        for (const pc of site.pathConditions) {
            while (appliedLets < pc.letCount) {
                tctx.inContractPredicate = false;
                applyLetBinding(tctx, site.letBindings[appliedLets]!, "termination", fn.name, siteAssumptions);
                tctx.errors = [];
                flushSiteConstraints();
                appliedLets++;
            }
            tctx.inContractPredicate = true;
            for (const conjunct of decomposeAssumedCondition(pc.expr)) {
                const z3Cond = translateExpr(tctx, conjunct, "termination", fn.name);
                tctx.errors = [];
                flushSiteConstraints();
                if (z3Cond !== null && isBoolSort(z3Cond)) {
                    siteAssumptions.push(z3Cond);
                }
            }
        }

        while (appliedLets < site.letBindings.length) {
            tctx.inContractPredicate = false;
            applyLetBinding(tctx, site.letBindings[appliedLets]!, "termination", fn.name, siteAssumptions);
            tctx.errors = [];
            flushSiteConstraints();
            appliedLets++;
        }

        tctx.inContractPredicate = false;
        const translatedArgs: (any | null)[] = [];
        for (const arg of site.args) {
            const z3Arg = translateExpr(tctx, arg, "termination", fn.name);
            tctx.errors = [];
            flushSiteConstraints();
            translatedArgs.push(z3Arg);
        }

        const jsonLenVars = new Map<string, any>();
        for (const [k, v] of tctx.variables) {
            if (k.startsWith("__json_len_")) {
                jsonLenVars.set(k, v);
            }
        }

        preparedSites.push({ rawArgs: site.args, assumptions: siteAssumptions, translatedArgs, jsonLenVars });
    }

    const zero = ctx.Int.val(0);
    const negOne = ctx.Int.val(-1);
    const fnPreconds = fn.contracts.filter(c => c.kind === "pre" && c.condition);

    // Helper: check whether all preconditions of `fn` hold for a recursive call site's arguments
    const allPresHoldAtSite = (site: typeof preparedSites[number]): boolean => {
        if (fnPreconds.length === 0) return true;
        const callVars = new Map<string, any>();
        const callEnumTypes = new Map<string, EnumDef>();
        const callRecordTypes = new Map<string, RecordDef>();
        const callArrayElemTypes = new Map<string, TypeExpr>();
        const callStringParams = new Set<string>();
        const callArrayParams = new Set<string>();
        const callBytesParams = new Set<string>();
        const callUnsupportedParams = new Set<string>();

        for (let i = 0; i < fn.params.length; i++) {
            const p = fn.params[i]!;
            const resolved = resolveParamType(p.type, module);
            const rawArg = site.rawArgs[i];
            if (resolved?.kind === "basic" && resolved.name === "String") {
                callStringParams.add(p.name);
                if (rawArg?.kind === "ident" && baseVars.has(`__str_len_${rawArg.name}`)) {
                    callVars.set(`__str_len_${p.name}`, baseVars.get(`__str_len_${rawArg.name}`));
                }
            } else if (resolved?.kind === "basic" && resolved.name === "Bytes") {
                callBytesParams.add(p.name);
                if (rawArg?.kind === "ident" && baseVars.has(`__bytes_len_${rawArg.name}`)) {
                    callVars.set(`__bytes_len_${p.name}`, baseVars.get(`__bytes_len_${rawArg.name}`));
                }
            } else if (resolved?.kind === "array") {
                callArrayParams.add(p.name);
                callArrayElemTypes.set(p.name, resolved.element);
                if (rawArg?.kind === "ident" && baseVars.has(`__arr_len_${rawArg.name}`)) {
                    callVars.set(`__arr_len_${p.name}`, baseVars.get(`__arr_len_${rawArg.name}`));
                }
            } else if (site.translatedArgs[i] !== null && site.translatedArgs[i] !== undefined) {
                callVars.set(p.name, site.translatedArgs[i]);
            } else {
                callUnsupportedParams.add(p.name);
            }
        }

        const preTctx: TranslationContext = {
            ctx,
            variables: callVars,
            errors: [],
            module,
            visitedFunctions: new Set([fn.name]),
            paramConstraints: [],
            stringParams: callStringParams,
            arrayParams: callArrayParams,
            bytesParams: callBytesParams,
            unsupportedParams: callUnsupportedParams,
            enumVarTypes: callEnumTypes,
            recordVarTypes: callRecordTypes,
            arrayElementTypes: callArrayElemTypes,
            inContractPredicate: true,
        };

        for (const pre of fnPreconds) {
            const z3Pre = translateExpr(preTctx, pre.condition!, pre.id, fn.name);
            preTctx.errors = [];
            if (z3Pre === null || !isBoolSort(z3Pre)) return false;
            if (!proveObligationSync(ctx, site.assumptions, z3Pre)) return false;
        }
        return true;
    };

    // 1. Search for a single Int parameter p_k that decreases toward 0 (or -1 via shifted
    //    natural-number measure M = p_k + 1 >= 0 when preconditions hold at recursive sites)
    for (const k of intParamIndices) {
        const paramName = fn.params[k]!.name;
        const z3Pk = baseVars.get(paramName);
        if (!z3Pk) continue;

        let allSitesProven = true;
        for (const site of preparedSites) {
            const z3Arg = site.translatedArgs[k];
            if (z3Arg === null || z3Arg === undefined) {
                allSitesProven = false;
                break;
            }

            // Prove p_k >= 0 AND arg_k < p_k AND (arg_k >= 0 OR (arg_k >= -1 && pre holds at call))
            const pkNonNeg = proveObligationSync(ctx, site.assumptions, z3Pk.ge(zero));
            if (!pkNonNeg) {
                allSitesProven = false;
                break;
            }
            const argStrictlyDecreases = proveObligationSync(ctx, site.assumptions, z3Arg.lt(z3Pk));
            if (!argStrictlyDecreases) {
                allSitesProven = false;
                break;
            }
            const argNonNeg = proveObligationSync(ctx, site.assumptions, z3Arg.ge(zero));
            if (!argNonNeg) {
                const argShiftedNonNeg =
                    proveObligationSync(ctx, site.assumptions, z3Arg.ge(negOne)) &&
                    allPresHoldAtSite(site);
                if (!argShiftedNonNeg) {
                    allSitesProven = false;
                    break;
                }
            }
        }

        if (allSitesProven) {
            return true;
        }
    }

    // 2. Search for an increasing Int parameter p_k bounded above by a loop-invariant
    //    upper bound U (another unchanged Int param, array_length(arrParam),
    //    bytes_length(bytesParam), or json_len(handleParam)), giving decreasing
    //    natural measure M = U - p_k >= 0.
    const invariantUpperBounds: { z3Bound: any; excludeParamIdx?: number }[] = [];
    for (let j = 0; j < fn.params.length; j++) {
        const pName = fn.params[j]!.name;
        const resolved = resolveParamType(fn.params[j]!.type, module);
        if (resolved?.kind === "basic" && resolved.name === "Int") {
            const z3Pj = baseVars.get(pName);
            if (!z3Pj) continue;
            const isInvariant = preparedSites.every(site => {
                const rawArg = site.rawArgs[j];
                if (rawArg?.kind === "ident" && rawArg.name === pName) return true;
                const z3Arg = site.translatedArgs[j];
                return z3Arg !== null && z3Arg !== undefined && proveObligationSync(ctx, site.assumptions, z3Arg.eq(z3Pj));
            });
            if (isInvariant) {
                invariantUpperBounds.push({ z3Bound: z3Pj, excludeParamIdx: j });
                const jsonLenKey = `__json_len_${z3Pj.toString()}`;
                const jsonLenVar =
                    baseVars.get(jsonLenKey) ??
                    preparedSites.find(s => s.jsonLenVars.has(jsonLenKey))?.jsonLenVars.get(jsonLenKey);
                if (jsonLenVar) {
                    invariantUpperBounds.push({ z3Bound: jsonLenVar });
                }
            }
        } else if (resolved?.kind === "basic" && resolved.name === "Bytes") {
            const bytesLenVar = baseVars.get(`__bytes_len_${pName}`);
            if (!bytesLenVar) continue;
            const isInvariant = preparedSites.every(site => {
                const rawArg = site.rawArgs[j];
                return rawArg?.kind === "ident" && rawArg.name === pName;
            });
            if (isInvariant) {
                invariantUpperBounds.push({ z3Bound: bytesLenVar });
            }
        } else if (resolved?.kind === "array") {
            const arrLenVar = baseVars.get(`__arr_len_${pName}`);
            if (!arrLenVar) continue;
            const isInvariant = preparedSites.every(site => {
                const rawArg = site.rawArgs[j];
                return rawArg?.kind === "ident" && rawArg.name === pName;
            });
            if (isInvariant) {
                invariantUpperBounds.push({ z3Bound: arrLenVar });
            }
        }
    }

    for (const bound of invariantUpperBounds) {
        for (const k of intParamIndices) {
            if (k === bound.excludeParamIdx) continue;
            const paramName = fn.params[k]!.name;
            const z3Pk = baseVars.get(paramName);
            if (!z3Pk) continue;

            const measureBefore = bound.z3Bound.sub(z3Pk);
            let allSitesProven = true;
            for (const site of preparedSites) {
                const z3Arg = site.translatedArgs[k];
                if (z3Arg === null || z3Arg === undefined) {
                    allSitesProven = false;
                    break;
                }
                const measureAfter = bound.z3Bound.sub(z3Arg);
                if (
                    !proveObligationSync(ctx, site.assumptions, measureBefore.ge(zero)) ||
                    !proveObligationSync(ctx, site.assumptions, measureAfter.ge(zero)) ||
                    !proveObligationSync(ctx, site.assumptions, measureAfter.lt(measureBefore))
                ) {
                    allSitesProven = false;
                    break;
                }
            }
            if (allSitesProven) {
                return true;
            }
        }
    }

    return false;
}

// =============================================================================
// Public Entry Point
// =============================================================================

/**
 * Check whether a pure, directly self-recursive function is proven terminating
 * by a well-founded decreasing measure and is not part of a mutual recursion
 * cycle. Used by contract verification to enable sound well-founded inductive
 * postcondition proofs on terminating self-recursive functions.
 *
 * @param fn - The function definition to inspect
 * @param module - The containing Edict module
 * @returns `true` iff `fn` is pure, directly self-recursive, non-mutually-recursive, and proven terminating
 */
export function isDirectSelfRecursionProvenTotal(
    fn: FunctionDef,
    module: EdictModule,
): boolean {
    if (!isPureFunction(fn)) return false;

    const userFns = new Map<string, FunctionDef>();
    for (const def of module.definitions) {
        if (def.kind === "fn") userFns.set(def.name, def);
    }

    const importedNames = new Set<string>();
    for (const imp of module.imports) {
        for (const name of imp.names) importedNames.add(name);
    }

    const analysis = analyzeFunctionCalls(fn, userFns, importedNames);
    if (!analysis.userCallees.has(fn.name) || analysis.hasOpaqueSelfRecursion) {
        return false;
    }

    // Reject mutual recursion cycles: ensure no other callee can reach `fn.name`
    const visited = new Set<string>();
    const queue: string[] = [];
    for (const callee of analysis.userCallees) {
        if (callee !== fn.name) {
            visited.add(callee);
            queue.push(callee);
        }
    }
    while (queue.length > 0) {
        const cur = queue.shift()!;
        const curDef = userFns.get(cur);
        if (!curDef) continue;
        const curAnalysis = analyzeFunctionCalls(curDef, userFns, importedNames);
        if (curAnalysis.userCallees.has(fn.name)) return false;
        for (const next of curAnalysis.userCallees) {
            if (!visited.has(next)) {
                visited.add(next);
                queue.push(next);
            }
        }
    }

    return proveDirectSelfRecursionTermination(fn, module);
}

/**
 * Statically verify termination of all functions in an Edict module.
 *
 * Runs synchronously using call-graph SCC analysis and the Tier 1 sound SMT
 * solver. A function is proven total if it is pure, only calls pure builtins
 * or proven-total user functions, and is either acyclic or directly
 * self-recursive with a strictly decreasing non-negative Int parameter measure.
 *
 * Every proven-total function is returned in `totalFunctions` regardless of
 * whether it declares `total: true`. Functions explicitly declaring `total: true`
 * that fail proof emit a `termination_not_proven` structured error.
 *
 * @param module - A validated Edict module
 * @returns `{ errors, totalFunctions }` — errors for failed `total: true` obligations and names of all proven-total functions
 */
export function verifyTermination(module: EdictModule): TerminationResult {
    const userFns = new Map<string, FunctionDef>();
    const fnOrder: FunctionDef[] = [];
    for (const def of module.definitions) {
        if (def.kind === "fn") {
            userFns.set(def.name, def);
            fnOrder.push(def);
        }
    }

    if (fnOrder.length === 0) {
        return { errors: [], totalFunctions: [] };
    }

    const importedNames = new Set<string>();
    for (const imp of module.imports) {
        for (const name of imp.names) {
            importedNames.add(name);
        }
    }

    // Build call analyses and call-graph adjacency map
    const analyses = new Map<string, FunctionCallAnalysis>();
    const adjacency = new Map<string, Set<string>>();
    for (const fn of fnOrder) {
        const analysis = analyzeFunctionCalls(fn, userFns, importedNames);
        analyses.set(fn.name, analysis);
        adjacency.set(fn.name, analysis.userCallees);
    }

    // Compute SCCs in reverse topological order (callees before callers)
    const sccs = computeSCCs(fnOrder.map(f => f.name), adjacency);

    const provenTotal = new Set<string>();
    const failureReasons = new Map<string, string>();

    for (const scc of sccs) {
        if (scc.length > 1) {
            // Mutual recursion cycle — not proven total
            for (const fnName of scc) {
                const fn = userFns.get(fnName)!;
                failureReasons.set(
                    fnName,
                    isPureFunction(fn) ? "mutual_recursion_unproven" : "non_pure_effects",
                );
            }
            continue;
        }

        const fnName = scc[0]!;
        const fn = userFns.get(fnName)!;
        const analysis = analyses.get(fnName)!;

        // Condition (a): pure + all callees are pure builtins or proven total
        if (!isPureFunction(fn)) {
            failureReasons.set(fnName, "non_pure_effects");
            continue;
        }
        if (analysis.hasUnprovenCallee) {
            failureReasons.set(fnName, "unproven_callee");
            continue;
        }

        let unprovenCallee: string | null = null;
        for (const callee of analysis.userCallees) {
            if (callee === fnName) continue;
            if (!provenTotal.has(callee)) {
                unprovenCallee = callee;
                break;
            }
        }
        if (unprovenCallee !== null) {
            failureReasons.set(fnName, `callee_not_proven_total:${unprovenCallee}`);
            continue;
        }

        // Condition (b): acyclic OR direct self-recursion with decreasing natural Int measure
        const isSelfRecursive = analysis.userCallees.has(fnName);
        if (!isSelfRecursive) {
            provenTotal.add(fnName);
            continue;
        }

        if (analysis.hasOpaqueSelfRecursion) {
            failureReasons.set(fnName, "no_decreasing_measure");
            continue;
        }

        if (proveDirectSelfRecursionTermination(fn, module)) {
            provenTotal.add(fnName);
        } else {
            failureReasons.set(fnName, "no_decreasing_measure");
        }
    }

    const totalFunctions: string[] = [];
    const errors: StructuredError[] = [];

    for (const fn of fnOrder) {
        if (provenTotal.has(fn.name)) {
            totalFunctions.push(fn.name);
        } else if (fn.total === true) {
            errors.push(
                terminationNotProven(
                    fn.id,
                    fn.name,
                    failureReasons.get(fn.name) ?? "unproven_termination",
                ),
            );
        }
    }

    return { errors, totalFunctions };
}

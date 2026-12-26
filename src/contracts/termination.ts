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
import { walkExpression } from "../ast/walk.js";
import type { StructuredError } from "../errors/structured-errors.js";
import { terminationNotProven } from "../errors/structured-errors.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtin-meta.js";
import { createSoundBuiltinSolver } from "./solver/sound-solver.js";
import {
    applyLetBinding,
    createParamVariables,
    decomposeAssumedCondition,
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
    /** Function parameter names shadowed by an enclosing `let` or `match` binding at this site. */
    shadowedParams: Set<string>;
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
    const paramNames = new Set<string>(fn.params.map(p => p.name));
    const initialLocals = new Set<string>(paramNames);

    function walkList(
        list: Expression[],
        conditions: PathCondition[],
        letBindings: LetBindingInput[],
        locals: Set<string>,
        shadowedParams: Set<string>,
    ): void {
        const currentLets = [...letBindings];
        const currentLocals = new Set(locals);
        const currentShadowed = new Set(shadowedParams);
        for (const expr of list) {
            walk(expr, conditions, currentLets, currentLocals, currentShadowed);
            if (expr.kind === "let") {
                currentLets.push({ name: expr.name, type: expr.type, value: expr.value });
                currentLocals.add(expr.name);
                if (paramNames.has(expr.name)) {
                    currentShadowed.add(expr.name);
                }
            }
        }
    }

    function walk(
        expr: Expression,
        conditions: PathCondition[],
        letBindings: LetBindingInput[],
        locals: Set<string>,
        shadowedParams: Set<string>,
    ): void {
        switch (expr.kind) {
            case "call":
                for (const arg of expr.args) walk(arg, conditions, letBindings, locals, shadowedParams);
                if (expr.fn.kind === "ident") {
                    if (expr.fn.name === fn.name && !locals.has(fn.name)) {
                        sites.push({
                            args: expr.args,
                            pathConditions: [...conditions],
                            letBindings: [...letBindings],
                            shadowedParams: new Set(shadowedParams),
                        });
                    }
                } else {
                    walk(expr.fn, conditions, letBindings, locals, shadowedParams);
                }
                break;

            case "if": {
                walk(expr.condition, conditions, letBindings, locals, shadowedParams);
                const letCount = letBindings.length;
                walkList(
                    expr.then,
                    [...conditions, { expr: expr.condition, letCount }],
                    letBindings,
                    locals,
                    shadowedParams,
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
                        shadowedParams,
                    );
                }
                break;
            }

            case "let":
                walk(expr.value, conditions, letBindings, locals, shadowedParams);
                break;

            case "match": {
                walk(expr.target, conditions, letBindings, locals, shadowedParams);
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
                    const armBindings = new Set<string>();
                    collectPatternBindings(arm.pattern, armBindings);
                    const armLocals = new Set(locals);
                    const armShadowed = new Set(shadowedParams);
                    for (const b of armBindings) {
                        armLocals.add(b);
                        if (paramNames.has(b)) armShadowed.add(b);
                    }
                    walkList(arm.body, armConds, letBindings, armLocals, armShadowed);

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
                walkList(expr.body, conditions, letBindings, locals, shadowedParams);
                break;

            case "binop":
                walk(expr.left, conditions, letBindings, locals, shadowedParams);
                walk(expr.right, conditions, letBindings, locals, shadowedParams);
                break;

            case "unop":
                walk(expr.operand, conditions, letBindings, locals, shadowedParams);
                break;

            case "array":
            case "tuple_expr":
                for (const el of expr.elements) walk(el, conditions, letBindings, locals, shadowedParams);
                break;

            case "record_expr":
            case "enum_constructor":
                for (const f of expr.fields) walk(f.value, conditions, letBindings, locals, shadowedParams);
                break;

            case "access":
                walk(expr.target, conditions, letBindings, locals, shadowedParams);
                break;

            case "string_interp":
                for (const part of expr.parts) walk(part, conditions, letBindings, locals, shadowedParams);
                break;

            case "forall":
            case "exists":
                walk(expr.range.from, conditions, letBindings, locals, shadowedParams);
                walk(expr.range.to, conditions, letBindings, locals, shadowedParams);
                walk(expr.body, conditions, letBindings, locals, shadowedParams);
                break;

            case "tool_call":
                for (const arg of expr.args) walk(arg.value, conditions, letBindings, locals, shadowedParams);
                if (expr.fallback) walk(expr.fallback, conditions, letBindings, locals, shadowedParams);
                break;

            case "lambda":
            case "literal":
            case "ident":
                break;
        }
    }

    walkList(fn.body, [], [], initialLocals, new Set());
    return sites;
}

function collectReferencedIdents(expr: Expression, out: Set<string>): void {
    walkExpression(expr, {
        enter(node) {
            if (node.kind === "ident") {
                out.add(node.name);
            }
        },
    });
}

function isSyntacticallyUnchangedArg(
    site: { rawArgs: Expression[]; shadowedParams: Set<string> } | RecursiveCallSite,
    paramIdx: number,
    paramName: string,
): boolean {
    const rawArg = "rawArgs" in site ? site.rawArgs[paramIdx] : site.args[paramIdx];
    return rawArg?.kind === "ident" && rawArg.name === paramName && !site.shadowedParams.has(paramName);
}

/**
 * Compute backwards-live `let` bindings for a recursive call site.
 * Dropping dead `let` bindings strictly weakens solver assumptions (100% sound)
 * while avoiding expensive translation of unrelated record/array/string accumulators.
 */
function computeNeededLets(
    site: RecursiveCallSite,
    neededArgIndices: Set<number>,
    fn: FunctionDef,
): boolean[] {
    const L = site.letBindings.length;
    if (L === 0) return [];

    const neededVars = new Set<string>();
    for (const idx of neededArgIndices) {
        const pName = fn.params[idx]!.name;
        if (isSyntacticallyUnchangedArg(site, idx, pName)) continue;
        collectReferencedIdents(site.args[idx]!, neededVars);
    }

    const pcsByLetCount = new Map<number, Expression[]>();
    for (const pc of site.pathConditions) {
        let bucket = pcsByLetCount.get(pc.letCount);
        if (!bucket) {
            bucket = [];
            pcsByLetCount.set(pc.letCount, bucket);
        }
        bucket.push(pc.expr);
    }

    const tailPcs = pcsByLetCount.get(L);
    if (tailPcs) {
        for (const expr of tailPcs) collectReferencedIdents(expr, neededVars);
    }

    const needed = new Array<boolean>(L).fill(false);
    for (let i = L - 1; i >= 0; i--) {
        const lb = site.letBindings[i]!;
        if (neededVars.has(lb.name)) {
            needed[i] = true;
            neededVars.delete(lb.name);
            collectReferencedIdents(lb.value, neededVars);
        }
        const pcsBefore = pcsByLetCount.get(i);
        if (pcsBefore) {
            for (const expr of pcsBefore) collectReferencedIdents(expr, neededVars);
        }
    }

    return needed;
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
 * an Int parameter `p_k` that either:
 *   1. Strictly decreases toward 0 (`arg_k < p_k`, `p_k >= 0`, and `arg_k >= 0` or
 *      preconditions hold at recursive calls), OR
 *   2. Strictly increases toward a loop-invariant upper bound `U` (`arg_k > p_k`,
 *      `U >= p_k`, and `U >= arg_k` or preconditions hold at recursive calls), where `U`
 *      is an invariant Int param, `string_length(strParam)`, `array_length(arrParam)`,
 *      `bytes_length(bytesParam)`, or `json_len(handleParam)`.
 */
function proveDirectSelfRecursionTermination(
    fn: FunctionDef,
    module: EdictModule,
    sharedCtx?: SolverContext,
    userFns?: Map<string, FunctionDef>,
    adjacency?: Map<string, Set<string>>,
): boolean {
    const sites = collectRecursiveCallSites(fn, module);
    if (sites.length === 0) return true;

    // Every recursive call must match parameter arity
    if (sites.some(s => s.args.length !== fn.params.length)) return false;

    // Resolve parameter types once
    const resolvedParamTypes = fn.params.map(p => resolveParamType(p.type, module));

    // Candidate decreasing/increasing measures: all Int parameters
    const intParamIndices: number[] = [];
    for (let i = 0; i < fn.params.length; i++) {
        const resolved = resolvedParamTypes[i];
        if (resolved?.kind === "basic" && resolved.name === "Int") {
            intParamIndices.push(i);
        }
    }
    if (intParamIndices.length === 0) return false;

    // Syntactically classify invariant vs varying parameters BEFORE any SMT work:
    // If at ANY recursive call site, arg[k] is syntactically `ident(paramName)`
    // (and paramName is not shadowed), param k cannot strictly decrease or increase.
    const syntacticallyInvariantParams = new Set<number>();
    for (let j = 0; j < fn.params.length; j++) {
        const pName = fn.params[j]!.name;
        if (sites.every(s => isSyntacticallyUnchangedArg(s, j, pName))) {
            syntacticallyInvariantParams.add(j);
        }
    }

    const varyingIntParamIndices: number[] = [];
    for (const k of intParamIndices) {
        const pName = fn.params[k]!.name;
        const unchangedAtAnySite = sites.some(s => isSyntacticallyUnchangedArg(s, k, pName));
        if (!unchangedAtAnySite) {
            varyingIntParamIndices.push(k);
        }
    }
    if (varyingIntParamIndices.length === 0) return false;

    const fnPreconds = fn.contracts.filter(c => c.kind === "pre" && c.condition);
    const neededArgIndices = new Set<number>(varyingIntParamIndices);
    for (const j of intParamIndices) {
        if (!syntacticallyInvariantParams.has(j)) {
            neededArgIndices.add(j);
        }
    }
    if (fnPreconds.length > 0) {
        const preIdents = new Set<string>();
        for (const pre of fnPreconds) {
            collectReferencedIdents(pre.condition!, preIdents);
        }
        for (let i = 0; i < fn.params.length; i++) {
            if (preIdents.has(fn.params[i]!.name)) {
                neededArgIndices.add(i);
            }
        }
    }

    const ctx = sharedCtx ?? createSoundBuiltinSolver();
    const tctx: TranslationContext = {
        ctx,
        variables: new Map(),
        errors: [],
        module,
        fnMap: userFns,
        callGraph: adjacency,
        visitedFunctions: new Set([fn.name]),
        inContractPredicate: false,
        preferModularRecursiveCallees: true,
    };
    createParamVariables(tctx, fn.params);

    // Translate function preconditions (weakening by skipping untranslatable conjuncts is sound)
    const preAssumptions: any[] = [...(tctx.paramConstraints ?? [])];
    let syncedPreConstraints = tctx.paramConstraints?.length ?? 0;
    tctx.inContractPredicate = true;
    for (const c of fnPreconds) {
        for (const conjunct of decomposeAssumedCondition(c.condition!)) {
            const z3Pre = translateExpr(tctx, conjunct, c.id, fn.name);
            tctx.errors = [];
            while (syncedPreConstraints < (tctx.paramConstraints?.length ?? 0)) {
                preAssumptions.push(tctx.paramConstraints![syncedPreConstraints]!);
                syncedPreConstraints++;
            }
            if (z3Pre !== null && isBoolSort(z3Pre)) preAssumptions.push(z3Pre);
        }
    }
    tctx.inContractPredicate = false;

    const baseVars = new Map(tctx.variables);
    const baseEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : new Map<string, EnumDef>();
    const baseRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : new Map<string, RecordDef>();
    const baseRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : new Map<string, string>();
    const baseArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : new Map<string, TypeExpr>();
    const baseParamConstraintCount = tctx.paramConstraints?.length ?? 0;
    const paramNameSet = new Set(fn.params.map(p => p.name));

    const exprUsesOnlyUnshadowedParams = (expr: Expression, shadowed: Set<string>): boolean => {
        const refs = new Set<string>();
        collectReferencedIdents(expr, refs);
        for (const r of refs) {
            if (!paramNameSet.has(r) || shadowed.has(r)) return false;
        }
        return true;
    };

    // Fast Pass A (zero-let proof): Before translating expensive let-binding chains
    // (such as binary/JSON decoders for unrelated parameters), try proving termination
    // for any varying Int parameter whose recursive call arguments reference only
    // unshadowed function parameters (e.g., `i + 1`, `n - 1`) using only preconditions
    // and parameter-only path conditions. Weakening assumptions is 100% sound and cuts
    // multi-second termination checks on large parser/decoder loops by >1,000x.
    const fastCandidateIndices = varyingIntParamIndices.filter(k =>
        sites.every(s => exprUsesOnlyUnshadowedParams(s.args[k]!, s.shadowedParams)),
    );
    if (fastCandidateIndices.length > 0 && fnPreconds.length === 0) {
        const zero = ctx.Int.val(0);
        const fastSiteAssumptions: any[][] = [];
        const fastArgsByParam = new Map<number, (any | null)[]>();
        for (const k of fastCandidateIndices) {
            fastArgsByParam.set(k, new Array(sites.length).fill(null));
        }

        for (let sIdx = 0; sIdx < sites.length; sIdx++) {
            const site = sites[sIdx]!;
            tctx.variables = new Map(baseVars);
            tctx.enumVarTypes = new Map(baseEnumTypes);
            tctx.recordVarTypes = new Map(baseRecordTypes);
            tctx.recordVarSmtPrefix = new Map(baseRecordPrefixes);
            tctx.arrayElementTypes = new Map(baseArrayElemTypes);
            if (tctx.paramConstraints) tctx.paramConstraints.length = baseParamConstraintCount;

            const siteAssumptions: any[] = [...preAssumptions];
            const flushFastConstraints = () => {
                if (tctx.paramConstraints && tctx.paramConstraints.length > baseParamConstraintCount) {
                    for (let i = baseParamConstraintCount; i < tctx.paramConstraints.length; i++) {
                        siteAssumptions.push(tctx.paramConstraints[i]!);
                    }
                    tctx.paramConstraints.length = baseParamConstraintCount;
                }
            };

            tctx.inContractPredicate = true;
            for (const pc of site.pathConditions) {
                for (const conjunct of decomposeAssumedCondition(pc.expr)) {
                    if (!exprUsesOnlyUnshadowedParams(conjunct, site.shadowedParams)) continue;
                    const z3Cond = translateExpr(tctx, conjunct, "termination", fn.name);
                    tctx.errors = [];
                    flushFastConstraints();
                    if (z3Cond !== null && isBoolSort(z3Cond)) {
                        siteAssumptions.push(z3Cond);
                    }
                }
            }
            tctx.inContractPredicate = false;
            fastSiteAssumptions.push(siteAssumptions);

            for (const k of fastCandidateIndices) {
                const z3Arg = translateExpr(tctx, site.args[k]!, "termination", fn.name);
                tctx.errors = [];
                flushFastConstraints();
                fastArgsByParam.get(k)![sIdx] = z3Arg;
            }
        }

        // Fast A.1: decreasing toward 0
        for (const k of fastCandidateIndices) {
            const z3Pk = baseVars.get(fn.params[k]!.name);
            if (!z3Pk) continue;
            const argsK = fastArgsByParam.get(k)!;
            let ok = true;
            for (let sIdx = 0; sIdx < sites.length; sIdx++) {
                const z3Arg = argsK[sIdx];
                if (z3Arg === null || z3Arg === undefined || z3Arg === z3Pk) { ok = false; break; }
                if (!proveObligationSync(ctx, fastSiteAssumptions[sIdx]!, z3Arg.lt(z3Pk))) { ok = false; break; }
            }
            if (!ok) continue;
            for (let sIdx = 0; sIdx < sites.length; sIdx++) {
                if (!proveObligationSync(ctx, fastSiteAssumptions[sIdx]!, z3Pk.ge(zero))) { ok = false; break; }
            }
            if (ok) return true;
        }

        // Fast A.2: increasing toward syntactically invariant upper bound
        const fastInc: number[] = [];
        for (const k of fastCandidateIndices) {
            const z3Pk = baseVars.get(fn.params[k]!.name);
            if (!z3Pk) continue;
            const argsK = fastArgsByParam.get(k)!;
            let ok = true;
            for (let sIdx = 0; sIdx < sites.length; sIdx++) {
                const z3Arg = argsK[sIdx];
                if (z3Arg === null || z3Arg === undefined || z3Arg === z3Pk) { ok = false; break; }
                if (!proveObligationSync(ctx, fastSiteAssumptions[sIdx]!, z3Arg.gt(z3Pk))) { ok = false; break; }
            }
            if (ok) fastInc.push(k);
        }
        if (fastInc.length > 0) {
            const fastBounds: { z3Bound: any; excludeParamIdx?: number }[] = [];
            for (const j of syntacticallyInvariantParams) {
                const pName = fn.params[j]!.name;
                const resolved = resolvedParamTypes[j];
                if (resolved?.kind === "basic" && resolved.name === "Int") {
                    const z3Pj = baseVars.get(pName);
                    if (z3Pj) fastBounds.push({ z3Bound: z3Pj, excludeParamIdx: j });
                } else if (resolved?.kind === "basic" && resolved.name === "String") {
                    const v = baseVars.get(`__str_len_${pName}`);
                    if (v) fastBounds.push({ z3Bound: v });
                    const bv = baseVars.get(`__str_byte_len_${pName}`);
                    if (bv) fastBounds.push({ z3Bound: bv });
                } else if (resolved?.kind === "basic" && resolved.name === "Bytes") {
                    const v = baseVars.get(`__bytes_len_${pName}`);
                    if (v) fastBounds.push({ z3Bound: v });
                } else if (resolved?.kind === "array") {
                    const v = baseVars.get(`__arr_len_${pName}`);
                    if (v) fastBounds.push({ z3Bound: v });
                }
            }
            for (const bound of fastBounds) {
                for (const k of fastInc) {
                    if (k === bound.excludeParamIdx) continue;
                    const z3Pk = baseVars.get(fn.params[k]!.name);
                    if (!z3Pk) continue;
                    let ok = true;
                    for (let sIdx = 0; sIdx < sites.length; sIdx++) {
                        if (!proveObligationSync(ctx, fastSiteAssumptions[sIdx]!, bound.z3Bound.ge(z3Pk))) {
                            ok = false;
                            break;
                        }
                    }
                    if (ok) return true;
                }
            }
        }
    }

    // Pre-translate each recursive call site's live assumptions and needed arguments once
    const preparedSites: {
        rawArgs: Expression[];
        shadowedParams: Set<string>;
        assumptions: any[];
        translatedArgs: (any | null)[];
        jsonLenVars: Map<string, any>;
    }[] = [];

    for (const site of sites) {
        const neededLets = computeNeededLets(site, neededArgIndices, fn);

        tctx.variables = new Map(baseVars);
        tctx.enumVarTypes = new Map(baseEnumTypes);
        tctx.recordVarTypes = new Map(baseRecordTypes);
        tctx.recordVarSmtPrefix = new Map(baseRecordPrefixes);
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
                if (neededLets[appliedLets]) {
                    tctx.inContractPredicate = false;
                    applyLetBinding(tctx, site.letBindings[appliedLets]!, "termination", fn.name, siteAssumptions);
                    tctx.errors = [];
                    flushSiteConstraints();
                }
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
            if (neededLets[appliedLets]) {
                tctx.inContractPredicate = false;
                applyLetBinding(tctx, site.letBindings[appliedLets]!, "termination", fn.name, siteAssumptions);
                tctx.errors = [];
                flushSiteConstraints();
            }
            appliedLets++;
        }

        tctx.inContractPredicate = false;
        const translatedArgs: (any | null)[] = new Array(site.args.length).fill(null);
        for (const argIdx of neededArgIndices) {
            const pName = fn.params[argIdx]!.name;
            if (isSyntacticallyUnchangedArg(site, argIdx, pName)) {
                translatedArgs[argIdx] = baseVars.get(pName) ?? null;
                continue;
            }
            const z3Arg = translateExpr(tctx, site.args[argIdx]!, "termination", fn.name);
            tctx.errors = [];
            flushSiteConstraints();
            translatedArgs[argIdx] = z3Arg;
        }

        const jsonLenVars = new Map<string, any>();
        for (const [k, v] of tctx.variables) {
            if (k.startsWith("__json_len_")) {
                jsonLenVars.set(k, v);
            }
        }

        preparedSites.push({
            rawArgs: site.args,
            shadowedParams: site.shadowedParams,
            assumptions: siteAssumptions,
            translatedArgs,
            jsonLenVars,
        });
    }

    const zero = ctx.Int.val(0);
    const allPresCache: (boolean | undefined)[] = new Array(preparedSites.length);

    // Helper: check (and cache) whether all preconditions of `fn` hold for a recursive call site
    const getAllPresHoldAtSite = (siteIdx: number): boolean => {
        if (fnPreconds.length === 0) return true;
        const cached = allPresCache[siteIdx];
        if (cached !== undefined) return cached;

        const site = preparedSites[siteIdx]!;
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
            const resolved = resolvedParamTypes[i];
            const rawArg = site.rawArgs[i];
            if (resolved?.kind === "basic" && resolved.name === "String") {
                callStringParams.add(p.name);
                if (rawArg?.kind === "ident" && !site.shadowedParams.has(rawArg.name) && baseVars.has(`__str_len_${rawArg.name}`)) {
                    callVars.set(`__str_len_${p.name}`, baseVars.get(`__str_len_${rawArg.name}`));
                }
            } else if (resolved?.kind === "basic" && resolved.name === "Bytes") {
                callBytesParams.add(p.name);
                if (rawArg?.kind === "ident" && !site.shadowedParams.has(rawArg.name) && baseVars.has(`__bytes_len_${rawArg.name}`)) {
                    callVars.set(`__bytes_len_${p.name}`, baseVars.get(`__bytes_len_${rawArg.name}`));
                }
            } else if (resolved?.kind === "array") {
                callArrayParams.add(p.name);
                callArrayElemTypes.set(p.name, resolved.element);
                if (rawArg?.kind === "ident" && !site.shadowedParams.has(rawArg.name) && baseVars.has(`__arr_len_${rawArg.name}`)) {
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
            fnMap: userFns,
            callGraph: adjacency,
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

        let result = true;
        for (const pre of fnPreconds) {
            const z3Pre = translateExpr(preTctx, pre.condition!, pre.id, fn.name);
            preTctx.errors = [];
            if (z3Pre === null || !isBoolSort(z3Pre)) {
                result = false;
                break;
            }
            if (!proveObligationSync(ctx, site.assumptions, z3Pre)) {
                result = false;
                break;
            }
        }
        allPresCache[siteIdx] = result;
        return result;
    };

    // 1. Search for a single varying Int parameter p_k that strictly decreases toward 0.
    //    Check the MOST selective obligation (`arg_k < p_k`) FIRST across all sites
    //    before checking `p_k >= 0` and non-negativity / precondition preservation.
    for (const k of varyingIntParamIndices) {
        const paramName = fn.params[k]!.name;
        const z3Pk = baseVars.get(paramName);
        if (!z3Pk) continue;

        let strictlyDecreasesAll = true;
        for (const site of preparedSites) {
            const z3Arg = site.translatedArgs[k];
            if (z3Arg === null || z3Arg === undefined || z3Arg === z3Pk) {
                strictlyDecreasesAll = false;
                break;
            }
            if (!proveObligationSync(ctx, site.assumptions, z3Arg.lt(z3Pk))) {
                strictlyDecreasesAll = false;
                break;
            }
        }
        if (!strictlyDecreasesAll) continue;

        let boundedBelowAll = true;
        for (const site of preparedSites) {
            if (!proveObligationSync(ctx, site.assumptions, z3Pk.ge(zero))) {
                boundedBelowAll = false;
                break;
            }
        }
        if (!boundedBelowAll) continue;

        if (fnPreconds.length === 0) {
            return true;
        }

        let preservedAll = true;
        for (let sIdx = 0; sIdx < preparedSites.length; sIdx++) {
            const site = preparedSites[sIdx]!;
            const z3Arg = site.translatedArgs[k]!;
            if (
                !proveObligationSync(ctx, site.assumptions, z3Arg.ge(zero)) &&
                !getAllPresHoldAtSite(sIdx)
            ) {
                preservedAll = false;
                break;
            }
        }
        if (preservedAll) {
            return true;
        }
    }

    // 2. Search for an increasing Int parameter p_k bounded above by a loop-invariant
    //    upper bound U (another unchanged Int param, string_length(strParam),
    //    array_length(arrParam), bytes_length(bytesParam), or json_len(handleParam)),
    //    giving decreasing natural measure M = U - p_k >= 0.
    //
    //    First filter to params that strictly increase (`arg_k > p_k`, equivalent to
    //    `U - arg_k < U - p_k` for ANY invariant U!) ONCE before building bounds.
    const strictlyIncreasingParamIndices: number[] = [];
    for (const k of varyingIntParamIndices) {
        const paramName = fn.params[k]!.name;
        const z3Pk = baseVars.get(paramName);
        if (!z3Pk) continue;

        let strictlyIncreasesAll = true;
        for (const site of preparedSites) {
            const z3Arg = site.translatedArgs[k];
            if (z3Arg === null || z3Arg === undefined || z3Arg === z3Pk) {
                strictlyIncreasesAll = false;
                break;
            }
            if (!proveObligationSync(ctx, site.assumptions, z3Arg.gt(z3Pk))) {
                strictlyIncreasesAll = false;
                break;
            }
        }
        if (strictlyIncreasesAll) {
            strictlyIncreasingParamIndices.push(k);
        }
    }
    if (strictlyIncreasingParamIndices.length === 0) return false;

    const invariantUpperBounds: { z3Bound: any; excludeParamIdx?: number }[] = [];
    for (let j = 0; j < fn.params.length; j++) {
        const pName = fn.params[j]!.name;
        const resolved = resolvedParamTypes[j];
        if (resolved?.kind === "basic" && resolved.name === "Int") {
            const z3Pj = baseVars.get(pName);
            if (!z3Pj) continue;
            const isInvariant =
                syntacticallyInvariantParams.has(j) ||
                preparedSites.every(site => {
                    if (isSyntacticallyUnchangedArg(site, j, pName)) return true;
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
        } else if (resolved?.kind === "basic" && resolved.name === "String") {
            if (!syntacticallyInvariantParams.has(j)) continue;
            const strLenVar = baseVars.get(`__str_len_${pName}`);
            if (strLenVar) {
                invariantUpperBounds.push({ z3Bound: strLenVar });
            }
        } else if (resolved?.kind === "basic" && resolved.name === "Bytes") {
            if (!syntacticallyInvariantParams.has(j)) continue;
            const bytesLenVar = baseVars.get(`__bytes_len_${pName}`);
            if (bytesLenVar) {
                invariantUpperBounds.push({ z3Bound: bytesLenVar });
            }
        } else if (resolved?.kind === "array") {
            if (!syntacticallyInvariantParams.has(j)) continue;
            const arrLenVar = baseVars.get(`__arr_len_${pName}`);
            if (arrLenVar) {
                invariantUpperBounds.push({ z3Bound: arrLenVar });
            }
        }
    }

    for (const bound of invariantUpperBounds) {
        for (const k of strictlyIncreasingParamIndices) {
            if (k === bound.excludeParamIdx) continue;
            const paramName = fn.params[k]!.name;
            const z3Pk = baseVars.get(paramName);
            if (!z3Pk) continue;

            let boundedBeforeAll = true;
            for (const site of preparedSites) {
                if (!proveObligationSync(ctx, site.assumptions, bound.z3Bound.ge(z3Pk))) {
                    boundedBeforeAll = false;
                    break;
                }
            }
            if (!boundedBeforeAll) continue;

            if (fnPreconds.length === 0) {
                return true;
            }

            let preservedAll = true;
            for (let sIdx = 0; sIdx < preparedSites.length; sIdx++) {
                const site = preparedSites[sIdx]!;
                const z3Arg = site.translatedArgs[k]!;
                if (
                    !proveObligationSync(ctx, site.assumptions, bound.z3Bound.ge(z3Arg)) &&
                    !getAllPresHoldAtSite(sIdx)
                ) {
                    preservedAll = false;
                    break;
                }
            }
            if (preservedAll) {
                return true;
            }
        }
    }

    return false;
}

// =============================================================================
// Cached Per-Module Call Graph (avoids O(N^2) AST walks across functions)
// =============================================================================

interface ModuleCallAnalysisCache {
    defCount: number;
    importCount: number;
    userFns: Map<string, FunctionDef>;
    importedNames: Set<string>;
    analyses: Map<string, FunctionCallAnalysis>;
    adjacency: Map<string, Set<string>>;
}

const moduleCallCache = new WeakMap<EdictModule["definitions"], ModuleCallAnalysisCache>();

function getModuleCallCache(module: EdictModule): ModuleCallAnalysisCache {
    const existing = moduleCallCache.get(module.definitions);
    if (
        existing &&
        existing.defCount === module.definitions.length &&
        existing.importCount === module.imports.length
    ) {
        return existing;
    }

    const userFns = new Map<string, FunctionDef>();
    for (const def of module.definitions) {
        if (def.kind === "fn") userFns.set(def.name, def);
    }

    const importedNames = new Set<string>();
    for (const imp of module.imports) {
        for (const name of imp.names) importedNames.add(name);
    }

    const cache: ModuleCallAnalysisCache = {
        defCount: module.definitions.length,
        importCount: module.imports.length,
        userFns,
        importedNames,
        analyses: new Map(),
        adjacency: new Map(),
    };
    moduleCallCache.set(module.definitions, cache);
    return cache;
}

function getOrAnalyzeFunction(
    fn: FunctionDef,
    cache: ModuleCallAnalysisCache,
): FunctionCallAnalysis {
    const existing = cache.analyses.get(fn.name);
    if (existing) return existing;
    const analysis = analyzeFunctionCalls(fn, cache.userFns, cache.importedNames);
    cache.analyses.set(fn.name, analysis);
    cache.adjacency.set(fn.name, analysis.userCallees);
    return analysis;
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

    const cache = getModuleCallCache(module);
    const analysis = getOrAnalyzeFunction(fn, cache);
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
        const curDef = cache.userFns.get(cur);
        if (!curDef) continue;
        const curAnalysis = getOrAnalyzeFunction(curDef, cache);
        if (curAnalysis.userCallees.has(fn.name)) return false;
        for (const next of curAnalysis.userCallees) {
            if (!visited.has(next)) {
                visited.add(next);
                queue.push(next);
            }
        }
    }

    return proveDirectSelfRecursionTermination(fn, module, undefined, cache.userFns, cache.adjacency);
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
    let sharedCtx: SolverContext | undefined;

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

        if (!sharedCtx) sharedCtx = createSoundBuiltinSolver();
        if (proveDirectSelfRecursionTermination(fn, module, sharedCtx, userFns, adjacency)) {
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

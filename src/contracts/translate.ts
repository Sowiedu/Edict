// =============================================================================
// Edict Expression → Z3 Expression Translator
// =============================================================================
// Translates Edict AST Expression nodes into Z3 SMT expressions.
// Unsupported expression kinds return null and push a TranslationError.

import type { Expression, Param, Pattern, EdictModule, FunctionDef, EnumDef, RecordDef, TypeDef, TypeExpr } from "../ast/nodes.js";
import { walkExpression } from "../ast/walk.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtin-meta.js";
import type { SolverContext } from "./solver-context.js";

export interface TranslationContext {
    /** Solver context with high-level API (Int, Bool, Real, Solver, Not, And, Or, ...) */
    ctx: SolverContext;
    /** name → Z3 variable */
    variables: Map<string, any>;
    errors: TranslationError[];
    /** Module for function and enum lookup during call inlining / enum modeling (optional) */
    module?: EdictModule;
    /** Current call inlining depth for recursion guard (default 0) */
    callDepth?: number;
    /** Functions currently being inlined to prevent recursion */
    visitedFunctions?: Set<string>;
    /** Implicit solver constraints from parameter types (enum tag bounds, string_length >= 0, array_length >= 0, bytes_length >= 0) */
    paramConstraints?: any[];
    /** String-typed parameters (length modeled via __str_len_<name> >= 0) */
    stringParams?: Set<string>;
    /** Array-typed parameters (length modeled via __arr_len_<name> >= 0) */
    arrayParams?: Set<string>;
    /** Bytes-typed parameters (length modeled via __bytes_len_<name> >= 0) */
    bytesParams?: Set<string>;
    /** Uninterpreted parameters whose types cannot be modeled directly (Record, payload Enum, etc.) */
    unsupportedParams?: Set<string>;
    /** EnumDef lookup by variable name for enum-typed parameters and let bindings */
    enumVarTypes?: Map<string, EnumDef>;
    /** RecordDef lookup by variable name for record-typed parameters and let bindings */
    recordVarTypes?: Map<string, RecordDef>;
    /** SMT variable prefix lookup for record-typed bindings (prevents shadowing/branch collisions) */
    recordVarSmtPrefix?: Map<string, string>;
    /** Array element type lookup by variable name (used to type array_get let bindings) */
    arrayElementTypes?: Map<string, TypeExpr>;
    /** Monotonic counter for fresh SSA names of abstracted unmodeled let bindings */
    letCounter?: number;
    /** Monotonic counter for fresh Bool SMT variables abstracting unmodeled branch conditions */
    condCounter?: number;
    /** Monotonic counter for fresh SMT variables created by numeric rounding/conversion builtins */
    builtinCounter?: number;
    /** Re-entrancy guard tracking active record invariant instantiations */
    assertingRecordInvariants?: Set<string>;
    /** Cached SMT invariant constraints for canonical `array_get(arr, idx)` record instances */
    arrayGetInvariants?: Map<string, any[]>;
    /** True when translating a contract predicate (pre/post/invariant) rather than a body expression */
    inContractPredicate?: boolean;
    /** Top-level function name currently being verified for inductive self-call reasoning */
    inductiveTargetFn?: string;
    /** Optional cached function lookup map for `module` to avoid O(N) scans per call */
    fnMap?: Map<string, FunctionDef>;
    /** Optional cached direct call-graph adjacency map for `module` to avoid O(N^2) reachability walks */
    callGraph?: Map<string, Set<string>>;
    /** When true, prefer verified modular postconditions over 1-step unfolding for recursive callees */
    preferModularRecursiveCallees?: boolean;
    /** Monotonic counter incremented whenever translation introduces an over-approximation or fresh unconstrained variable */
    overApproxCount?: number;
}

export interface TranslationError {
    contractId: string;
    functionName: string;
    unsupportedNodeKind: string;
    /** Name of the unsupported/unmodeled parameter that caused this error, if applicable */
    unsupportedParam?: string;
}

// ---------------------------------------------------------------------------
// Type / Enum resolution helpers
// ---------------------------------------------------------------------------

/** Look up an EnumDef by name in a module. */
export function findEnumDef(module: EdictModule | undefined, name: string): EnumDef | undefined {
    if (!module) return undefined;
    return module.definitions.find(
        (d): d is EnumDef => d.kind === "enum" && d.name === name,
    );
}

/** Look up a RecordDef by name in a module. */
export function findRecordDef(module: EdictModule | undefined, name: string): RecordDef | undefined {
    if (!module) return undefined;
    return module.definitions.find(
        (d): d is RecordDef => d.kind === "record" && d.name === name,
    );
}

/** Check whether a translated SMT expression has Bool sort. */
export function isBoolSort(expr: any): boolean {
    return expr !== null && expr !== undefined && expr.sort?.name?.() === "Bool";
}

function markOverApprox(tctx: TranslationContext): void {
    tctx.overApproxCount = (tctx.overApproxCount ?? 0) + 1;
}

function freshCondBool(tctx: TranslationContext): any {
    const seq = tctx.condCounter ?? 0;
    tctx.condCounter = seq + 1;
    markOverApprox(tctx);
    return tctx.ctx.Bool.const(`__cond_${seq}`);
}

/**
 * Soundly decompose an assumed boolean condition into independent conjuncts.
 *
 * Flattens top-level `and` conjunctions, applies De Morgan's law to
 * `not(A or B)` (`not(A) && not(B)`), and eliminates double negations
 * `not(not(A))`. Translating each conjunct independently lets callers keep
 * translatable linear guards even when another conjunct in the same branch
 * guard is unmodeled, while never splitting `not(A and B)` or `A or B`.
 *
 * @param expr - The assumed boolean condition expression to decompose
 * @returns Independent conjunct expressions whose conjunction is implied by `expr`
 */
export function decomposeAssumedCondition(expr: Expression): Expression[] {
    if (expr.kind === "binop" && expr.op === "and") {
        return [
            ...decomposeAssumedCondition(expr.left),
            ...decomposeAssumedCondition(expr.right),
        ];
    }
    if (expr.kind === "binop" && (expr.op === "==" || expr.op === "!=")) {
        if (expr.right.kind === "literal" && typeof expr.right.value === "boolean") {
            const expectTrue = expr.op === "==" ? expr.right.value : !expr.right.value;
            return expectTrue
                ? decomposeAssumedCondition(expr.left)
                : decomposeAssumedCondition({
                    kind: "unop",
                    id: "synth-bool-eq-not",
                    op: "not",
                    operand: expr.left,
                });
        }
        if (expr.left.kind === "literal" && typeof expr.left.value === "boolean") {
            const expectTrue = expr.op === "==" ? expr.left.value : !expr.left.value;
            return expectTrue
                ? decomposeAssumedCondition(expr.right)
                : decomposeAssumedCondition({
                    kind: "unop",
                    id: "synth-bool-eq-not",
                    op: "not",
                    operand: expr.right,
                });
        }
    }
    if (expr.kind === "unop" && expr.op === "not") {
        const inner = expr.operand;
        if (inner.kind === "binop" && inner.op === "or") {
            const notLeft: Expression = {
                kind: "unop",
                id: "synth-demorgan-not-l",
                op: "not",
                operand: inner.left,
            };
            const notRight: Expression = {
                kind: "unop",
                id: "synth-demorgan-not-r",
                op: "not",
                operand: inner.right,
            };
            return [
                ...decomposeAssumedCondition(notLeft),
                ...decomposeAssumedCondition(notRight),
            ];
        }
        if (inner.kind === "binop" && inner.op === "implies") {
            const notRight: Expression = {
                kind: "unop",
                id: "synth-demorgan-not-r",
                op: "not",
                operand: inner.right,
            };
            return [
                ...decomposeAssumedCondition(inner.left),
                ...decomposeAssumedCondition(notRight),
            ];
        }
        if (inner.kind === "binop" && (inner.op === "==" || inner.op === "!=")) {
            if (inner.right.kind === "literal" && typeof inner.right.value === "boolean") {
                const expectTrue = inner.op === "==" ? !inner.right.value : inner.right.value;
                return expectTrue
                    ? decomposeAssumedCondition(inner.left)
                    : decomposeAssumedCondition({
                        kind: "unop",
                        id: "synth-bool-eq-not",
                        op: "not",
                        operand: inner.left,
                    });
            }
            if (inner.left.kind === "literal" && typeof inner.left.value === "boolean") {
                const expectTrue = inner.op === "==" ? !inner.left.value : inner.left.value;
                return expectTrue
                    ? decomposeAssumedCondition(inner.right)
                    : decomposeAssumedCondition({
                        kind: "unop",
                        id: "synth-bool-eq-not",
                        op: "not",
                        operand: inner.right,
                    });
            }
        }
        if (inner.kind === "unop" && inner.op === "not") {
            return decomposeAssumedCondition(inner.operand);
        }
    }
    return [expr];
}

/**
 * Translate a branch condition (`if (condExpr)`) while soundly preserving
 * modeled boolean conjuncts/disjuncts alongside unmodeled ones.
 *
 * Inside contract predicates (`tctx.inContractPredicate === true`), delegates
 * directly to exact `translateExpr` with no over-approximation.
 *
 * Inside function bodies (`!tctx.inContractPredicate`):
 * - `a && b` with modeled `a` and unmodeled `b` becomes `And(z3A, freshBool)`:
 *   in the `then` branch `z3A` is proven true; in the `else` branch `!(z3A && freshBool)`
 *   never falsely assumes `!z3A`.
 * - `a || b` with modeled `a` and unmodeled `b` becomes `Or(z3A, freshBool)`:
 *   in the `then` branch `z3A` is never falsely assumed true; in the `else` branch
 *   `!(z3A || freshBool)` proves `!z3A`.
 * - Recurses cleanly across nested `and`, `or`, and `not`.
 *
 * @param tctx - Active translation context
 * @param condExpr - Branch condition expression
 * @param contractId - Contract identifier for error reporting
 * @param functionName - Enclosing function name for error reporting
 * @returns Translated Bool SMT expression, or `null` if completely unmodeled
 */
export function translateBranchCondition(
    tctx: TranslationContext,
    condExpr: Expression,
    contractId: string,
    functionName: string,
): any | null {
    if (tctx.inContractPredicate) {
        return translateExpr(tctx, condExpr, contractId, functionName);
    }

    if (condExpr.kind === "binop" && (condExpr.op === "and" || condExpr.op === "or" || condExpr.op === "implies")) {
        const leftErrStart = tctx.errors.length;
        const leftParamStart = tctx.paramConstraints?.length ?? 0;
        const rawLeft = translateBranchCondition(tctx, condExpr.left, contractId, functionName);
        const leftValid = rawLeft !== null && isBoolSort(rawLeft);
        if (!leftValid) {
            tctx.errors.length = leftErrStart;
            if (tctx.paramConstraints) tctx.paramConstraints.length = leftParamStart;
        }

        const rightErrStart = tctx.errors.length;
        const rightParamStart = tctx.paramConstraints?.length ?? 0;
        const rawRight = translateBranchCondition(tctx, condExpr.right, contractId, functionName);
        const rightValid = rawRight !== null && isBoolSort(rawRight);
        if (!rightValid) {
            tctx.errors.length = rightErrStart;
            if (tctx.paramConstraints) tctx.paramConstraints.length = rightParamStart;
        }

        if (!leftValid && !rightValid) {
            return null;
        }
        const left = leftValid ? rawLeft : freshCondBool(tctx);
        const right = rightValid ? rawRight : freshCondBool(tctx);
        return condExpr.op === "and"
            ? tctx.ctx.And(left, right)
            : condExpr.op === "or"
                ? tctx.ctx.Or(left, right)
                : tctx.ctx.Implies(left, right);
    }

    if (condExpr.kind === "unop" && condExpr.op === "not") {
        const opErrStart = tctx.errors.length;
        const opParamStart = tctx.paramConstraints?.length ?? 0;
        const rawOp = translateBranchCondition(tctx, condExpr.operand, contractId, functionName);
        if (rawOp !== null && isBoolSort(rawOp)) {
            return tctx.ctx.Not(rawOp);
        }
        tctx.errors.length = opErrStart;
        if (tctx.paramConstraints) tctx.paramConstraints.length = opParamStart;
        return null;
    }

    const errStart = tctx.errors.length;
    const paramStart = tctx.paramConstraints?.length ?? 0;
    const raw = translateExpr(tctx, condExpr, contractId, functionName);
    if (raw !== null && isBoolSort(raw)) {
        return raw;
    }
    tctx.errors.length = errStart;
    if (tctx.paramConstraints) tctx.paramConstraints.length = paramStart;
    return null;
}

/**
 * Promote an Int-sorted SMT expression to Real sort cleanly across both Z3
 * (`ctx.ToReal`) and the built-in solver (`expr.add(Real.val(0))`).
 * Already-Real expressions are returned unchanged.
 */
export function toRealExpr(tctx: TranslationContext, smtExpr: any): any {
    if (smtExpr.sort?.name?.() === "Real") return smtExpr;
    const maybeToReal = (tctx.ctx as { ToReal?: (e: any) => any }).ToReal;
    if (typeof maybeToReal === "function") {
        return maybeToReal.call(tctx.ctx, smtExpr);
    }
    return smtExpr.add(tctx.ctx.Real.val(0));
}

function addPatternShadowedNames(shadowed: Set<string>, pattern: Pattern): Set<string> {
    if (pattern.kind === "binding") {
        const next = new Set(shadowed);
        next.add(pattern.name);
        return next;
    }
    if (pattern.kind === "constructor" && pattern.fields.length > 0) {
        let next = shadowed;
        for (const f of pattern.fields) {
            next = addPatternShadowedNames(next, f);
        }
        return next;
    }
    return shadowed;
}

/**
 * Instantiate a RecordDef invariant expression by replacing each bare field
 * identifier matching `fieldNames` with a field access `target.<field>`,
 * respecting lexical shadowing (`let`, `match`, `lambda`, `forall`, `exists`).
 */
function substituteRecordFields(
    expr: Expression,
    target: Expression,
    fieldNames: Set<string>,
    shadowed: Set<string>,
): Expression {
    const sub = (e: Expression, s: Set<string> = shadowed): Expression =>
        substituteRecordFields(e, target, fieldNames, s);

    const subList = (list: Expression[], initialShadowed: Set<string>): Expression[] => {
        let curShadow = initialShadowed;
        return list.map(item => {
            const transformed = sub(item, curShadow);
            if (item.kind === "let") {
                curShadow = new Set(curShadow);
                curShadow.add(item.name);
            }
            return transformed;
        });
    };

    switch (expr.kind) {
        case "ident":
            if (fieldNames.has(expr.name) && !shadowed.has(expr.name)) {
                return {
                    kind: "access",
                    id: `synth-recinv-${expr.id}`,
                    target,
                    field: expr.name,
                };
            }
            return expr;
        case "literal":
            return expr;
        case "binop":
            return { ...expr, left: sub(expr.left), right: sub(expr.right) };
        case "unop":
            return { ...expr, operand: sub(expr.operand) };
        case "access":
            return { ...expr, target: sub(expr.target) };
        case "call":
            return {
                ...expr,
                fn: expr.fn.kind === "ident" ? expr.fn : sub(expr.fn),
                args: expr.args.map(a => sub(a)),
            };
        case "if":
            return {
                ...expr,
                condition: sub(expr.condition),
                then: subList(expr.then, shadowed),
                ...(expr.else ? { else: subList(expr.else, shadowed) } : {}),
            };
        case "let":
            return { ...expr, value: sub(expr.value) };
        case "block":
            return { ...expr, body: subList(expr.body, shadowed) };
        case "match":
            return {
                ...expr,
                target: sub(expr.target),
                arms: expr.arms.map(arm => ({
                    ...arm,
                    body: subList(arm.body, addPatternShadowedNames(shadowed, arm.pattern)),
                })),
            };
        case "lambda": {
            const nextShadow = new Set(shadowed);
            for (const p of expr.params) nextShadow.add(p.name);
            return { ...expr, body: subList(expr.body, nextShadow) };
        }
        case "forall":
        case "exists": {
            const nextShadow = new Set(shadowed);
            nextShadow.add(expr.variable);
            return {
                ...expr,
                range: { from: sub(expr.range.from), to: sub(expr.range.to) },
                body: sub(expr.body, nextShadow),
            };
        }
        case "array":
        case "tuple_expr":
            return { ...expr, elements: expr.elements.map(e => sub(e)) };
        case "record_expr":
        case "enum_constructor":
            return { ...expr, fields: expr.fields.map(f => ({ ...f, value: sub(f.value) })) };
        case "string_interp":
            return { ...expr, parts: expr.parts.map(p => sub(p)) };
        case "tool_call":
            return {
                ...expr,
                args: expr.args.map(a => ({ ...a, value: sub(a.value) })),
                ...(expr.fallback ? { fallback: sub(expr.fallback) } : {}),
            };
    }
}

/**
 * Instantiate and assume `recDef.invariants` as SMT axioms for an already-valid
 * record instance bound at `varName` (parameter, `array_get`, function return,
 * or nested record field). Untranslatable invariants are soundly skipped.
 */
export function assertRecordInvariants(
    tctx: TranslationContext,
    varName: string,
    recDef: RecordDef,
    contractId: string,
    functionName: string,
    outConstraints?: any[],
    targetExpr?: Expression,
    seenRecords: Set<string> = new Set(),
): void {
    const target: Expression = targetExpr ?? {
        kind: "ident",
        id: `synth-recinv-root-${varName}`,
        name: varName,
    };
    const guardKey = `${varName}:${recDef.name}:${seenRecords.size}`;
    if (!tctx.assertingRecordInvariants) tctx.assertingRecordInvariants = new Set();
    if (tctx.assertingRecordInvariants.has(guardKey) || seenRecords.has(recDef.name)) {
        return;
    }

    const constraintsTarget = outConstraints ?? (tctx.paramConstraints ??= []);
    const fieldNames = new Set(recDef.fields.map(f => f.name));
    const hasOwnInvariants = recDef.invariants !== undefined && recDef.invariants.length > 0;

    tctx.assertingRecordInvariants.add(guardKey);
    const nextSeen = new Set(seenRecords);
    nextSeen.add(recDef.name);

    const savedErrLen = tctx.errors.length;
    const savedInContract = tctx.inContractPredicate;
    tctx.inContractPredicate = true;

    try {
        if (hasOwnInvariants) {
            for (const inv of recDef.invariants!) {
                if (!inv.condition) continue;
                const beforeParamLen = tctx.paramConstraints?.length ?? 0;
                const instantiated = substituteRecordFields(inv.condition, target, fieldNames, new Set());
                const z3Inv = translateExpr(tctx, instantiated, inv.id || contractId, functionName);
                tctx.errors.length = savedErrLen;
                if (
                    outConstraints &&
                    outConstraints !== tctx.paramConstraints &&
                    tctx.paramConstraints &&
                    tctx.paramConstraints.length > beforeParamLen
                ) {
                    outConstraints.push(...tctx.paramConstraints.slice(beforeParamLen));
                    tctx.paramConstraints.length = beforeParamLen;
                }
                if (z3Inv !== null && isBoolSort(z3Inv)) {
                    constraintsTarget.push(z3Inv);
                }
            }
        }

        // Recursively assume invariants of nested record-typed fields
        if (tctx.module) {
            for (const fieldDef of recDef.fields) {
                const ft = resolveParamType(fieldDef.type, tctx.module);
                if (ft?.kind !== "named") continue;
                const nestedRec = findRecordDef(tctx.module, ft.name);
                if (!nestedRec || nextSeen.has(nestedRec.name)) continue;
                if (nestedRec.invariants && nestedRec.invariants.length > 0) {
                    const nestedTarget: Expression = {
                        kind: "access",
                        id: `synth-recinv-nested-${varName}-${fieldDef.name}`,
                        target,
                        field: fieldDef.name,
                    };
                    assertRecordInvariants(
                        tctx,
                        `${varName}.${fieldDef.name}`,
                        nestedRec,
                        contractId,
                        functionName,
                        outConstraints,
                        nestedTarget,
                        nextSeen,
                    );
                }
            }
        }
    } finally {
        tctx.errors.length = savedErrLen;
        tctx.inContractPredicate = savedInContract;
        tctx.assertingRecordInvariants.delete(guardKey);
    }
}

/** Find the unique EnumDef containing a unit variant name, if unambiguous. */
export function findUniqueEnumForVariant(
    module: EdictModule | undefined,
    variantName: string,
): EnumDef | undefined {
    if (!module) return undefined;
    const matches = module.definitions.filter(
        (d): d is EnumDef =>
            d.kind === "enum" &&
            d.variants.some(v => v.name === variantName && v.fields.length === 0),
    );
    return matches.length === 1 ? matches[0] : undefined;
}

/** Unwrap top-level TypeDef aliases with cycle protection. */
export function resolveParamType(
    type: TypeExpr | undefined,
    module: EdictModule | undefined,
    seen = new Set<string>(),
): TypeExpr | undefined {
    if (!type) return undefined;
    if (type.kind === "named" && module && !seen.has(type.name)) {
        const alias = module.definitions.find(
            (d): d is TypeDef => d.kind === "type" && d.name === type.name,
        );
        if (alias) {
            const nextSeen = new Set(seen);
            nextSeen.add(type.name);
            return resolveParamType(alias.definition, module, nextSeen);
        }
    }
    return type;
}

// ---------------------------------------------------------------------------
// Parameter → Z3 Variable creation
// ---------------------------------------------------------------------------

/**
 * Create Z3 variables for each function parameter based on Param.type.
 * - Scalar params (Int, Int64, Float, Bool) always get Z3 variables.
 * - Enum params (named resolving to a unit EnumDef in tctx.module) get a bounded Int
 *   variable (0 <= v < variants.length) with bounds added to tctx.paramConstraints.
 * - String params get a non-negative Int variable `__str_len_<name> >= 0` for
 *   `string_length(s)` while leaving raw string operations unmodeled.
 * - Array params get a non-negative Int variable `__arr_len_<name> >= 0` for
 *   `array_length(a)` while leaving raw element operations unmodeled.
 * - Other unsupported params (Record, payload Enum, etc.) are left uninterpreted and
 *   recorded in tctx.unsupportedParams rather than aborting other params.
 *
 * Returns true iff every parameter is fully modeled as a scalar or unit enum.
 */
export function createParamVariables(
    tctx: TranslationContext,
    params: Param[],
): boolean {
    let allSupported = true;
    const { ctx } = tctx;

    if (!tctx.paramConstraints) tctx.paramConstraints = [];
    if (!tctx.stringParams) tctx.stringParams = new Set();
    if (!tctx.arrayParams) tctx.arrayParams = new Set();
    if (!tctx.bytesParams) tctx.bytesParams = new Set();
    if (!tctx.unsupportedParams) tctx.unsupportedParams = new Set();
    if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
    if (!tctx.recordVarTypes) tctx.recordVarTypes = new Map();
    if (!tctx.recordVarSmtPrefix) tctx.recordVarSmtPrefix = new Map();
    if (!tctx.arrayElementTypes) tctx.arrayElementTypes = new Map();

    for (const p of params) {
        const resolvedType = resolveParamType(p.type, tctx.module);
        if (!resolvedType) {
            tctx.unsupportedParams.add(p.name);
            allSupported = false;
            continue;
        }

        if (resolvedType.kind === "basic") {
            switch (resolvedType.name) {
                case "Int":
                case "Int64":
                    tctx.variables.set(p.name, ctx.Int.const(p.name));
                    break;
                case "Float":
                    tctx.variables.set(p.name, ctx.Real.const(p.name));
                    break;
                case "Bool":
                    tctx.variables.set(p.name, ctx.Bool.const(p.name));
                    break;
                case "String": {
                    const lenVar = ctx.Int.const(`__str_len_${p.name}`);
                    const byteLenVar = ctx.Int.const(`__str_byte_len_${p.name}`);
                    tctx.variables.set(`__str_len_${p.name}`, lenVar);
                    tctx.variables.set(`__str_byte_len_${p.name}`, byteLenVar);
                    tctx.paramConstraints.push(
                        lenVar.ge(ctx.Int.val(0)),
                        byteLenVar.ge(ctx.Int.val(0)),
                        lenVar.le(byteLenVar),
                        byteLenVar.le(lenVar.mul(ctx.Int.val(4))),
                    );
                    tctx.stringParams.add(p.name);
                    allSupported = false;
                    break;
                }
                case "Bytes": {
                    const lenVar = ctx.Int.const(`__bytes_len_${p.name}`);
                    tctx.variables.set(`__bytes_len_${p.name}`, lenVar);
                    tctx.paramConstraints.push(lenVar.ge(ctx.Int.val(0)));
                    tctx.bytesParams.add(p.name);
                    allSupported = false;
                    break;
                }
                default:
                    tctx.unsupportedParams.add(p.name);
                    allSupported = false;
            }
        } else if (resolvedType.kind === "array") {
            const lenVar = ctx.Int.const(`__arr_len_${p.name}`);
            tctx.variables.set(`__arr_len_${p.name}`, lenVar);
            tctx.paramConstraints.push(lenVar.ge(ctx.Int.val(0)));
            tctx.arrayParams.add(p.name);
            tctx.arrayElementTypes.set(p.name, resolvedType.element);
            allSupported = false;
        } else if (resolvedType.kind === "named") {
            const enumDef = findEnumDef(tctx.module, resolvedType.name);
            const isUnitEnum =
                enumDef !== undefined &&
                enumDef.variants.length > 0 &&
                enumDef.variants.every(variant => variant.fields.length === 0);
            if (isUnitEnum) {
                const v = ctx.Int.const(p.name);
                tctx.variables.set(p.name, v);
                tctx.enumVarTypes.set(p.name, enumDef);
                tctx.paramConstraints.push(
                    v.ge(ctx.Int.val(0)),
                    v.lt(ctx.Int.val(enumDef.variants.length)),
                );
            } else {
                const recDef = findRecordDef(tctx.module, resolvedType.name);
                if (recDef) {
                    tctx.recordVarTypes.set(p.name, recDef);
                    assertRecordInvariants(
                        tctx,
                        p.name,
                        recDef,
                        "record_invariant_axiom",
                        p.name,
                        tctx.paramConstraints,
                    );
                }
                tctx.unsupportedParams.add(p.name);
                allSupported = false;
            }
        } else {
            tctx.unsupportedParams.add(p.name);
            allSupported = false;
        }
    }

    return allSupported;
}

// ---------------------------------------------------------------------------
// Expression translation
// ---------------------------------------------------------------------------

/**
 * Translate an Edict Expression to a Z3 expression.
 * Returns null for unsupported expression kinds (pushes TranslationError).
 */
export function translateExpr(
    tctx: TranslationContext,
    expr: Expression,
    contractId: string,
    functionName: string,
): any | null {
    switch (expr.kind) {
        case "literal":
            return translateLiteral(tctx, expr.value, contractId, functionName, expr.type);

        case "ident":
            return translateIdent(tctx, expr.name, contractId, functionName);

        case "binop":
            return translateBinop(tctx, expr, contractId, functionName);

        case "unop":
            return translateUnop(tctx, expr, contractId, functionName);

        case "access":
            return translateAccess(tctx, expr, contractId, functionName);

        case "if":
            return translateIf(tctx, expr, contractId, functionName);

        case "let":
            return translateLet(tctx, expr, contractId, functionName);

        case "match":
            return translateMatch(tctx, expr, contractId, functionName);

        case "call":
            return translateCall(tctx, expr, contractId, functionName);

        case "block":
            return translateBlock(tctx, expr, contractId, functionName);

        case "enum_constructor":
            return translateEnumConstructor(tctx, expr, contractId, functionName);

        case "forall":
        case "exists":
            return translateQuantifier(tctx, expr, contractId, functionName);

        default:
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: expr.kind });
            return null;
    }
}

// ---------------------------------------------------------------------------
// Literal
// ---------------------------------------------------------------------------

function translateLiteral(
    tctx: TranslationContext,
    value: number | string | boolean,
    contractId: string,
    functionName: string,
    declaredType?: TypeExpr,
): any | null {
    const { ctx } = tctx;
    const resolvedType = resolveParamType(declaredType, tctx.module);

    if (typeof value === "boolean") {
        return ctx.Bool.val(value);
    }
    if (typeof value === "number") {
        if (resolvedType?.kind === "basic" && resolvedType.name === "Float") {
            return ctx.Real.val(value);
        }
        if (resolvedType?.kind === "basic" && resolvedType.name === "Int64") {
            if (Number.isSafeInteger(value)) {
                return ctx.Int.val(value);
            }
            if (Number.isInteger(value) && ctx.ForAll !== undefined) {
                return (ctx.Int.val as (v: number | string) => any)(Math.trunc(value).toString());
            }
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "literal:int64_overflow" });
            return null;
        }
        if (Number.isInteger(value)) {
            return ctx.Int.val(value);
        }
        return ctx.Real.val(value);
    }
    if (typeof value === "string" && resolvedType?.kind === "basic" && resolvedType.name === "Int64") {
        const trimmed = value.trim();
        if (/^-?\d+$/.test(trimmed)) {
            const big = BigInt(trimmed);
            if (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) {
                return ctx.Int.val(Number(big));
            }
            // Arbitrary-precision integer string: Z3 supports decimal strings directly;
            // Tier 1 built-in solver falls back to Tier 2 Z3 via untranslated error.
            if (ctx.ForAll !== undefined) {
                return (ctx.Int.val as (v: number | string) => any)(trimmed);
            }
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "literal:int64_large" });
            return null;
        }
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "literal:int64_invalid" });
        return null;
    }
    // string literals not supported in Z3
    tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "literal:string" });
    return null;
}

// ---------------------------------------------------------------------------
// Identifier
// ---------------------------------------------------------------------------

function translateIdent(
    tctx: TranslationContext,
    name: string,
    contractId: string,
    functionName: string,
): any | null {
    const v = tctx.variables.get(name);
    if (v !== undefined) return v;

    // Track whether this missing identifier is an unsupported/string/array/bytes parameter or record binding
    const isUnsupportedParam =
        tctx.unsupportedParams?.has(name) ||
        tctx.stringParams?.has(name) ||
        tctx.arrayParams?.has(name) ||
        tctx.bytesParams?.has(name) ||
        tctx.recordVarTypes?.has(name);
    tctx.errors.push({
        contractId,
        functionName,
        unsupportedNodeKind: `ident:${name}`,
        ...(isUnsupportedParam ? { unsupportedParam: name } : {}),
    });
    return null;
}

// ---------------------------------------------------------------------------
// Binary operation
// ---------------------------------------------------------------------------

function translateBinop(
    tctx: TranslationContext,
    expr: Expression & { kind: "binop" },
    contractId: string,
    functionName: string,
): any | null {
    const leftErrStart = tctx.errors.length;
    let left = translateExpr(tctx, expr.left, contractId, functionName);
    const leftErrEnd = tctx.errors.length;

    const rightErrStart = tctx.errors.length;
    let right = translateExpr(tctx, expr.right, contractId, functionName);
    const rightErrEnd = tctx.errors.length;

    // Sound over-approximation inside body expressions: if one side of `and`/`or`/`implies`
    // is unmodeled (e.g. String comparison) and the other is a valid Bool expression,
    // abstract the unmodeled side with a fresh Bool SMT variable so the modeled
    // constraint (e.g. `detail == "ready" && state_code > 0`) is preserved.
    if (!tctx.inContractPredicate && (expr.op === "and" || expr.op === "or" || expr.op === "implies")) {
        if (left === null && right !== null && isBoolSort(right)) {
            tctx.errors.splice(leftErrStart, leftErrEnd - leftErrStart);
            const seq = tctx.condCounter ?? 0;
            tctx.condCounter = seq + 1;
            markOverApprox(tctx);
            left = tctx.ctx.Bool.const(`__cond_${seq}`);
        } else if (right === null && left !== null && isBoolSort(left)) {
            tctx.errors.splice(rightErrStart, rightErrEnd - rightErrStart);
            const seq = tctx.condCounter ?? 0;
            tctx.condCounter = seq + 1;
            markOverApprox(tctx);
            right = tctx.ctx.Bool.const(`__cond_${seq}`);
        }
    }

    if (left === null || right === null) return null;

    const { ctx } = tctx;
    const leftIsBool = isBoolSort(left);
    const rightIsBool = isBoolSort(right);

    switch (expr.op) {
        // Arithmetic
        case "+":
        case "-":
        case "*":
        case "/":
        case "%": {
            if (leftIsBool || rightIsBool) {
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `binop:${expr.op}:non_numeric` });
                return null;
            }
            if (expr.op !== "%" && left.sort?.name?.() !== right.sort?.name?.()) {
                if (left.sort?.name?.() === "Real" || right.sort?.name?.() === "Real") {
                    left = toRealExpr(tctx, left);
                    right = toRealExpr(tctx, right);
                }
            }
            if (expr.op === "+") return left.add(right);
            if (expr.op === "-") return left.sub(right);
            if (expr.op === "*") return left.mul(right);
            if (expr.op === "/") return left.div(right);
            if (typeof left.mod !== "function") {
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "binop:%:non_int" });
                return null;
            }
            return left.mod(right);
        }

        // Comparison
        case "==":
        case "!=": {
            if (leftIsBool !== rightIsBool) {
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `binop:${expr.op}:sort_mismatch` });
                return null;
            }
            if (!leftIsBool && left.sort?.name?.() !== right.sort?.name?.()) {
                if (left.sort?.name?.() === "Real" || right.sort?.name?.() === "Real") {
                    left = toRealExpr(tctx, left);
                    right = toRealExpr(tctx, right);
                }
            }
            return expr.op === "==" ? left.eq(right) : left.neq(right);
        }
        case "<":
        case ">":
        case "<=":
        case ">=": {
            if (leftIsBool || rightIsBool) {
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `binop:${expr.op}:non_numeric` });
                return null;
            }
            if (left.sort?.name?.() !== right.sort?.name?.()) {
                if (left.sort?.name?.() === "Real" || right.sort?.name?.() === "Real") {
                    left = toRealExpr(tctx, left);
                    right = toRealExpr(tctx, right);
                }
            }
            if (expr.op === "<") return left.lt(right);
            if (expr.op === ">") return left.gt(right);
            if (expr.op === "<=") return left.le(right);
            return left.ge(right);
        }

        // Logical
        case "and":
        case "or":
        case "implies": {
            if (!leftIsBool || !rightIsBool) {
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `binop:${expr.op}:non_bool` });
                return null;
            }
            if (expr.op === "and") return ctx.And(left, right);
            if (expr.op === "or") return ctx.Or(left, right);
            return ctx.Implies(left, right);
        }

        default:
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `binop:${expr.op}` });
            return null;
    }
}

// ---------------------------------------------------------------------------
// Unary operation
// ---------------------------------------------------------------------------

function translateUnop(
    tctx: TranslationContext,
    expr: Expression & { kind: "unop" },
    contractId: string,
    functionName: string,
): any | null {
    const operand = translateExpr(tctx, expr.operand, contractId, functionName);
    if (operand === null) return null;

    switch (expr.op) {
        case "not":
            if (!isBoolSort(operand)) {
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "unop:not:non_bool" });
                return null;
            }
            return tctx.ctx.Not(operand);
        case "-":
            if (isBoolSort(operand) || typeof operand.neg !== "function") {
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "unop:-:non_numeric" });
                return null;
            }
            return operand.neg();
        default:
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `unop:${expr.op}` });
            return null;
    }
}

// ---------------------------------------------------------------------------
// Field access (typed via RecordDef when known; falls back to Int for untyped)
// ---------------------------------------------------------------------------

interface ResolvedAccess {
    rootName: string;
    varName: string;
    smtName: string;
    fieldType?: TypeExpr;
    /** Underlying parameter name when rooted at an `array_get(param, idx)` call */
    sourceParam?: string;
}

/** Resolved canonical SMT record handle for `array_get(arr, idx)` on an `Array<Record>`. */
export interface ResolvedArrayGetRecord {
    rootName: string;
    smtPrefix: string;
    recDef: RecordDef;
    sourceParam?: string;
}

/**
 * Pure read-only check: if `expr` is `array_get(arr, idx)` whose array element
 * type resolves to a `RecordDef`, return that `RecordDef` and any underlying
 * array/record parameter name; otherwise return `null`.
 *
 * @param tctx - Active translation context
 * @param expr - Call expression to inspect
 * @returns Matching `RecordDef` and optional source parameter name, or `null`
 */
export function resolveArrayGetRecordType(
    tctx: TranslationContext,
    expr: Expression & { kind: "call" },
): { recDef: RecordDef; sourceParam?: string } | null {
    if (expr.fn.kind !== "ident" || expr.fn.name !== "array_get" || expr.args.length !== 2) {
        return null;
    }
    const arrArg = expr.args[0]!;
    let elemType: TypeExpr | undefined;
    let sourceParam: string | undefined;

    if (arrArg.kind === "ident") {
        elemType = tctx.arrayElementTypes?.get(arrArg.name);
        if (tctx.arrayParams?.has(arrArg.name) || tctx.unsupportedParams?.has(arrArg.name)) {
            sourceParam = arrArg.name;
        }
    } else if (arrArg.kind === "access") {
        const resAcc = resolveAccessChain(tctx, arrArg, false);
        if (resAcc?.fieldType?.kind === "array") {
            elemType = resAcc.fieldType.element;
        }
        sourceParam = resAcc?.sourceParam ?? (resAcc && tctx.unsupportedParams?.has(resAcc.rootName) ? resAcc.rootName : undefined);
    } else {
        const inferred = resolveParamType(inferFallbackLetType(arrArg, tctx.module, tctx), tctx.module);
        if (inferred?.kind === "array") {
            elemType = inferred.element;
        }
    }

    const resolvedElem = resolveParamType(elemType, tctx.module);
    if (resolvedElem?.kind !== "named") return null;
    const recDef = findRecordDef(tctx.module, resolvedElem.name);
    if (!recDef) return null;
    return { recDef, ...(sourceParam ? { sourceParam } : {}) };
}

/**
 * Resolve `array_get(arr, idx)` on an `Array<Record>` to a canonical SMT record
 * instance (`__arr_get_<arrId>_<idxId>`), register its `RecordDef`, and ensure
 * its record invariants are asserted into `outConstraints` (or `tctx.paramConstraints`).
 *
 * Identical `(arr, idx)` expressions share the same SMT prefix so repeated field
 * reads, `let` bindings, `if` guards, and postconditions refer to the same element.
 *
 * @param tctx - Active translation context
 * @param expr - Call expression (`array_get(arr, idx)`)
 * @param outConstraints - Optional constraint sink instead of `tctx.paramConstraints`
 * @returns Canonical record handle, or `null` if not an `Array<Record>` read
 */
export function resolveArrayGetRecord(
    tctx: TranslationContext,
    expr: Expression & { kind: "call" },
    outConstraints?: any[],
): ResolvedArrayGetRecord | null {
    const info = resolveArrayGetRecordType(tctx, expr);
    if (!info) return null;
    const { recDef, sourceParam } = info;
    const arrArg = expr.args[0]!;
    const idxArg = expr.args[1]!;

    let arrId: string;
    if (arrArg.kind === "ident") {
        const lenVar = tctx.variables.get(`__arr_len_${arrArg.name}`);
        const lenStr = lenVar?.toString?.();
        if (typeof lenStr === "string" && lenStr.startsWith("__arr_len_")) {
            arrId = lenStr;
        } else {
            arrId = `arr_${arrArg.name}_${lenStr ?? "u"}`;
        }
    } else if (arrArg.kind === "access") {
        const resAcc = resolveAccessChain(tctx, arrArg, true);
        arrId = resAcc ? `acc_${resAcc.smtName}` : `arr_u_${(tctx.letCounter = (tctx.letCounter ?? 0) + 1)}`;
    } else {
        const seq = tctx.letCounter ?? 0;
        tctx.letCounter = seq + 1;
        arrId = `arr_e_${seq}`;
    }

    const errBefore = tctx.errors.length;
    const paramBefore = tctx.paramConstraints?.length ?? 0;
    const idxZ3 = translateExpr(tctx, idxArg, "array_get_idx", "array_get");
    tctx.errors.length = errBefore;
    let idxId: string;
    if (idxZ3 !== null) {
        idxId = idxZ3.toString();
        if (outConstraints && outConstraints !== tctx.paramConstraints && tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
            outConstraints.push(...tctx.paramConstraints.splice(paramBefore));
        }
    } else {
        if (tctx.paramConstraints) tctx.paramConstraints.length = paramBefore;
        const seq = tctx.letCounter ?? 0;
        tctx.letCounter = seq + 1;
        idxId = `idx_${seq}`;
    }

    const rootName = `__arr_get_${arrId}_${idxId}`;
    if (!tctx.recordVarTypes) tctx.recordVarTypes = new Map();
    if (!tctx.recordVarSmtPrefix) tctx.recordVarSmtPrefix = new Map();
    if (!tctx.arrayGetInvariants) tctx.arrayGetInvariants = new Map();

    tctx.recordVarTypes.set(rootName, recDef);
    tctx.recordVarSmtPrefix.set(rootName, rootName);

    let cachedInvs = tctx.arrayGetInvariants.get(rootName);
    if (!cachedInvs) {
        cachedInvs = [];
        assertRecordInvariants(
            tctx,
            rootName,
            recDef,
            "record_invariant_axiom",
            rootName,
            cachedInvs,
        );
        tctx.arrayGetInvariants.set(rootName, cachedInvs);
    }

    const target = outConstraints ?? (tctx.paramConstraints ??= []);
    for (const inv of cachedInvs) {
        if (!target.includes(inv)) {
            target.push(inv);
        }
    }

    return {
        rootName,
        smtPrefix: rootName,
        recDef,
        ...(sourceParam ? { sourceParam } : {}),
    };
}

/**
 * Resolve a field access chain (`r.f`, `r.a.b`, or `array_get(xs, i).f`) to a
 * canonical variable name and its declared Edict field type (if the root
 * variable's RecordDef is known).
 */
function resolveAccessChain(
    tctx: TranslationContext,
    expr: Expression & { kind: "access" },
    ensureInvariants: boolean = true,
): ResolvedAccess | null {
    const parts: string[] = [expr.field];
    let cur: Expression = expr.target;
    while (cur.kind === "access") {
        parts.unshift(cur.field);
        cur = cur.target;
    }

    let rootName: string;
    let smtPrefix: string;
    let recDef: RecordDef | undefined;
    let sourceParam: string | undefined;

    if (cur.kind === "ident") {
        rootName = cur.name;
        smtPrefix = tctx.recordVarSmtPrefix?.get(rootName) ?? rootName;
        recDef = tctx.recordVarTypes?.get(rootName);
    } else if (cur.kind === "call") {
        if (ensureInvariants) {
            const arrRec = resolveArrayGetRecord(tctx, cur);
            if (!arrRec) return null;
            rootName = arrRec.rootName;
            smtPrefix = arrRec.smtPrefix;
            recDef = arrRec.recDef;
            sourceParam = arrRec.sourceParam;
        } else {
            const arrRecInfo = resolveArrayGetRecordType(tctx, cur);
            if (!arrRecInfo) return null;
            rootName = "__arr_get_ro";
            smtPrefix = "__arr_get_ro";
            recDef = arrRecInfo.recDef;
            sourceParam = arrRecInfo.sourceParam;
        }
    } else {
        return null;
    }

    const suffix = parts.join(".");
    const varName = `${rootName}.${suffix}`;
    const smtName = `${smtPrefix}.${suffix}`;
    let fieldType: TypeExpr | undefined;

    for (let i = 0; i < parts.length; i++) {
        if (!recDef) {
            fieldType = undefined;
            break;
        }
        const fieldDef = recDef.fields.find(f => f.name === parts[i]);
        if (!fieldDef) {
            fieldType = undefined;
            break;
        }
        fieldType = resolveParamType(fieldDef.type, tctx.module);
        if (i < parts.length - 1) {
            recDef = fieldType?.kind === "named" ? findRecordDef(tctx.module, fieldType.name) : undefined;
        }
    }

    return { rootName, varName, smtName, fieldType, ...(sourceParam ? { sourceParam } : {}) };
}

function getOrCreateFieldLengthVar(
    tctx: TranslationContext,
    prefix: "__str_len_" | "__str_byte_len_" | "__arr_len_" | "__bytes_len_",
    varName: string,
    smtName: string = varName,
): any {
    const key = `${prefix}${varName}`;
    let lenVar = tctx.variables.get(key);
    if (!lenVar) {
        const { ctx } = tctx;
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        if (prefix === "__str_len_" || prefix === "__str_byte_len_") {
            let charLen = tctx.variables.get(`__str_len_${varName}`);
            let byteLen = tctx.variables.get(`__str_byte_len_${varName}`);
            const hadChar = charLen !== undefined;
            const hadByte = byteLen !== undefined;
            if (!charLen) {
                charLen = ctx.Int.const(`__str_len_${smtName}`);
                tctx.variables.set(`__str_len_${varName}`, charLen);
                tctx.paramConstraints.push(charLen.ge(ctx.Int.val(0)));
            }
            if (!byteLen) {
                byteLen = ctx.Int.const(`__str_byte_len_${smtName}`);
                tctx.variables.set(`__str_byte_len_${varName}`, byteLen);
                tctx.paramConstraints.push(byteLen.ge(ctx.Int.val(0)));
            }
            if (!hadChar || !hadByte) {
                tctx.paramConstraints.push(
                    charLen.le(byteLen),
                    byteLen.le(charLen.mul(ctx.Int.val(4))),
                );
            }
            return prefix === "__str_len_" ? charLen : byteLen;
        }
        lenVar = ctx.Int.const(`${prefix}${smtName}`);
        tctx.variables.set(key, lenVar);
        tctx.paramConstraints.push(lenVar.ge(ctx.Int.val(0)));
    }
    return lenVar;
}

function translateAccess(
    tctx: TranslationContext,
    expr: Expression & { kind: "access" },
    contractId: string,
    functionName: string,
): any | null {
    const resolved = resolveAccessChain(tctx, expr);
    if (!resolved) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "access:complex_target" });
        return null;
    }

    const { rootName, varName, smtName, fieldType, sourceParam } = resolved;

    // Reuse if already created (e.g. from record_expr let binding or earlier access)
    const existing = tctx.variables.get(varName);
    if (existing !== undefined) return existing;

    const { ctx } = tctx;
    const blamedParam = sourceParam ?? (tctx.unsupportedParams?.has(rootName) ? rootName : undefined);
    const rootIsUnsupported = blamedParam !== undefined || rootName === "result";

    if (fieldType) {
        if (fieldType.kind === "basic") {
            switch (fieldType.name) {
                case "Bool": {
                    const v = ctx.Bool.const(smtName);
                    tctx.variables.set(varName, v);
                    return v;
                }
                case "Float": {
                    const v = ctx.Real.const(smtName);
                    tctx.variables.set(varName, v);
                    return v;
                }
                case "Int":
                case "Int64": {
                    const v = ctx.Int.const(smtName);
                    tctx.variables.set(varName, v);
                    return v;
                }
                case "String": {
                    getOrCreateFieldLengthVar(tctx, "__str_len_", varName, smtName);
                    getOrCreateFieldLengthVar(tctx, "__str_byte_len_", varName, smtName);
                    tctx.errors.push({
                        contractId,
                        functionName,
                        unsupportedNodeKind: "access:string_field",
                        ...(rootIsUnsupported ? { unsupportedParam: blamedParam ?? rootName } : {}),
                    });
                    return null;
                }
                case "Bytes": {
                    getOrCreateFieldLengthVar(tctx, "__bytes_len_", varName, smtName);
                    tctx.errors.push({
                        contractId,
                        functionName,
                        unsupportedNodeKind: "access:bytes_field",
                        ...(rootIsUnsupported ? { unsupportedParam: blamedParam ?? rootName } : {}),
                    });
                    return null;
                }
                default:
                    tctx.errors.push({
                        contractId,
                        functionName,
                        unsupportedNodeKind: `access:unsupported_field:${String((fieldType as { name?: string }).name ?? "unknown")}`,
                        ...(rootIsUnsupported ? { unsupportedParam: blamedParam ?? rootName } : {}),
                    });
                    return null;
            }
        }
        if (fieldType.kind === "array") {
            getOrCreateFieldLengthVar(tctx, "__arr_len_", varName, smtName);
            tctx.errors.push({
                contractId,
                functionName,
                unsupportedNodeKind: "access:array_field",
                ...(rootIsUnsupported ? { unsupportedParam: blamedParam ?? rootName } : {}),
            });
            return null;
        }
        if (fieldType.kind === "named") {
            const enumDef = findEnumDef(tctx.module, fieldType.name);
            if (isUnitEnumDef(enumDef)) {
                const v = ctx.Int.const(smtName);
                tctx.variables.set(varName, v);
                if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                tctx.enumVarTypes.set(varName, enumDef);
                if (!tctx.paramConstraints) tctx.paramConstraints = [];
                tctx.paramConstraints.push(
                    v.ge(ctx.Int.val(0)),
                    v.lt(ctx.Int.val(enumDef.variants.length)),
                );
                return v;
            }
            tctx.errors.push({
                contractId,
                functionName,
                unsupportedNodeKind: `access:unsupported_field:${fieldType.name}`,
                ...(rootIsUnsupported ? { unsupportedParam: blamedParam ?? rootName } : {}),
            });
            return null;
        }
        tctx.errors.push({
            contractId,
            functionName,
            unsupportedNodeKind: `access:unsupported_field:${fieldType.kind}`,
            ...(rootIsUnsupported ? { unsupportedParam: blamedParam ?? rootName } : {}),
        });
        return null;
    }

    // Fallback when target record type is unknown (e.g., unit tests without module)
    const v = ctx.Int.const(smtName);
    tctx.variables.set(varName, v);
    return v;
}

// ---------------------------------------------------------------------------
// Expression list & Let-binding helpers (shared across verify & record-invariants)
// ---------------------------------------------------------------------------

export interface LetBindingInput {
    name: string;
    type?: TypeExpr;
    value: Expression;
    /** When true, only shadows/clears any prior binding of `name` (e.g. match constructor pattern vars). */
    shadowOnly?: boolean;
}

function isUnitEnumDef(enumDef: EnumDef | undefined): enumDef is EnumDef {
    return (
        enumDef !== undefined &&
        enumDef.variants.length > 0 &&
        enumDef.variants.every(v => v.fields.length === 0)
    );
}

/**
 * Best-effort static type inference for an unmodeled `let` initializer when
 * `letExpr.type` is omitted. Only returns concrete Edict types directly derivable
 * from the AST or module/builtin signatures.
 */
function inferFallbackLetType(
    expr: Expression,
    module: EdictModule | undefined,
    tctx?: TranslationContext,
): TypeExpr | undefined {
    switch (expr.kind) {
        case "literal":
            if (expr.type) return expr.type;
            if (typeof expr.value === "boolean") return { kind: "basic", name: "Bool" };
            if (typeof expr.value === "string") return { kind: "basic", name: "String" };
            if (typeof expr.value === "number") {
                return Number.isInteger(expr.value)
                    ? { kind: "basic", name: "Int" }
                    : { kind: "basic", name: "Float" };
            }
            return undefined;
        case "ident": {
            const recDef = tctx?.recordVarTypes?.get(expr.name);
            if (recDef) return { kind: "named", name: recDef.name };
            const enumDef = tctx?.enumVarTypes?.get(expr.name);
            if (enumDef) return { kind: "named", name: enumDef.name };
            const arrElem = tctx?.arrayElementTypes?.get(expr.name);
            if (arrElem) return { kind: "array", element: arrElem };
            if (tctx?.bytesParams?.has(expr.name) || tctx?.variables.has(`__bytes_len_${expr.name}`)) {
                return { kind: "basic", name: "Bytes" };
            }
            return undefined;
        }
        case "access": {
            if (!tctx) return undefined;
            return resolveAccessChain(tctx, expr, false)?.fieldType;
        }
        case "record_expr":
            return { kind: "named", name: expr.name };
        case "array": {
            const first = expr.elements[0];
            if (!first) return undefined;
            const elemType = inferFallbackLetType(first, module, tctx);
            return elemType ? { kind: "array", element: elemType } : undefined;
        }
        case "binop":
            if (
                expr.op === "==" ||
                expr.op === "!=" ||
                expr.op === "<" ||
                expr.op === ">" ||
                expr.op === "<=" ||
                expr.op === ">=" ||
                expr.op === "and" ||
                expr.op === "or" ||
                expr.op === "implies"
            ) {
                return { kind: "basic", name: "Bool" };
            }
            return undefined;
        case "unop":
            if (expr.op === "not") return { kind: "basic", name: "Bool" };
            if (expr.op === "-") return inferFallbackLetType(expr.operand, module, tctx);
            return undefined;
        case "enum_constructor":
            return { kind: "named", name: expr.enumName };
        case "call": {
            if (expr.fn.kind !== "ident") return undefined;
            const fnName = expr.fn.name;
            if (fnName === "array_get" && expr.args.length >= 1) {
                const arrArg = expr.args[0]!;
                if (arrArg.kind === "ident") {
                    const elemType = tctx?.arrayElementTypes?.get(arrArg.name);
                    if (elemType) return elemType;
                } else if (arrArg.kind === "access" && tctx) {
                    const fieldType = resolveAccessChain(tctx, arrArg, false)?.fieldType;
                    if (fieldType?.kind === "array") return fieldType.element;
                } else if (arrArg.kind === "array" && arrArg.elements.length > 0) {
                    const elemType = inferFallbackLetType(arrArg.elements[0]!, module, tctx);
                    if (elemType) return elemType;
                } else {
                    const arrType = resolveParamType(inferFallbackLetType(arrArg, module, tctx), module);
                    if (arrType?.kind === "array") return arrType.element;
                }
            }
            if (
                (fnName === "array_slice" ||
                    fnName === "array_reverse" ||
                    fnName === "array_concat" ||
                    fnName === "array_push" ||
                    fnName === "array_pop" ||
                    fnName === "array_set" ||
                    fnName === "array_sort" ||
                    fnName === "array_sortBy" ||
                    fnName === "array_filter") &&
                expr.args.length >= 1
            ) {
                const arrType = resolveParamType(inferFallbackLetType(expr.args[0]!, module, tctx), module);
                if (arrType?.kind === "array") return arrType;
            }
            if (fnName === "unwrapOk" && expr.args.length >= 1) {
                const resType = resolveParamType(inferFallbackLetType(expr.args[0]!, module, tctx), module);
                if (resType?.kind === "result") return resType.ok;
            }
            if (fnName === "unwrapErr" && expr.args.length >= 1) {
                const resType = resolveParamType(inferFallbackLetType(expr.args[0]!, module, tctx), module);
                if (resType?.kind === "result") return resType.err;
            }
            if (fnName === "unwrapOkOr" && expr.args.length >= 2) {
                const resType = resolveParamType(inferFallbackLetType(expr.args[0]!, module, tctx), module);
                if (resType?.kind === "result") return resType.ok;
                return inferFallbackLetType(expr.args[1]!, module, tctx);
            }
            if (fnName === "unwrapErrOr" && expr.args.length >= 2) {
                const resType = resolveParamType(inferFallbackLetType(expr.args[0]!, module, tctx), module);
                if (resType?.kind === "result") return resType.err;
                return inferFallbackLetType(expr.args[1]!, module, tctx);
            }
            if (fnName === "unwrap" && expr.args.length >= 1) {
                const optType = resolveParamType(inferFallbackLetType(expr.args[0]!, module, tctx), module);
                if (optType?.kind === "option") return optType.inner;
            }
            if (fnName === "unwrapOr" && expr.args.length >= 2) {
                const optType = resolveParamType(inferFallbackLetType(expr.args[0]!, module, tctx), module);
                if (optType?.kind === "option") return optType.inner;
                return inferFallbackLetType(expr.args[1]!, module, tctx);
            }
            if (module) {
                const fnDef = module.definitions.find(
                    (d): d is FunctionDef => d.kind === "fn" && d.name === fnName,
                );
                if (fnDef?.returnType) return fnDef.returnType;
            }
            if (
                fnName === "bytes_u16_le_at" ||
                fnName === "bytes_u32_le_at" ||
                fnName === "bytes_u16_be_at" ||
                fnName === "bytes_u32_be_at"
            ) {
                return { kind: "basic", name: "Int" };
            }
            if (
                fnName === "hmac_sha256_prepare" ||
                fnName === "hmac_sha256_sign" ||
                fnName === "hmac_sha256_sign_str" ||
                fnName === "hmac_bytes_raw"
            ) {
                return { kind: "basic", name: "Bytes" };
            }
            const builtin = BUILTIN_FUNCTIONS.get(fnName);
            if (builtin && builtin.type.returnType.kind !== "type_var") {
                return builtin.type.returnType;
            }
            return undefined;
        }
        case "if": {
            const thenLast = expr.then[expr.then.length - 1];
            const t = thenLast ? inferFallbackLetType(thenLast, module, tctx) : undefined;
            if (t) return t;
            const elseLast = expr.else?.[expr.else.length - 1];
            return elseLast ? inferFallbackLetType(elseLast, module, tctx) : undefined;
        }
        case "block": {
            const last = expr.body[expr.body.length - 1];
            return last ? inferFallbackLetType(last, module, tctx) : undefined;
        }
        case "match": {
            for (const arm of expr.arms) {
                const last = arm.body[arm.body.length - 1];
                const t = last ? inferFallbackLetType(last, module, tctx) : undefined;
                if (t) return t;
            }
            return undefined;
        }
        default:
            return undefined;
    }
}

function getModuleFnMap(module: EdictModule, tctx?: TranslationContext): Map<string, FunctionDef> {
    if (tctx?.fnMap) return tctx.fnMap;
    const fnMap = new Map<string, FunctionDef>();
    for (const def of module.definitions) {
        if (def.kind === "fn") fnMap.set(def.name, def);
    }
    if (tctx) tctx.fnMap = fnMap;
    return fnMap;
}

function getDirectCallees(
    fnName: string,
    fnMap: Map<string, FunctionDef>,
    callGraph: Map<string, Set<string>>,
): Set<string> {
    const cached = callGraph.get(fnName);
    if (cached) return cached;
    const callees = new Set<string>();
    const fnDef = fnMap.get(fnName);
    if (fnDef) {
        for (const expr of fnDef.body) {
            walkExpression(expr, {
                enter(node) {
                    if (node.kind === "call" && node.fn.kind === "ident" && fnMap.has(node.fn.name)) {
                        callees.add(node.fn.name);
                    }
                },
            });
        }
    }
    callGraph.set(fnName, callees);
    return callees;
}

/**
 * Check whether `startFn` can transitively call `targetFn` within `module`
 * in zero or more steps (`startFn === targetFn` returns `true`).
 * Used to guard modular callee postcondition assumptions against direct or
 * mutual circular self-proofs.
 */
function calleeCanReach(
    module: EdictModule,
    startFn: string,
    targetFn: string,
    tctx?: TranslationContext,
): boolean {
    if (startFn === targetFn) return true;
    const fnMap = getModuleFnMap(module, tctx);
    const callGraph = tctx ? (tctx.callGraph ??= new Map()) : new Map<string, Set<string>>();

    const visited = new Set<string>([startFn]);
    const queue: string[] = [startFn];

    while (queue.length > 0) {
        const curName = queue.shift()!;
        const callees = getDirectCallees(curName, fnMap, callGraph);
        for (const next of callees) {
            if (next === targetFn) return true;
            if (!visited.has(next)) {
                visited.add(next);
                queue.push(next);
            }
        }
    }

    return false;
}

/**
 * Check whether `fnName` can reach itself in one or more call steps within `module`.
 */
function isFunctionSelfRecursive(
    module: EdictModule,
    fnName: string,
    tctx?: TranslationContext,
): boolean {
    const fnMap = getModuleFnMap(module, tctx);
    const callGraph = tctx ? (tctx.callGraph ??= new Map()) : new Map<string, Set<string>>();
    const direct = getDirectCallees(fnName, fnMap, callGraph);
    if (direct.has(fnName)) return true;

    const visited = new Set<string>();
    const queue: string[] = [];
    for (const next of direct) {
        visited.add(next);
        queue.push(next);
    }
    while (queue.length > 0) {
        const cur = queue.shift()!;
        const callees = getDirectCallees(cur, fnMap, callGraph);
        for (const next of callees) {
            if (next === fnName) return true;
            if (!visited.has(next)) {
                visited.add(next);
                queue.push(next);
            }
        }
    }
    return false;
}

/**
 * Sound modular contract reasoning: when a `let` binding calls a user function
 * whose body could not be inlined (e.g., string operations, non-pure, recursion
 * depth), translate the callee's preconditions and postconditions in terms of
 * the caller's translated arguments and `result = freshVar`, and assert
 * `calleePres => calleePost` (or `calleePost` when there are no preconditions).
 */
function assertCalleePostconditions(
    callerTctx: TranslationContext,
    callExpr: Expression & { kind: "call" },
    freshVar: any,
    freshEnumDef: EnumDef | undefined,
    contractId: string,
    enclosingFnName: string,
    constraintsTarget: any[],
    allowInductiveSelf: boolean = false,
): void {
    const module = callerTctx.module;
    if (!module || callExpr.fn.kind !== "ident") return;

    const calleeName = callExpr.fn.name;
    // Prevent direct or mutual circular postcondition self-assumption unless
    // explicitly authorized by a proven well-founded termination measure.
    if (!allowInductiveSelf) {
        if (
            calleeName === enclosingFnName ||
            calleeCanReach(module, calleeName, enclosingFnName, callerTctx)
        ) {
            return;
        }
    } else if (calleeName !== callerTctx.inductiveTargetFn) {
        return;
    }

    const calleeDef = getModuleFnMap(module, callerTctx).get(calleeName);
    if (!calleeDef || calleeDef.params.length !== callExpr.args.length) return;

    const calleePosts = calleeDef.contracts.filter(c => c.kind === "post" && c.condition);
    if (calleePosts.length === 0) return;

    const { ctx } = callerTctx;
    const calleeVars = new Map<string, any>();
    const calleeEnumTypes = new Map<string, EnumDef>();
    const calleeRecordTypes = new Map<string, RecordDef>();
    const calleeArrayElemTypes = new Map<string, TypeExpr>();
    const calleeStringParams = new Set<string>();
    const calleeArrayParams = new Set<string>();
    const calleeBytesParams = new Set<string>();
    const calleeUnsupportedParams = new Set<string>();

    const savedErrLen = callerTctx.errors.length;
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = callExpr.args[i]!;
        const resolvedParamType = resolveParamType(param.type, module);

        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "String") {
            calleeStringParams.add(param.name);
            const lenExpr = resolveKnownLengthExpr(callerTctx, arg, "string");
            if (lenExpr !== null) calleeVars.set(`__str_len_${param.name}`, lenExpr);
            const byteLenExpr = resolveKnownLengthExpr(callerTctx, arg, "string_byte");
            if (byteLenExpr !== null) calleeVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
            continue;
        }

        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "Bytes") {
            calleeBytesParams.add(param.name);
            const lenExpr = translateBytesLengthExpr(
                callerTctx,
                arg,
                contractId,
                enclosingFnName,
                constraintsTarget,
            );
            if (lenExpr !== null) calleeVars.set(`__bytes_len_${param.name}`, lenExpr);
            continue;
        }

        if (resolvedParamType?.kind === "array") {
            calleeArrayParams.add(param.name);
            calleeArrayElemTypes.set(param.name, resolvedParamType.element);
            const lenExpr = resolveKnownLengthExpr(callerTctx, arg, "array");
            if (lenExpr !== null) calleeVars.set(`__arr_len_${param.name}`, lenExpr);
            continue;
        }

        const z3Arg = translateExpr(callerTctx, arg, contractId, enclosingFnName);
        callerTctx.errors.length = savedErrLen;
        if (z3Arg !== null) {
            calleeVars.set(param.name, z3Arg);
            if (resolvedParamType?.kind === "named") {
                const enumDef = findEnumDef(module, resolvedParamType.name);
                if (isUnitEnumDef(enumDef)) calleeEnumTypes.set(param.name, enumDef);
            }
        } else {
            if (resolvedParamType?.kind === "named") {
                const recDef = findRecordDef(module, resolvedParamType.name);
                if (recDef) calleeRecordTypes.set(param.name, recDef);
            }
            calleeUnsupportedParams.add(param.name);
        }
    }

    calleeVars.set("result", freshVar);
    if (freshEnumDef) calleeEnumTypes.set("result", freshEnumDef);

    const calleeTctx: TranslationContext = {
        ctx,
        variables: calleeVars,
        errors: [],
        module,
        callDepth: (callerTctx.callDepth ?? 0) + 1,
        visitedFunctions: new Set([...(callerTctx.visitedFunctions ?? []), calleeName]),
        paramConstraints: constraintsTarget,
        stringParams: calleeStringParams,
        arrayParams: calleeArrayParams,
        bytesParams: calleeBytesParams,
        unsupportedParams: calleeUnsupportedParams,
        enumVarTypes: calleeEnumTypes,
        recordVarTypes: calleeRecordTypes,
        arrayElementTypes: calleeArrayElemTypes,
        letCounter: callerTctx.letCounter ?? 0,
        condCounter: callerTctx.condCounter ?? 0,
        inContractPredicate: true,
        fnMap: callerTctx.fnMap,
        callGraph: callerTctx.callGraph,
    };

    // Translate all callee preconditions; if any precondition cannot be translated,
    // skip postcondition assumption soundly rather than assuming an unguarded post.
    const calleePres = calleeDef.contracts.filter(c => c.kind === "pre" && c.condition);
    const z3Pres: any[] = [];
    for (const pre of calleePres) {
        const z3Pre = translateExpr(calleeTctx, pre.condition!, pre.id, calleeName);
        calleeTctx.errors = [];
        if (z3Pre === null || z3Pre.sort?.name?.() !== "Bool") {
            callerTctx.letCounter = calleeTctx.letCounter;
            return;
        }
        z3Pres.push(z3Pre);
    }

    const preConj =
        z3Pres.length === 0
            ? null
            : z3Pres.length === 1
                ? z3Pres[0]
                : ctx.And(...z3Pres);

    for (const post of calleePosts) {
        for (const conjunct of decomposeAssumedCondition(post.condition!)) {
            const z3Post = translateExpr(calleeTctx, conjunct, post.id, calleeName);
            calleeTctx.errors = [];
            if (z3Post !== null && z3Post.sort?.name?.() === "Bool") {
                constraintsTarget.push(preConj !== null ? ctx.Implies(preConj, z3Post) : z3Post);
            }
        }
    }

    callerTctx.letCounter = calleeTctx.letCounter;
    callerTctx.condCounter = calleeTctx.condCounter;
}

/** Remove any cached field variables for a shadowed/rebound record variable. */
function clearRecordFieldVars(tctx: TranslationContext, name: string): void {
    const dotPrefix = `${name}.`;
    const strPrefix = `__str_len_${name}.`;
    const strBytePrefix = `__str_byte_len_${name}.`;
    const arrPrefix = `__arr_len_${name}.`;
    const bytesPrefix = `__bytes_len_${name}.`;
    for (const key of [...tctx.variables.keys()]) {
        if (
            key.startsWith(dotPrefix) ||
            key.startsWith(strPrefix) ||
            key.startsWith(strBytePrefix) ||
            key.startsWith(arrPrefix) ||
            key.startsWith(bytesPrefix)
        ) {
            tctx.variables.delete(key);
        }
    }
    if (tctx.enumVarTypes) {
        for (const key of [...tctx.enumVarTypes.keys()]) {
            if (key.startsWith(dotPrefix)) tctx.enumVarTypes.delete(key);
        }
    }
    tctx.recordVarSmtPrefix?.delete(name);
}

/**
 * Apply a `let` binding to `tctx`:
 * - Tracks `__str_len_<name>` for string literals/aliases and `__arr_len_<name>` for arrays.
 * - Tracks `recordVarTypes` and `arrayElementTypes` for record / array bindings.
 * - Translates the initializer directly when possible.
 * - When direct translation returns `null` (e.g., string comparison or unmodeled callee),
 *   abstracts scalar / unit-enum bindings as a fresh uninterpreted SMT constant of the
 *   resolved type (with enum tag bounds or non-negative length invariants), and asserts
 *   translatable callee postconditions when the initializer is a user function call.
 */
export function applyLetBinding(
    tctx: TranslationContext,
    lb: LetBindingInput,
    contractId: string,
    functionName: string,
    outConstraints?: any[],
): void {
    const { ctx } = tctx;
    const constraintsTarget = outConstraints ?? (tctx.paramConstraints ??= []);
    const { name, value: valueExpr } = lb;

    // Pattern-bound shadowing (e.g. `Ok(root)` in `match`): clear any outer binding
    // so outer facts never leak onto the freshly bound pattern variable.
    if (lb.shadowOnly) {
        clearRecordFieldVars(tctx, name);
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.recordVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        return;
    }

    // Preserve record aliasing for `let r2 = r1` when `r1` is a tracked record variable
    if (
        valueExpr.kind === "ident" &&
        !tctx.variables.has(valueExpr.name) &&
        tctx.recordVarTypes?.has(valueExpr.name)
    ) {
        const srcName = valueExpr.name;
        const srcRecDef = tctx.recordVarTypes.get(srcName)!;
        const srcPrefix = tctx.recordVarSmtPrefix?.get(srcName) ?? srcName;
        const srcDot = `${srcName}.`;
        const srcStr = `__str_len_${srcName}.`;
        const srcStrByte = `__str_byte_len_${srcName}.`;
        const srcArr = `__arr_len_${srcName}.`;
        const srcBytes = `__bytes_len_${srcName}.`;
        const copiedVars: [string, any][] = [];
        for (const [k, v] of tctx.variables) {
            if (k.startsWith(srcDot)) {
                copiedVars.push([`${name}.${k.slice(srcDot.length)}`, v]);
            } else if (k.startsWith(srcStr)) {
                copiedVars.push([`__str_len_${name}.${k.slice(srcStr.length)}`, v]);
            } else if (k.startsWith(srcStrByte)) {
                copiedVars.push([`__str_byte_len_${name}.${k.slice(srcStrByte.length)}`, v]);
            } else if (k.startsWith(srcArr)) {
                copiedVars.push([`__arr_len_${name}.${k.slice(srcArr.length)}`, v]);
            } else if (k.startsWith(srcBytes)) {
                copiedVars.push([`__bytes_len_${name}.${k.slice(srcBytes.length)}`, v]);
            }
        }
        const copiedEnums: [string, EnumDef][] = [];
        if (tctx.enumVarTypes) {
            for (const [k, v] of tctx.enumVarTypes) {
                if (k.startsWith(srcDot)) {
                    copiedEnums.push([`${name}.${k.slice(srcDot.length)}`, v]);
                }
            }
        }

        clearRecordFieldVars(tctx, name);
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        tctx.recordVarTypes.set(name, srcRecDef);
        if (!tctx.recordVarSmtPrefix) tctx.recordVarSmtPrefix = new Map();
        tctx.recordVarSmtPrefix.set(name, srcPrefix);
        for (const [k, v] of copiedVars) tctx.variables.set(k, v);
        if (copiedEnums.length > 0) {
            if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
            for (const [k, v] of copiedEnums) tctx.enumVarTypes.set(k, v);
        }
        return;
    }

    // Clear stale field variables from any previous record binding of the same name
    clearRecordFieldVars(tctx, name);

    // Check for Int64 string-encoded literal before treating string literals as String
    const litResolvedType =
        valueExpr.kind === "literal"
            ? resolveParamType(valueExpr.type ?? lb.type, tctx.module)
            : undefined;
    const isInt64StringLit =
        valueExpr.kind === "literal" &&
        typeof valueExpr.value === "string" &&
        litResolvedType?.kind === "basic" &&
        litResolvedType.name === "Int64";

    // Preserve string length for let-bound string literals or string params
    if (valueExpr.kind === "literal" && typeof valueExpr.value === "string" && !isInt64StringLit) {
        tctx.variables.set(`__str_len_${name}`, ctx.Int.val(valueExpr.value.length));
        tctx.variables.set(`__str_byte_len_${name}`, ctx.Int.val(utf8ByteLength(valueExpr.value)));
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.recordVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        return;
    }
    if (
        valueExpr.kind === "ident" &&
        !tctx.variables.has(valueExpr.name) &&
        (tctx.variables.has(`__str_len_${valueExpr.name}`) || tctx.variables.has(`__str_byte_len_${valueExpr.name}`))
    ) {
        if (tctx.variables.has(`__str_len_${valueExpr.name}`)) {
            tctx.variables.set(`__str_len_${name}`, tctx.variables.get(`__str_len_${valueExpr.name}`));
        } else {
            tctx.variables.delete(`__str_len_${name}`);
        }
        if (tctx.variables.has(`__str_byte_len_${valueExpr.name}`)) {
            tctx.variables.set(`__str_byte_len_${name}`, tctx.variables.get(`__str_byte_len_${valueExpr.name}`));
        } else {
            tctx.variables.delete(`__str_byte_len_${name}`);
        }
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.recordVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        return;
    }

    // Preserve Bytes length for let-bound Bytes identifiers
    if (
        valueExpr.kind === "ident" &&
        !tctx.variables.has(valueExpr.name) &&
        tctx.variables.has(`__bytes_len_${valueExpr.name}`)
    ) {
        tctx.variables.set(`__bytes_len_${name}`, tctx.variables.get(`__bytes_len_${valueExpr.name}`));
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.recordVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        return;
    }

    // Preserve array length and element type for let-bound array literals or array params
    if (valueExpr.kind === "array") {
        tctx.variables.set(`__arr_len_${name}`, ctx.Int.val(valueExpr.elements.length));
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.recordVarTypes?.delete(name);
        const resolvedArrType = resolveParamType(lb.type ?? inferFallbackLetType(valueExpr, tctx.module, tctx), tctx.module);
        if (resolvedArrType?.kind === "array") {
            if (!tctx.arrayElementTypes) tctx.arrayElementTypes = new Map();
            tctx.arrayElementTypes.set(name, resolvedArrType.element);
        } else {
            tctx.arrayElementTypes?.delete(name);
        }
        return;
    }
    if (
        valueExpr.kind === "ident" &&
        !tctx.variables.has(valueExpr.name) &&
        tctx.variables.has(`__arr_len_${valueExpr.name}`)
    ) {
        tctx.variables.set(`__arr_len_${name}`, tctx.variables.get(`__arr_len_${valueExpr.name}`));
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.recordVarTypes?.delete(name);
        const elemType = tctx.arrayElementTypes?.get(valueExpr.name);
        if (elemType) {
            if (!tctx.arrayElementTypes) tctx.arrayElementTypes = new Map();
            tctx.arrayElementTypes.set(name, elemType);
        } else {
            tctx.arrayElementTypes?.delete(name);
        }
        return;
    }

    // Preserve record type and field values for let-bound record literals
    if (valueExpr.kind === "record_expr") {
        const recDef = findRecordDef(tctx.module, valueExpr.name);
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        if (recDef) {
            if (!tctx.recordVarTypes) tctx.recordVarTypes = new Map();
            tctx.recordVarTypes.set(name, recDef);
            const savedErrLen = tctx.errors.length;
            for (const f of recDef.fields) {
                const init = valueExpr.fields.find(fi => fi.name === f.name)?.value ?? f.defaultValue;
                if (!init) continue;
                const ft = resolveParamType(f.type, tctx.module);
                if (ft?.kind === "basic" && ft.name === "String") {
                    if (init.kind === "literal" && typeof init.value === "string") {
                        tctx.variables.set(`__str_len_${name}.${f.name}`, ctx.Int.val(init.value.length));
                        tctx.variables.set(`__str_byte_len_${name}.${f.name}`, ctx.Int.val(utf8ByteLength(init.value)));
                    } else if (
                        init.kind === "ident" &&
                        (tctx.variables.has(`__str_len_${init.name}`) || tctx.variables.has(`__str_byte_len_${init.name}`))
                    ) {
                        if (tctx.variables.has(`__str_len_${init.name}`)) {
                            tctx.variables.set(`__str_len_${name}.${f.name}`, tctx.variables.get(`__str_len_${init.name}`));
                        }
                        if (tctx.variables.has(`__str_byte_len_${init.name}`)) {
                            tctx.variables.set(`__str_byte_len_${name}.${f.name}`, tctx.variables.get(`__str_byte_len_${init.name}`));
                        }
                    } else if (init.kind === "access") {
                        const resAcc = resolveAccessChain(tctx, init);
                        if (resAcc) {
                            const existingLen = tctx.variables.get(`__str_len_${resAcc.varName}`);
                            if (existingLen !== undefined) {
                                tctx.variables.set(`__str_len_${name}.${f.name}`, existingLen);
                            } else if (resAcc.fieldType?.kind === "basic" && resAcc.fieldType.name === "String") {
                                tctx.variables.set(
                                    `__str_len_${name}.${f.name}`,
                                    getOrCreateFieldLengthVar(tctx, "__str_len_", resAcc.varName, resAcc.smtName),
                                );
                            }
                            const existingByteLen = tctx.variables.get(`__str_byte_len_${resAcc.varName}`);
                            if (existingByteLen !== undefined) {
                                tctx.variables.set(`__str_byte_len_${name}.${f.name}`, existingByteLen);
                            } else if (resAcc.fieldType?.kind === "basic" && resAcc.fieldType.name === "String") {
                                tctx.variables.set(
                                    `__str_byte_len_${name}.${f.name}`,
                                    getOrCreateFieldLengthVar(tctx, "__str_byte_len_", resAcc.varName, resAcc.smtName),
                                );
                            }
                        }
                    } else {
                        const lenExpr = resolveKnownLengthExpr(tctx, init, "string");
                        if (lenExpr !== null) tctx.variables.set(`__str_len_${name}.${f.name}`, lenExpr);
                        const byteLenExpr = resolveKnownLengthExpr(tctx, init, "string_byte");
                        if (byteLenExpr !== null) tctx.variables.set(`__str_byte_len_${name}.${f.name}`, byteLenExpr);
                    }
                    continue;
                }
                if (ft?.kind === "basic" && ft.name === "Bytes") {
                    const bytesLen = translateBytesLengthExpr(
                        tctx,
                        init,
                        contractId,
                        functionName,
                        constraintsTarget,
                    );
                    tctx.errors.length = savedErrLen;
                    if (bytesLen !== null) {
                        tctx.variables.set(`__bytes_len_${name}.${f.name}`, bytesLen);
                    }
                    continue;
                }
                if (ft?.kind === "array") {
                    if (init.kind === "array") {
                        tctx.variables.set(`__arr_len_${name}.${f.name}`, ctx.Int.val(init.elements.length));
                    } else if (init.kind === "ident" && tctx.variables.has(`__arr_len_${init.name}`)) {
                        tctx.variables.set(`__arr_len_${name}.${f.name}`, tctx.variables.get(`__arr_len_${init.name}`));
                    } else if (init.kind === "access") {
                        const resAcc = resolveAccessChain(tctx, init);
                        if (resAcc) {
                            const existingLen = tctx.variables.get(`__arr_len_${resAcc.varName}`);
                            if (existingLen !== undefined) {
                                tctx.variables.set(`__arr_len_${name}.${f.name}`, existingLen);
                            } else if (resAcc.fieldType?.kind === "array") {
                                tctx.variables.set(
                                    `__arr_len_${name}.${f.name}`,
                                    getOrCreateFieldLengthVar(tctx, "__arr_len_", resAcc.varName, resAcc.smtName),
                                );
                            }
                        }
                    }
                    continue;
                }
                const z3Field = translateExpr(tctx, init, contractId, functionName);
                tctx.errors.length = savedErrLen;
                if (z3Field !== null) {
                    tctx.variables.set(`${name}.${f.name}`, z3Field);
                    if (ft?.kind === "named") {
                        const enumDef = findEnumDef(tctx.module, ft.name);
                        if (isUnitEnumDef(enumDef)) {
                            if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                            tctx.enumVarTypes.set(`${name}.${f.name}`, enumDef);
                        }
                    }
                } else {
                    markOverApprox(tctx);
                }
            }
        } else {
            tctx.recordVarTypes?.delete(name);
        }
        return;
    }

    // Translate initializer (propagating let-level Int64 type onto untyped string-encoded literals)
    const prevErrLen = tctx.errors.length;
    const val = isInt64StringLit
        ? translateLiteral(tctx, (valueExpr as Expression & { kind: "literal" }).value, contractId, functionName, litResolvedType)
        : translateExpr(tctx, valueExpr, contractId, functionName);

    if (val !== null) {
        tctx.variables.set(name, val);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.recordVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        if (valueExpr.kind === "enum_constructor") {
            const enumDef = findEnumDef(tctx.module, valueExpr.enumName);
            if (isUnitEnumDef(enumDef)) {
                if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                tctx.enumVarTypes.set(name, enumDef);
            }
        } else if (valueExpr.kind === "ident" && tctx.enumVarTypes?.has(valueExpr.name)) {
            tctx.enumVarTypes.set(name, tctx.enumVarTypes.get(valueExpr.name)!);
        } else {
            const resolvedLetType = resolveParamType(lb.type, tctx.module);
            if (resolvedLetType?.kind === "named") {
                const enumDef = findEnumDef(tctx.module, resolvedLetType.name);
                if (isUnitEnumDef(enumDef)) {
                    if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                    tctx.enumVarTypes.set(name, enumDef);
                } else {
                    tctx.enumVarTypes?.delete(name);
                }
            } else {
                tctx.enumVarTypes?.delete(name);
            }
        }
        return;
    }

    // Fallback: abstract unmodeled scalar / unit-enum / length-tracked / record let bindings
    const rawType = lb.type ?? inferFallbackLetType(valueExpr, tctx.module, tctx);
    const resolvedType = resolveParamType(rawType, tctx.module);

    const seq = tctx.letCounter ?? 0;
    tctx.letCounter = seq + 1;
    const freshName = `__let_${name}_${seq}`;

    let freshVar: any | null = null;
    let freshEnumDef: EnumDef | undefined;
    let abstracted = false;

    if (resolvedType?.kind === "basic") {
        switch (resolvedType.name) {
            case "Bool":
                freshVar = ctx.Bool.const(freshName);
                abstracted = true;
                break;
            case "Int":
            case "Int64":
                freshVar = ctx.Int.const(freshName);
                abstracted = true;
                break;
            case "Float":
                freshVar = ctx.Real.const(freshName);
                abstracted = true;
                break;
            case "String": {
                const computedStrLen = resolveKnownLengthExpr(tctx, valueExpr, "string");
                const computedByteLen = resolveKnownLengthExpr(tctx, valueExpr, "string_byte");
                const lenVar = computedStrLen ?? ctx.Int.const(`__str_len_${freshName}`);
                const byteLenVar = computedByteLen ?? ctx.Int.const(`__str_byte_len_${freshName}`);
                tctx.variables.set(`__str_len_${name}`, lenVar);
                tctx.variables.set(`__str_byte_len_${name}`, byteLenVar);
                tctx.variables.delete(name);
                tctx.variables.delete(`__str_byte_len_ident_${name}`);
                tctx.variables.delete(`__arr_len_${name}`);
                tctx.variables.delete(`__bytes_len_${name}`);
                tctx.variables.delete(`__json_len_ident_${name}`);
                tctx.enumVarTypes?.delete(name);
                tctx.recordVarTypes?.delete(name);
                tctx.arrayElementTypes?.delete(name);
                if (computedStrLen === null || computedByteLen === null) {
                    markOverApprox(tctx);
                    if (computedStrLen === null) {
                        constraintsTarget.push(lenVar.ge(ctx.Int.val(0)));
                    }
                    if (computedByteLen === null) {
                        constraintsTarget.push(byteLenVar.ge(ctx.Int.val(0)));
                    }
                    constraintsTarget.push(
                        lenVar.le(byteLenVar),
                        byteLenVar.le(lenVar.mul(ctx.Int.val(4))),
                    );
                }
                tctx.errors.length = prevErrLen;
                return;
            }
            case "Bytes": {
                const computedLen = translateBytesLengthExpr(
                    tctx,
                    valueExpr,
                    contractId,
                    functionName,
                    constraintsTarget,
                );
                const lenVar = computedLen ?? ctx.Int.const(`__bytes_len_${freshName}`);
                tctx.variables.set(`__bytes_len_${name}`, lenVar);
                tctx.variables.delete(name);
                tctx.variables.delete(`__str_len_${name}`);
                tctx.variables.delete(`__str_byte_len_${name}`);
                tctx.variables.delete(`__str_byte_len_ident_${name}`);
                tctx.variables.delete(`__arr_len_${name}`);
                tctx.variables.delete(`__json_len_ident_${name}`);
                tctx.enumVarTypes?.delete(name);
                tctx.recordVarTypes?.delete(name);
                tctx.arrayElementTypes?.delete(name);
                if (computedLen === null) {
                    markOverApprox(tctx);
                    constraintsTarget.push(lenVar.ge(ctx.Int.val(0)));
                }
                tctx.errors.length = prevErrLen;
                return;
            }
        }
    } else if (resolvedType?.kind === "array") {
        const computedLen = translateArrayLengthExpr(
            tctx,
            valueExpr,
            contractId,
            functionName,
            constraintsTarget,
        );
        const lenVar = computedLen ?? ctx.Int.const(`__arr_len_${freshName}`);
        tctx.variables.set(`__arr_len_${name}`, lenVar);
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.enumVarTypes?.delete(name);
        tctx.recordVarTypes?.delete(name);
        if (!tctx.arrayElementTypes) tctx.arrayElementTypes = new Map();
        tctx.arrayElementTypes.set(name, resolvedType.element);
        if (computedLen === null) {
            markOverApprox(tctx);
            constraintsTarget.push(lenVar.ge(ctx.Int.val(0)));
        }
        tctx.errors.length = prevErrLen;
        return;
    } else if (resolvedType === undefined) {
        // Handle length-tracked array or Bytes operations whose type could not be inferred
        const computedLen = translateArrayLengthExpr(
            tctx,
            valueExpr,
            contractId,
            functionName,
            constraintsTarget,
        );
        if (computedLen !== null) {
            tctx.variables.set(`__arr_len_${name}`, computedLen);
            tctx.variables.delete(name);
            tctx.variables.delete(`__str_len_${name}`);
            tctx.variables.delete(`__str_byte_len_${name}`);
            tctx.variables.delete(`__str_byte_len_ident_${name}`);
            tctx.variables.delete(`__bytes_len_${name}`);
            tctx.variables.delete(`__json_len_ident_${name}`);
            tctx.enumVarTypes?.delete(name);
            tctx.recordVarTypes?.delete(name);
            tctx.arrayElementTypes?.delete(name);
            tctx.errors.length = prevErrLen;
            return;
        }
        const computedBytesLen = translateBytesLengthExpr(
            tctx,
            valueExpr,
            contractId,
            functionName,
            constraintsTarget,
        );
        if (computedBytesLen !== null) {
            tctx.variables.set(`__bytes_len_${name}`, computedBytesLen);
            tctx.variables.delete(name);
            tctx.variables.delete(`__str_len_${name}`);
            tctx.variables.delete(`__str_byte_len_${name}`);
            tctx.variables.delete(`__str_byte_len_ident_${name}`);
            tctx.variables.delete(`__arr_len_${name}`);
            tctx.variables.delete(`__json_len_ident_${name}`);
            tctx.enumVarTypes?.delete(name);
            tctx.recordVarTypes?.delete(name);
            tctx.arrayElementTypes?.delete(name);
            tctx.errors.length = prevErrLen;
            return;
        }
    } else if (resolvedType?.kind === "named") {
        const enumDef = findEnumDef(tctx.module, resolvedType.name);
        if (isUnitEnumDef(enumDef)) {
            freshVar = ctx.Int.const(freshName);
            freshEnumDef = enumDef;
            constraintsTarget.push(
                freshVar.ge(ctx.Int.val(0)),
                freshVar.lt(ctx.Int.val(enumDef.variants.length)),
            );
            abstracted = true;
        } else {
            const recDef = findRecordDef(tctx.module, resolvedType.name);
            if (recDef) {
                tctx.variables.delete(name);
                tctx.variables.delete(`__str_len_${name}`);
                tctx.variables.delete(`__str_byte_len_${name}`);
                tctx.variables.delete(`__str_byte_len_ident_${name}`);
                tctx.variables.delete(`__arr_len_${name}`);
                tctx.variables.delete(`__bytes_len_${name}`);
                tctx.variables.delete(`__json_len_ident_${name}`);
                tctx.enumVarTypes?.delete(name);
                tctx.arrayElementTypes?.delete(name);
                if (!tctx.recordVarTypes) tctx.recordVarTypes = new Map();
                if (!tctx.recordVarSmtPrefix) tctx.recordVarSmtPrefix = new Map();
                const arrRec =
                    valueExpr.kind === "call"
                        ? resolveArrayGetRecord(tctx, valueExpr, constraintsTarget)
                        : null;
                if (arrRec && arrRec.recDef.name === recDef.name) {
                    tctx.recordVarTypes.set(name, recDef);
                    tctx.recordVarSmtPrefix.set(name, arrRec.smtPrefix);
                    const srcDot = `${arrRec.rootName}.`;
                    const srcStr = `__str_len_${arrRec.rootName}.`;
                    const srcStrByte = `__str_byte_len_${arrRec.rootName}.`;
                    const srcArr = `__arr_len_${arrRec.rootName}.`;
                    const srcBytes = `__bytes_len_${arrRec.rootName}.`;
                    for (const [k, v] of [...tctx.variables.entries()]) {
                        if (k.startsWith(srcDot)) {
                            tctx.variables.set(`${name}.${k.slice(srcDot.length)}`, v);
                        } else if (k.startsWith(srcStr)) {
                            tctx.variables.set(`__str_len_${name}.${k.slice(srcStr.length)}`, v);
                        } else if (k.startsWith(srcStrByte)) {
                            tctx.variables.set(`__str_byte_len_${name}.${k.slice(srcStrByte.length)}`, v);
                        } else if (k.startsWith(srcArr)) {
                            tctx.variables.set(`__arr_len_${name}.${k.slice(srcArr.length)}`, v);
                        } else if (k.startsWith(srcBytes)) {
                            tctx.variables.set(`__bytes_len_${name}.${k.slice(srcBytes.length)}`, v);
                        }
                    }
                    if (tctx.enumVarTypes) {
                        for (const [k, v] of [...tctx.enumVarTypes.entries()]) {
                            if (k.startsWith(srcDot)) {
                                tctx.enumVarTypes.set(`${name}.${k.slice(srcDot.length)}`, v);
                            }
                        }
                    }
                } else {
                    if (valueExpr.kind === "call") {
                        const callErrBefore = tctx.errors.length;
                        const callParamBefore = tctx.paramConstraints?.length ?? 0;
                        const tempTarget = `__let_tmp_${seq}`;
                        registerRecordResultVariables(tctx, recDef, tempTarget, freshName, new Set());
                        const callRecConstraints = emitRecordCallConstraints(
                            tctx,
                            valueExpr,
                            recDef,
                            tempTarget,
                            contractId,
                            functionName,
                            new Set([recDef.name]),
                        );
                        tctx.errors.length = callErrBefore;

                        const tmpDot = `${tempTarget}.`;
                        const tmpStr = `__str_len_${tempTarget}.`;
                        const tmpStrByte = `__str_byte_len_${tempTarget}.`;
                        const tmpArr = `__arr_len_${tempTarget}.`;
                        const tmpBytes = `__bytes_len_${tempTarget}.`;
                        const movedVars: [string, any][] = [];
                        const movedEnums: [string, EnumDef][] = [];
                        for (const [k, v] of [...tctx.variables.entries()]) {
                            if (k.startsWith(tmpDot)) {
                                movedVars.push([`${name}.${k.slice(tmpDot.length)}`, v]);
                                tctx.variables.delete(k);
                            } else if (k.startsWith(tmpStr)) {
                                movedVars.push([`__str_len_${name}.${k.slice(tmpStr.length)}`, v]);
                                tctx.variables.delete(k);
                            } else if (k.startsWith(tmpStrByte)) {
                                movedVars.push([`__str_byte_len_${name}.${k.slice(tmpStrByte.length)}`, v]);
                                tctx.variables.delete(k);
                            } else if (k.startsWith(tmpArr)) {
                                movedVars.push([`__arr_len_${name}.${k.slice(tmpArr.length)}`, v]);
                                tctx.variables.delete(k);
                            } else if (k.startsWith(tmpBytes)) {
                                movedVars.push([`__bytes_len_${name}.${k.slice(tmpBytes.length)}`, v]);
                                tctx.variables.delete(k);
                            }
                        }
                        if (tctx.enumVarTypes) {
                            for (const [k, v] of [...tctx.enumVarTypes.entries()]) {
                                if (k.startsWith(tmpDot)) {
                                    movedEnums.push([`${name}.${k.slice(tmpDot.length)}`, v]);
                                    tctx.enumVarTypes.delete(k);
                                }
                            }
                        }
                        tctx.recordVarTypes?.delete(tempTarget);
                        tctx.recordVarSmtPrefix?.delete(tempTarget);

                        clearRecordFieldVars(tctx, name);
                        tctx.recordVarTypes.set(name, recDef);
                        tctx.recordVarSmtPrefix.set(name, freshName);
                        if (callRecConstraints.length > 0) {
                            for (const [k, v] of movedVars) tctx.variables.set(k, v);
                            if (movedEnums.length > 0) {
                                if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                                for (const [k, v] of movedEnums) tctx.enumVarTypes.set(k, v);
                            }
                            if (
                                tctx.paramConstraints &&
                                tctx.paramConstraints !== constraintsTarget &&
                                tctx.paramConstraints.length > callParamBefore
                            ) {
                                constraintsTarget.push(...tctx.paramConstraints.splice(callParamBefore));
                            }
                            constraintsTarget.push(...callRecConstraints);
                        } else {
                            markOverApprox(tctx);
                            if (tctx.paramConstraints && tctx.paramConstraints !== constraintsTarget) {
                                tctx.paramConstraints.length = callParamBefore;
                            }
                        }
                    } else {
                        markOverApprox(tctx);
                        clearRecordFieldVars(tctx, name);
                        tctx.recordVarTypes.set(name, recDef);
                        tctx.recordVarSmtPrefix.set(name, freshName);
                    }
                    assertRecordInvariants(
                        tctx,
                        name,
                        recDef,
                        contractId,
                        functionName,
                        constraintsTarget,
                    );
                }
                tctx.errors.length = prevErrLen;
                return;
            }
        }
    }

    if (abstracted && freshVar !== null) {
        markOverApprox(tctx);
        // Evaluate callee postconditions BEFORE binding `name` so self-shadowing
        // (`let x = f(x)`) reads the prior binding of `x` in the call arguments.
        if (valueExpr.kind === "call") {
            assertCalleePostconditions(
                tctx,
                valueExpr,
                freshVar,
                freshEnumDef,
                contractId,
                functionName,
                constraintsTarget,
            );
        }

        tctx.variables.set(name, freshVar);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.variables.delete(`__str_byte_len_${name}`);
        tctx.variables.delete(`__str_byte_len_ident_${name}`);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.variables.delete(`__bytes_len_${name}`);
        tctx.variables.delete(`__json_len_ident_${name}`);
        tctx.recordVarTypes?.delete(name);
        tctx.arrayElementTypes?.delete(name);
        if (freshEnumDef) {
            if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
            tctx.enumVarTypes.set(name, freshEnumDef);
        } else {
            tctx.enumVarTypes?.delete(name);
        }
        tctx.errors.length = prevErrLen;
        return;
    }

    // Unmodeled composite type (Option, Result, payload Enum, unknown)
    markOverApprox(tctx);
    tctx.variables.delete(name);
    tctx.variables.delete(`__str_len_${name}`);
    tctx.variables.delete(`__str_byte_len_${name}`);
    tctx.variables.delete(`__str_byte_len_ident_${name}`);
    tctx.variables.delete(`__arr_len_${name}`);
    tctx.variables.delete(`__bytes_len_${name}`);
    tctx.variables.delete(`__json_len_ident_${name}`);
    tctx.enumVarTypes?.delete(name);
    tctx.recordVarTypes?.delete(name);
    tctx.arrayElementTypes?.delete(name);
}

/**
 * Walk an Expression[] accumulating `let` bindings, returning the last
 * expression's Z3 translation. Used by: if branches, match arms, block
 * bodies, and function body walking in verify.ts.
 */
export function translateExprList(
    tctx: TranslationContext,
    exprs: Expression[],
    contractId: string,
    functionName: string,
): any | null {
    if (exprs.length === 0) return null;
    for (let i = 0; i < exprs.length - 1; i++) {
        const e = exprs[i]!;
        if (e.kind === "let") {
            applyLetBinding(tctx, { name: e.name, type: e.type, value: e.value }, contractId, functionName);
        }
        // Non-let intermediates ignored (pure, no side effects)
    }
    return translateExpr(tctx, exprs[exprs.length - 1]!, contractId, functionName);
}

// ---------------------------------------------------------------------------
// Record-returning function body → per-field SMT constraints
// ---------------------------------------------------------------------------

function conjunctConstraints(ctx: SolverContext, constraints: any[]): any {
    return constraints.length === 1 ? constraints[0] : ctx.And(...constraints);
}

function buildFieldEq(tctx: TranslationContext, targetVar: any, valueExpr: any): any | null {
    const targetSort = targetVar?.sort?.name?.();
    const valueSort = valueExpr?.sort?.name?.();
    if (!targetSort || !valueSort) return null;
    if (targetSort === "Bool") {
        return valueSort === "Bool" ? targetVar.eq(valueExpr) : null;
    }
    if (valueSort === "Bool") return null;
    if (targetSort === "Real") {
        return targetVar.eq(valueSort === "Real" ? valueExpr : toRealExpr(tctx, valueExpr));
    }
    if (targetSort === "Int") {
        return valueSort === "Int" ? targetVar.eq(valueExpr) : null;
    }
    return null;
}

function registerRecordResultVariables(
    tctx: TranslationContext,
    recordDef: RecordDef,
    varPrefix: string,
    smtPrefix: string,
    seenRecords: Set<string>,
): void {
    const { ctx } = tctx;
    if (!tctx.recordVarTypes) tctx.recordVarTypes = new Map();
    if (!seenRecords.size) {
        tctx.recordVarTypes.set(varPrefix, recordDef);
        if (smtPrefix !== varPrefix) {
            if (!tctx.recordVarSmtPrefix) tctx.recordVarSmtPrefix = new Map();
            tctx.recordVarSmtPrefix.set(varPrefix, smtPrefix);
        }
    }
    if (seenRecords.has(recordDef.name)) return;
    const nextSeen = new Set(seenRecords);
    nextSeen.add(recordDef.name);

    for (const fieldDef of recordDef.fields) {
        const varName = `${varPrefix}.${fieldDef.name}`;
        const smtName = `${smtPrefix}.${fieldDef.name}`;
        const ft = resolveParamType(fieldDef.type, tctx.module);
        if (!ft) continue;

        if (ft.kind === "basic") {
            switch (ft.name) {
                case "Bool":
                    if (!tctx.variables.has(varName)) {
                        tctx.variables.set(varName, ctx.Bool.const(smtName));
                    }
                    break;
                case "Float":
                    if (!tctx.variables.has(varName)) {
                        tctx.variables.set(varName, ctx.Real.const(smtName));
                    }
                    break;
                case "Int":
                case "Int64":
                    if (!tctx.variables.has(varName)) {
                        tctx.variables.set(varName, ctx.Int.const(smtName));
                    }
                    break;
                case "String":
                    getOrCreateFieldLengthVar(tctx, "__str_len_", varName, smtName);
                    getOrCreateFieldLengthVar(tctx, "__str_byte_len_", varName, smtName);
                    break;
                case "Bytes":
                    getOrCreateFieldLengthVar(tctx, "__bytes_len_", varName, smtName);
                    break;
            }
        } else if (ft.kind === "array") {
            getOrCreateFieldLengthVar(tctx, "__arr_len_", varName, smtName);
        } else if (ft.kind === "named") {
            const enumDef = findEnumDef(tctx.module, ft.name);
            if (isUnitEnumDef(enumDef)) {
                if (!tctx.variables.has(varName)) {
                    const v = ctx.Int.const(smtName);
                    tctx.variables.set(varName, v);
                    if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                    tctx.enumVarTypes.set(varName, enumDef);
                    if (!tctx.paramConstraints) tctx.paramConstraints = [];
                    tctx.paramConstraints.push(
                        v.ge(ctx.Int.val(0)),
                        v.lt(ctx.Int.val(enumDef.variants.length)),
                    );
                }
            } else {
                const nestedRec = findRecordDef(tctx.module, ft.name);
                if (nestedRec && !nextSeen.has(nestedRec.name)) {
                    registerRecordResultVariables(tctx, nestedRec, varName, smtName, nextSeen);
                }
            }
        }
    }
}

/**
 * Resolve a known SMT length expression for a String, Array, or Bytes expression
 * (literals, length-tracked identifiers, record field accesses, or length-tracked calls).
 *
 * @param tctx - Active translation context
 * @param expr - String, Array, or Bytes expression
 * @param kind - `"string"`, `"array"`, or `"bytes"`
 * @returns SMT Int expression for the length, or `null` if unknown
 */
export function resolveKnownLengthExpr(
    tctx: TranslationContext,
    expr: Expression,
    kind: "string" | "string_byte" | "array" | "bytes",
): any | null {
    const prefix =
        kind === "string"
            ? "__str_len_"
            : kind === "string_byte"
                ? "__str_byte_len_"
                : kind === "array"
                    ? "__arr_len_"
                    : "__bytes_len_";
    if (kind === "string" && expr.kind === "literal" && typeof expr.value === "string") {
        return tctx.ctx.Int.val(expr.value.length);
    }
    if (kind === "string_byte" && expr.kind === "literal" && typeof expr.value === "string") {
        return tctx.ctx.Int.val(utf8ByteLength(expr.value));
    }
    if (kind === "array" && expr.kind === "array") {
        return tctx.ctx.Int.val(expr.elements.length);
    }
    if (expr.kind === "ident") {
        const direct = tctx.variables.get(`${prefix}${expr.name}`);
        if (direct !== undefined) return direct;
        if (kind === "string_byte") {
            return tctx.variables.get(`__str_byte_len_ident_${expr.name}`) ?? null;
        }
        return null;
    }
    if (kind === "string" || kind === "string_byte") {
        if (expr.kind === "call" && expr.fn.kind === "ident" && expr.args.length === 1) {
            if (expr.fn.name === "sha256" || expr.fn.name === "sha256_bytes") {
                return tctx.ctx.Int.val(64);
            }
            if (expr.fn.name === "md5") {
                return tctx.ctx.Int.val(32);
            }
        }
        if (
            expr.kind === "call"
            && expr.fn.kind === "ident"
            && expr.fn.name === "string_concat"
            && expr.args.length === 2
        ) {
            const left = resolveKnownLengthExpr(tctx, expr.args[0]!, kind);
            const right = resolveKnownLengthExpr(tctx, expr.args[1]!, kind);
            if (left !== null && right !== null) return left.add(right);
        }
        if (expr.kind === "binop" && expr.op === "+") {
            const left = resolveKnownLengthExpr(tctx, expr.left, kind);
            const right = resolveKnownLengthExpr(tctx, expr.right, kind);
            if (left !== null && right !== null) return left.add(right);
        }
    }
    if (expr.kind === "access") {
        const resAcc = resolveAccessChain(tctx, expr);
        if (!resAcc) return null;
        const existing = tctx.variables.get(`${prefix}${resAcc.varName}`);
        if (existing !== undefined) return existing;
        const matchesKind =
            kind === "string" || kind === "string_byte"
                ? resAcc.fieldType?.kind === "basic" && resAcc.fieldType.name === "String"
                : kind === "bytes"
                    ? resAcc.fieldType?.kind === "basic" && resAcc.fieldType.name === "Bytes"
                    : resAcc.fieldType?.kind === "array";
        if (matchesKind) {
            return getOrCreateFieldLengthVar(tctx, prefix, resAcc.varName, resAcc.smtName);
        }
    }
    if (kind === "array") {
        return translateArrayLengthExpr(tctx, expr, "array_len", "array_len");
    }
    if (kind === "bytes") {
        return translateBytesLengthExpr(tctx, expr, "bytes_len", "bytes_len");
    }
    return null;
}

// ---------------------------------------------------------------------------
// Array-returning expression length tracking (`array_length(result)`)
// ---------------------------------------------------------------------------

function translateArrayLengthList(
    tctx: TranslationContext,
    exprs: Expression[],
    contractId: string,
    functionName: string,
    outConstraints?: any[],
): any | null {
    if (exprs.length === 0) return null;

    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
    const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
    const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;

    const constraintsTarget = outConstraints ?? (tctx.paramConstraints ??= []);
    for (let i = 0; i < exprs.length - 1; i++) {
        const e = exprs[i]!;
        if (e.kind === "let") {
            const errBefore = tctx.errors.length;
            applyLetBinding(
                tctx,
                { name: e.name, type: e.type, value: e.value },
                contractId,
                functionName,
                constraintsTarget,
            );
            tctx.errors.length = errBefore;
        }
    }

    const tailLen = translateArrayLengthExpr(
        tctx,
        exprs[exprs.length - 1]!,
        contractId,
        functionName,
        constraintsTarget,
    );

    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    tctx.recordVarTypes = savedRecordTypes;
    tctx.recordVarSmtPrefix = savedRecordPrefixes;
    tctx.arrayElementTypes = savedArrayElemTypes;

    return tailLen;
}

function translateModularArrayCalleeLength(
    callerTctx: TranslationContext,
    callExpr: Expression & { kind: "call" },
    calleeDef: FunctionDef,
    contractId: string,
    enclosingFnName: string,
    constraintsTarget: any[],
): any | null {
    const module = callerTctx.module;
    if (!module || calleeDef.params.length !== callExpr.args.length) return null;
    const calleeName = calleeDef.name;
    if (
        calleeName === enclosingFnName ||
        calleeCanReach(module, calleeName, enclosingFnName, callerTctx)
    ) {
        return null;
    }

    const calleePosts = calleeDef.contracts.filter(c => c.kind === "post" && c.condition);
    if (calleePosts.length === 0) return null;

    const { ctx } = callerTctx;
    const seq = callerTctx.letCounter ?? 0;
    callerTctx.letCounter = seq + 1;
    const resLenVar = ctx.Int.const(`__call_arr_len_${calleeName}_${seq}`);

    const calleeVars = new Map<string, any>();
    const calleeEnumTypes = new Map<string, EnumDef>();
    const calleeRecordTypes = new Map<string, RecordDef>();
    const calleeRecordPrefixes = new Map<string, string>();
    const calleeArrayElemTypes = new Map<string, TypeExpr>();
    const calleeStringParams = new Set<string>();
    const calleeArrayParams = new Set<string>(["result"]);
    const calleeBytesParams = new Set<string>();
    const calleeUnsupportedParams = new Set<string>();
    const out: any[] = [];

    calleeVars.set("__arr_len_result", resLenVar);
    const resolvedRet = resolveParamType(calleeDef.returnType, module);
    if (resolvedRet?.kind === "array") {
        calleeArrayElemTypes.set("result", resolvedRet.element);
    }

    const savedErrLen = callerTctx.errors.length;
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = callExpr.args[i]!;
        const resolvedParamType = resolveParamType(param.type, module);

        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "String") {
            calleeStringParams.add(param.name);
            const lenExpr = resolveKnownLengthExpr(callerTctx, arg, "string");
            if (lenExpr !== null) calleeVars.set(`__str_len_${param.name}`, lenExpr);
            const byteLenExpr = resolveKnownLengthExpr(callerTctx, arg, "string_byte");
            if (byteLenExpr !== null) calleeVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
            continue;
        }
        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "Bytes") {
            calleeBytesParams.add(param.name);
            const lenExpr = translateBytesLengthExpr(callerTctx, arg, contractId, enclosingFnName, out);
            if (lenExpr !== null) calleeVars.set(`__bytes_len_${param.name}`, lenExpr);
            continue;
        }
        if (resolvedParamType?.kind === "array") {
            calleeArrayParams.add(param.name);
            calleeArrayElemTypes.set(param.name, resolvedParamType.element);
            const lenExpr = translateArrayLengthExpr(callerTctx, arg, contractId, enclosingFnName, out);
            if (lenExpr !== null) calleeVars.set(`__arr_len_${param.name}`, lenExpr);
            continue;
        }

        const z3Arg = translateExpr(callerTctx, arg, contractId, enclosingFnName);
        callerTctx.errors.length = savedErrLen;
        if (z3Arg !== null) {
            calleeVars.set(param.name, z3Arg);
            if (resolvedParamType?.kind === "named") {
                const enumDef = findEnumDef(module, resolvedParamType.name);
                if (isUnitEnumDef(enumDef)) calleeEnumTypes.set(param.name, enumDef);
            }
        } else {
            if (resolvedParamType?.kind === "named") {
                const recDef = findRecordDef(module, resolvedParamType.name);
                if (recDef) calleeRecordTypes.set(param.name, recDef);
            }
            calleeUnsupportedParams.add(param.name);
        }
    }

    const calleeTctx: TranslationContext = {
        ctx,
        variables: calleeVars,
        errors: [],
        module,
        callDepth: (callerTctx.callDepth ?? 0) + 1,
        visitedFunctions: new Set([...(callerTctx.visitedFunctions ?? []), calleeName]),
        paramConstraints: out,
        stringParams: calleeStringParams,
        arrayParams: calleeArrayParams,
        bytesParams: calleeBytesParams,
        unsupportedParams: calleeUnsupportedParams,
        enumVarTypes: calleeEnumTypes,
        recordVarTypes: calleeRecordTypes,
        recordVarSmtPrefix: calleeRecordPrefixes,
        arrayElementTypes: calleeArrayElemTypes,
        letCounter: callerTctx.letCounter ?? 0,
        condCounter: callerTctx.condCounter ?? 0,
        inContractPredicate: true,
    };

    const calleePres = calleeDef.contracts.filter(c => c.kind === "pre" && c.condition);
    const z3Pres: any[] = [];
    for (const pre of calleePres) {
        const z3Pre = translateExpr(calleeTctx, pre.condition!, pre.id, calleeName);
        calleeTctx.errors = [];
        if (z3Pre === null || !isBoolSort(z3Pre)) {
            callerTctx.letCounter = calleeTctx.letCounter;
            return null;
        }
        z3Pres.push(z3Pre);
    }

    const preConj =
        z3Pres.length === 0
            ? null
            : z3Pres.length === 1
                ? z3Pres[0]
                : ctx.And(...z3Pres);

    let addedPost = false;
    for (const post of calleePosts) {
        const z3Post = translateExpr(calleeTctx, post.condition!, post.id, calleeName);
        calleeTctx.errors = [];
        if (z3Post !== null && isBoolSort(z3Post)) {
            out.push(preConj !== null ? ctx.Implies(preConj, z3Post) : z3Post);
            addedPost = true;
        }
    }

    callerTctx.letCounter = calleeTctx.letCounter;
    callerTctx.condCounter = calleeTctx.condCounter;
    if (!addedPost) return null;

    markOverApprox(callerTctx);
    constraintsTarget.push(resLenVar.ge(ctx.Int.val(0)), ...out);
    return resLenVar;
}

/**
 * Compute an SMT Int expression representing the length of an array-valued
 * expression (`array` literal, length-tracked `ident`/field `access`,
 * `array_push`, `array_pop`, `array_concat`, `array_sort`, `array_sortBy`,
 * `array_reverse`, `array_map`, `array_set`, `array_filter`, `array_slice`,
 * `if`/`else`, `match`, `block`, and pure or contracted user helper calls).
 */
function translateArrayLengthExpr(
    tctx: TranslationContext,
    expr: Expression,
    contractId: string,
    functionName: string,
    outConstraints?: any[],
): any | null {
    const { ctx } = tctx;
    const constraintsTarget = outConstraints ?? (tctx.paramConstraints ??= []);
    const zero = ctx.Int.val(0);

    switch (expr.kind) {
        case "array":
            return ctx.Int.val(expr.elements.length);

        case "ident":
            return tctx.variables.get(`__arr_len_${expr.name}`) ?? null;

        case "access": {
            const resAcc = resolveAccessChain(tctx, expr);
            if (!resAcc) return null;
            const existing = tctx.variables.get(`__arr_len_${resAcc.varName}`);
            if (existing !== undefined) return existing;
            if (resAcc.fieldType?.kind === "array") {
                return getOrCreateFieldLengthVar(tctx, "__arr_len_", resAcc.varName, resAcc.smtName);
            }
            return null;
        }

        case "block":
            return translateArrayLengthList(tctx, expr.body, contractId, functionName, constraintsTarget);

        case "if": {
            if (!expr.else || expr.else.length === 0) return null;

            const condErrBefore = tctx.errors.length;
            const condParamBefore = tctx.paramConstraints?.length ?? 0;
            const rawCond = translateBranchCondition(tctx, expr.condition, contractId, functionName);
            tctx.errors.length = condErrBefore;
            const condValid = rawCond !== null && isBoolSort(rawCond);

            if (condValid && outConstraints && outConstraints !== tctx.paramConstraints && tctx.paramConstraints && tctx.paramConstraints.length > condParamBefore) {
                outConstraints.push(...tctx.paramConstraints.splice(condParamBefore));
            } else if (!condValid && tctx.paramConstraints) {
                tctx.paramConstraints.length = condParamBefore;
            }

            if (!condValid && tctx.inContractPredicate) return null;

            const thenLen = translateArrayLengthList(tctx, expr.then, contractId, functionName, constraintsTarget);
            const elseLen = translateArrayLengthList(tctx, expr.else, contractId, functionName, constraintsTarget);
            if (thenLen === null || elseLen === null) return null;

            let cond = rawCond;
            if (!condValid) {
                const seq = tctx.condCounter ?? 0;
                tctx.condCounter = seq + 1;
                markOverApprox(tctx);
                cond = ctx.Bool.const(`__cond_${seq}`);
            }
            return ctx.If(cond, thenLen, elseLen);
        }

        case "match": {
            if (expr.arms.length === 0) return null;

            const targetErrBefore = tctx.errors.length;
            const targetParamBefore = tctx.paramConstraints?.length ?? 0;
            const target = translateExpr(tctx, expr.target, contractId, functionName);
            tctx.errors.length = targetErrBefore;
            if (target !== null && outConstraints && outConstraints !== tctx.paramConstraints && tctx.paramConstraints && tctx.paramConstraints.length > targetParamBefore) {
                outConstraints.push(...tctx.paramConstraints.splice(targetParamBefore));
            } else if (target === null && tctx.paramConstraints) {
                tctx.paramConstraints.length = targetParamBefore;
            }

            const translateArmLen = (arm: { pattern: Pattern; body: Expression[] }, bindTarget: boolean, enumDef?: EnumDef): any | null => {
                const savedVars = new Map(tctx.variables);
                const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
                const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
                const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
                const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
                if (bindTarget && arm.pattern.kind === "binding" && target !== null) {
                    tctx.variables.set(arm.pattern.name, target);
                    if (enumDef) {
                        if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                        tctx.enumVarTypes.set(arm.pattern.name, enumDef);
                    }
                } else if (!bindTarget) {
                    deletePatternBindings(tctx, arm.pattern);
                }
                const armLen = translateArrayLengthList(tctx, arm.body, contractId, functionName, constraintsTarget);
                tctx.variables = savedVars;
                tctx.enumVarTypes = savedEnumTypes;
                tctx.recordVarTypes = savedRecordTypes;
                tctx.recordVarSmtPrefix = savedRecordPrefixes;
                tctx.arrayElementTypes = savedArrayElemTypes;
                return armLen;
            };

            if (target === null) {
                if (tctx.inContractPredicate) return null;
                const armLens: any[] = [];
                for (const arm of expr.arms) {
                    const len = translateArmLen(arm, false);
                    if (len === null) return null;
                    armLens.push(len);
                }
                markOverApprox(tctx);
                let result = armLens[armLens.length - 1]!;
                for (let i = armLens.length - 2; i >= 0; i--) {
                    const seq = tctx.condCounter ?? 0;
                    tctx.condCounter = seq + 1;
                    result = ctx.If(ctx.Bool.const(`__cond_${seq}`), armLens[i]!, result);
                }
                return result;
            }

            const valueArms: { condVal: any; arm: typeof expr.arms[number]; tagIndex?: number }[] = [];
            let defaultArm: typeof expr.arms[number] | null = null;
            let enumDef: EnumDef | undefined;
            let allModeled = true;

            for (const arm of expr.arms) {
                if (arm.pattern.kind === "literal_pattern") {
                    const litErr = tctx.errors.length;
                    const litVal = translateLiteral(tctx, arm.pattern.value, contractId, functionName);
                    tctx.errors.length = litErr;
                    if (litVal === null) {
                        allModeled = false;
                        break;
                    }
                    valueArms.push({ condVal: litVal, arm });
                } else if (arm.pattern.kind === "constructor" && arm.pattern.fields.length === 0) {
                    if (!enumDef) enumDef = resolveMatchEnumDef(tctx, expr);
                    if (!enumDef) {
                        allModeled = false;
                        break;
                    }
                    const tagIdx = enumDef.variants.findIndex(v => v.name === (arm.pattern as { kind: "constructor"; name: string }).name);
                    if (tagIdx < 0) {
                        allModeled = false;
                        break;
                    }
                    valueArms.push({ condVal: ctx.Int.val(tagIdx), arm, tagIndex: tagIdx });
                } else if (arm.pattern.kind === "wildcard" || arm.pattern.kind === "binding") {
                    defaultArm = arm;
                    break;
                } else {
                    allModeled = false;
                    break;
                }
            }

            if (allModeled) {
                let defaultLen: any | null = null;
                let remaining = valueArms;
                if (defaultArm) {
                    defaultLen = translateArmLen(defaultArm, true, enumDef);
                } else if (enumDef && valueArms.length > 0 && valueArms.every(a => a.tagIndex !== undefined)) {
                    const seenTags = new Set<number>();
                    const deduped: typeof valueArms = [];
                    for (const a of valueArms) {
                        if (!seenTags.has(a.tagIndex!)) {
                            seenTags.add(a.tagIndex!);
                            deduped.push(a);
                        }
                    }
                    if (seenTags.size === enumDef.variants.length) {
                        defaultLen = translateArmLen(deduped[deduped.length - 1]!.arm, false, enumDef);
                        remaining = deduped.slice(0, -1);
                    }
                }
                if (defaultLen !== null) {
                    let result = defaultLen;
                    for (let i = remaining.length - 1; i >= 0; i--) {
                        const a = remaining[i]!;
                        const armLen = translateArmLen(a.arm, false, enumDef);
                        if (armLen === null) return null;
                        result = ctx.If(target.eq(a.condVal), armLen, result);
                    }
                    return result;
                }
            }

            if (tctx.inContractPredicate) return null;
            const armLens: any[] = [];
            for (const arm of expr.arms) {
                const len = translateArmLen(arm, false);
                if (len === null) return null;
                armLens.push(len);
            }
            markOverApprox(tctx);
            let result = armLens[armLens.length - 1]!;
            for (let i = armLens.length - 2; i >= 0; i--) {
                const seq = tctx.condCounter ?? 0;
                tctx.condCounter = seq + 1;
                result = ctx.If(ctx.Bool.const(`__cond_${seq}`), armLens[i]!, result);
            }
            return result;
        }

        case "call": {
            if (expr.fn.kind !== "ident") return null;
            const calleeName = expr.fn.name;

            if (calleeName === "bytes_to_array" && expr.args.length === 1) {
                return translateBytesLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
            }

            if (calleeName === "array_push" && expr.args.length === 2) {
                const aLen = translateArrayLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                return aLen !== null ? aLen.add(ctx.Int.val(1)) : null;
            }

            if (calleeName === "array_pop" && expr.args.length === 1) {
                const aLen = translateArrayLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                return aLen !== null ? ctx.If(aLen.gt(zero), aLen.sub(ctx.Int.val(1)), zero) : null;
            }

            if (calleeName === "array_concat" && expr.args.length === 2) {
                const aLen = translateArrayLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                const bLen = translateArrayLengthExpr(tctx, expr.args[1]!, contractId, functionName, constraintsTarget);
                return aLen !== null && bLen !== null ? aLen.add(bLen) : null;
            }

            if (
                (calleeName === "array_sort" ||
                    calleeName === "array_sortBy" ||
                    calleeName === "array_reverse" ||
                    calleeName === "array_map" ||
                    calleeName === "array_set") &&
                expr.args.length >= 1
            ) {
                return translateArrayLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
            }

            if (calleeName === "array_filter" && expr.args.length === 2) {
                const aLen = translateArrayLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                const filteredLen = ctx.Int.const(`__arr_filter_len_${seq}`);
                constraintsTarget.push(filteredLen.ge(zero));
                if (aLen !== null) {
                    constraintsTarget.push(filteredLen.le(aLen));
                }
                return filteredLen;
            }

            if (calleeName === "array_slice" && expr.args.length === 3) {
                const aLen = translateArrayLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                if (aLen === null) return null;

                const errBefore = tctx.errors.length;
                const paramBefore = tctx.paramConstraints?.length ?? 0;
                const startZ3 = translateExpr(tctx, expr.args[1]!, contractId, functionName);
                const endZ3 = translateExpr(tctx, expr.args[2]!, contractId, functionName);
                tctx.errors.length = errBefore;

                if (
                    startZ3 !== null &&
                    endZ3 !== null &&
                    !isBoolSort(startZ3) &&
                    !isBoolSort(endZ3) &&
                    startZ3.sort?.name?.() === "Int" &&
                    endZ3.sort?.name?.() === "Int"
                ) {
                    if (outConstraints && outConstraints !== tctx.paramConstraints && tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                        outConstraints.push(...tctx.paramConstraints.splice(paramBefore));
                    }
                    // Fast path for the common prefix slice `array_slice(a, 0, end)`
                    if (expr.args[1]!.kind === "literal" && expr.args[1]!.value === 0) {
                        return ctx.If(endZ3.lt(zero), zero, ctx.If(endZ3.gt(aLen), aLen, endZ3));
                    }
                    const seq = tctx.builtinCounter ?? 0;
                    tctx.builtinCounter = seq + 1;
                    const sVar = ctx.Int.const(`__slice_s_${seq}`);
                    const eVar = ctx.Int.const(`__slice_e_${seq}`);
                    constraintsTarget.push(
                        sVar.eq(ctx.If(startZ3.lt(zero), zero, ctx.If(startZ3.gt(aLen), aLen, startZ3))),
                        eVar.eq(ctx.If(endZ3.lt(zero), zero, ctx.If(endZ3.gt(aLen), aLen, endZ3))),
                    );
                    return ctx.If(eVar.ge(sVar), eVar.sub(sVar), zero);
                }

                if (tctx.paramConstraints) tctx.paramConstraints.length = paramBefore;
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                const sliceLen = ctx.Int.const(`__arr_slice_len_${seq}`);
                constraintsTarget.push(sliceLen.ge(zero), sliceLen.le(aLen));
                return sliceLen;
            }

            // User-defined helper returning Array<T>: inline or apply modular postconditions
            if (!tctx.module) return null;
            const calleeDef = tctx.module.definitions.find(
                (d): d is FunctionDef => d.kind === "fn" && d.name === calleeName,
            );
            if (!calleeDef || expr.args.length !== calleeDef.params.length) return null;
            const resolvedCalleeRet = resolveParamType(calleeDef.returnType, tctx.module);
            if (resolvedCalleeRet?.kind !== "array") return null;

            const depth = tctx.callDepth ?? 0;
            const visited = tctx.visitedFunctions ?? new Set<string>();
            const canInline =
                calleeDef.effects.includes("pure") &&
                calleeDef.body.length > 0 &&
                depth < MAX_CALL_DEPTH &&
                !visited.has(calleeName);

            if (!canInline) {
                return translateModularArrayCalleeLength(
                    tctx,
                    expr,
                    calleeDef,
                    contractId,
                    functionName,
                    constraintsTarget,
                );
            }

            const savedVars = new Map(tctx.variables);
            const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
            const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
            const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
            const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
            const savedStringParams = tctx.stringParams ? new Set(tctx.stringParams) : undefined;
            const savedArrayParams = tctx.arrayParams ? new Set(tctx.arrayParams) : undefined;
            const savedBytesParams = tctx.bytesParams ? new Set(tctx.bytesParams) : undefined;
            const savedUnsupportedParams = tctx.unsupportedParams ? new Set(tctx.unsupportedParams) : undefined;
            const savedInContractPredicate = tctx.inContractPredicate;
            const savedDepth = tctx.callDepth;
            const savedVisited = tctx.visitedFunctions;

            const nextVars = new Map<string, any>();
            const nextEnumTypes = new Map<string, EnumDef>();
            const nextRecordTypes = new Map<string, RecordDef>();
            const nextRecordPrefixes = new Map<string, string>();
            const nextArrayElemTypes = new Map<string, TypeExpr>();
            const nextStringParams = new Set<string>();
            const nextArrayParams = new Set<string>();
            const nextBytesParams = new Set<string>();
            const nextUnsupportedParams = new Set<string>();
            let aborted = false;

            for (let i = 0; i < calleeDef.params.length; i++) {
                const param = calleeDef.params[i]!;
                const arg = expr.args[i]!;
                const resolvedType = resolveParamType(param.type, tctx.module);

                if (resolvedType?.kind === "basic" && resolvedType.name === "String") {
                    nextStringParams.add(param.name);
                    const lenExpr = resolveKnownLengthExpr(tctx, arg, "string");
                    if (lenExpr !== null) nextVars.set(`__str_len_${param.name}`, lenExpr);
                    const byteLenExpr = resolveKnownLengthExpr(tctx, arg, "string_byte");
                    if (byteLenExpr !== null) nextVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
                    continue;
                }
                if (resolvedType?.kind === "basic" && resolvedType.name === "Bytes") {
                    nextBytesParams.add(param.name);
                    const lenExpr = translateBytesLengthExpr(tctx, arg, contractId, functionName, constraintsTarget);
                    if (lenExpr !== null) nextVars.set(`__bytes_len_${param.name}`, lenExpr);
                    continue;
                }
                if (resolvedType?.kind === "array") {
                    nextArrayParams.add(param.name);
                    nextArrayElemTypes.set(param.name, resolvedType.element);
                    const lenExpr = translateArrayLengthExpr(tctx, arg, contractId, functionName, constraintsTarget);
                    if (lenExpr !== null) nextVars.set(`__arr_len_${param.name}`, lenExpr);
                    continue;
                }

                const errBefore = tctx.errors.length;
                const z3Arg = translateExpr(tctx, arg, contractId, functionName);
                tctx.errors.length = errBefore;
                if (z3Arg !== null) {
                    nextVars.set(param.name, z3Arg);
                    if (resolvedType?.kind === "named") {
                        const enumDef = findEnumDef(tctx.module, resolvedType.name);
                        if (isUnitEnumDef(enumDef)) nextEnumTypes.set(param.name, enumDef);
                    }
                } else {
                    const enumDefForParam =
                        resolvedType?.kind === "named" ? findEnumDef(tctx.module, resolvedType.name) : undefined;
                    const isScalarOrEnum =
                        (resolvedType?.kind === "basic" &&
                            (resolvedType.name === "Int" ||
                                resolvedType.name === "Int64" ||
                                resolvedType.name === "Float" ||
                                resolvedType.name === "Bool")) ||
                        isUnitEnumDef(enumDefForParam);
                    if (isScalarOrEnum) {
                        aborted = true;
                        break;
                    }
                    if (resolvedType?.kind === "named") {
                        const recDef = findRecordDef(tctx.module, resolvedType.name);
                        if (recDef) nextRecordTypes.set(param.name, recDef);
                    }
                    nextUnsupportedParams.add(param.name);
                }
            }

            if (aborted) {
                return translateModularArrayCalleeLength(
                    tctx,
                    expr,
                    calleeDef,
                    contractId,
                    functionName,
                    constraintsTarget,
                );
            }

            tctx.variables = nextVars;
            tctx.enumVarTypes = nextEnumTypes;
            tctx.recordVarTypes = nextRecordTypes;
            tctx.recordVarSmtPrefix = nextRecordPrefixes;
            tctx.arrayElementTypes = nextArrayElemTypes;
            tctx.stringParams = nextStringParams;
            tctx.arrayParams = nextArrayParams;
            tctx.bytesParams = nextBytesParams;
            tctx.unsupportedParams = nextUnsupportedParams;
            tctx.inContractPredicate = false;
            tctx.callDepth = depth + 1;
            tctx.visitedFunctions = new Set(visited);
            tctx.visitedFunctions.add(calleeName);

            const inlinedLen = translateArrayLengthList(
                tctx,
                calleeDef.body,
                contractId,
                functionName,
                constraintsTarget,
            );

            tctx.variables = savedVars;
            tctx.enumVarTypes = savedEnumTypes;
            tctx.recordVarTypes = savedRecordTypes;
            tctx.recordVarSmtPrefix = savedRecordPrefixes;
            tctx.arrayElementTypes = savedArrayElemTypes;
            tctx.stringParams = savedStringParams;
            tctx.arrayParams = savedArrayParams;
            tctx.bytesParams = savedBytesParams;
            tctx.unsupportedParams = savedUnsupportedParams;
            tctx.inContractPredicate = savedInContractPredicate;
            tctx.callDepth = savedDepth;
            tctx.visitedFunctions = savedVisited;

            if (inlinedLen !== null) return inlinedLen;
            return translateModularArrayCalleeLength(
                tctx,
                expr,
                calleeDef,
                contractId,
                functionName,
                constraintsTarget,
            );
        }

        default:
            return null;
    }
}

/**
 * Register `"result"` as an array variable with non-negative SMT length
 * `__arr_len_result >= 0` and translate an Array-returning function body into
 * SMT constraints binding `__arr_len_result` to the returned array's length.
 *
 * Enables postconditions referencing `array_length(result)` (such as
 * `array_length(result) <= cap` or `array_length(result) == array_length(xs)`)
 * to verify across both Tier-1 synchronous and Tier-2 Z3 solvers.
 *
 * @param tctx - Active translation context
 * @param body - Function body expressions
 * @param elementType - Element type of the returned `Array<T>`
 * @param contractId - Contract node ID for error attribution
 * @param functionName - Enclosing function name
 * @returns Array of Bool SMT constraints binding `__arr_len_result`, or `null` if body length could not be extracted
 */
export function translateArrayBodyLengthConstraints(
    tctx: TranslationContext,
    body: Expression[],
    elementType: TypeExpr,
    contractId: string,
    functionName: string,
): any[] | null {
    const { ctx } = tctx;
    if (!tctx.arrayParams) tctx.arrayParams = new Set();
    tctx.arrayParams.add("result");
    if (!tctx.arrayElementTypes) tctx.arrayElementTypes = new Map();
    tctx.arrayElementTypes.set("result", elementType);

    const resLenVar = ctx.Int.const("__arr_len_result");
    tctx.variables.set("__arr_len_result", resLenVar);
    if (!tctx.paramConstraints) tctx.paramConstraints = [];
    tctx.paramConstraints.push(resLenVar.ge(ctx.Int.val(0)));

    if (body.length === 0) return null;

    const localConstraints: any[] = [];
    const bodyLen = translateArrayLengthList(
        tctx,
        body,
        contractId,
        functionName,
        localConstraints,
    );
    if (bodyLen === null) return null;

    return [...localConstraints, resLenVar.eq(bodyLen)];
}

// ---------------------------------------------------------------------------
// Bytes-returning expression length tracking (`bytes_length(result)`)
// ---------------------------------------------------------------------------

/** Pure-JS UTF-8 byte length of a string (Node/browser/QuickJS compatible). */
function utf8ByteLength(str: string): number {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
            const next = str.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i++;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

function translateBytesLengthList(
    tctx: TranslationContext,
    exprs: Expression[],
    contractId: string,
    functionName: string,
    outConstraints?: any[],
): any | null {
    if (exprs.length === 0) return null;

    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
    const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
    const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;

    const constraintsTarget = outConstraints ?? (tctx.paramConstraints ??= []);
    for (let i = 0; i < exprs.length - 1; i++) {
        const e = exprs[i]!;
        if (e.kind === "let") {
            const errBefore = tctx.errors.length;
            applyLetBinding(
                tctx,
                { name: e.name, type: e.type, value: e.value },
                contractId,
                functionName,
                constraintsTarget,
            );
            tctx.errors.length = errBefore;
        }
    }

    const tailLen = translateBytesLengthExpr(
        tctx,
        exprs[exprs.length - 1]!,
        contractId,
        functionName,
        constraintsTarget,
    );

    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    tctx.recordVarTypes = savedRecordTypes;
    tctx.recordVarSmtPrefix = savedRecordPrefixes;
    tctx.arrayElementTypes = savedArrayElemTypes;

    return tailLen;
}

function translateModularBytesCalleeLength(
    callerTctx: TranslationContext,
    callExpr: Expression & { kind: "call" },
    calleeDef: FunctionDef,
    contractId: string,
    enclosingFnName: string,
    constraintsTarget: any[],
    allowInductiveSelf: boolean = false,
): any | null {
    const module = callerTctx.module;
    if (!module || calleeDef.params.length !== callExpr.args.length) return null;
    const calleeName = calleeDef.name;
    if (!allowInductiveSelf) {
        if (
            calleeName === enclosingFnName ||
            calleeCanReach(module, calleeName, enclosingFnName, callerTctx)
        ) {
            return null;
        }
    } else if (calleeName !== callerTctx.inductiveTargetFn) {
        return null;
    }

    const calleePosts = calleeDef.contracts.filter(c => c.kind === "post" && c.condition);
    if (calleePosts.length === 0) return null;

    const { ctx } = callerTctx;
    const seq = callerTctx.letCounter ?? 0;
    callerTctx.letCounter = seq + 1;
    const resLenVar = ctx.Int.const(`__call_bytes_len_${calleeName}_${seq}`);

    const calleeVars = new Map<string, any>();
    const calleeEnumTypes = new Map<string, EnumDef>();
    const calleeRecordTypes = new Map<string, RecordDef>();
    const calleeRecordPrefixes = new Map<string, string>();
    const calleeArrayElemTypes = new Map<string, TypeExpr>();
    const calleeStringParams = new Set<string>();
    const calleeArrayParams = new Set<string>();
    const calleeBytesParams = new Set<string>(["result"]);
    const calleeUnsupportedParams = new Set<string>();
    const out: any[] = [];

    calleeVars.set("__bytes_len_result", resLenVar);

    const savedErrLen = callerTctx.errors.length;
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = callExpr.args[i]!;
        const resolvedParamType = resolveParamType(param.type, module);

        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "String") {
            calleeStringParams.add(param.name);
            const lenExpr = resolveKnownLengthExpr(callerTctx, arg, "string");
            if (lenExpr !== null) calleeVars.set(`__str_len_${param.name}`, lenExpr);
            const byteLenExpr = resolveKnownLengthExpr(callerTctx, arg, "string_byte");
            if (byteLenExpr !== null) calleeVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
            continue;
        }
        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "Bytes") {
            calleeBytesParams.add(param.name);
            const lenExpr = translateBytesLengthExpr(callerTctx, arg, contractId, enclosingFnName, out);
            if (lenExpr !== null) calleeVars.set(`__bytes_len_${param.name}`, lenExpr);
            continue;
        }
        if (resolvedParamType?.kind === "array") {
            calleeArrayParams.add(param.name);
            calleeArrayElemTypes.set(param.name, resolvedParamType.element);
            const lenExpr = translateArrayLengthExpr(callerTctx, arg, contractId, enclosingFnName, out);
            if (lenExpr !== null) calleeVars.set(`__arr_len_${param.name}`, lenExpr);
            continue;
        }

        const z3Arg = translateExpr(callerTctx, arg, contractId, enclosingFnName);
        callerTctx.errors.length = savedErrLen;
        if (z3Arg !== null) {
            calleeVars.set(param.name, z3Arg);
            if (resolvedParamType?.kind === "named") {
                const enumDef = findEnumDef(module, resolvedParamType.name);
                if (isUnitEnumDef(enumDef)) calleeEnumTypes.set(param.name, enumDef);
            }
        } else {
            if (resolvedParamType?.kind === "named") {
                const recDef = findRecordDef(module, resolvedParamType.name);
                if (recDef) calleeRecordTypes.set(param.name, recDef);
            }
            calleeUnsupportedParams.add(param.name);
        }
    }

    const calleeTctx: TranslationContext = {
        ctx,
        variables: calleeVars,
        errors: [],
        module,
        callDepth: (callerTctx.callDepth ?? 0) + 1,
        visitedFunctions: new Set([...(callerTctx.visitedFunctions ?? []), calleeName]),
        paramConstraints: out,
        stringParams: calleeStringParams,
        arrayParams: calleeArrayParams,
        bytesParams: calleeBytesParams,
        unsupportedParams: calleeUnsupportedParams,
        enumVarTypes: calleeEnumTypes,
        recordVarTypes: calleeRecordTypes,
        recordVarSmtPrefix: calleeRecordPrefixes,
        arrayElementTypes: calleeArrayElemTypes,
        letCounter: callerTctx.letCounter ?? 0,
        condCounter: callerTctx.condCounter ?? 0,
        inContractPredicate: true,
    };

    const calleePres = calleeDef.contracts.filter(c => c.kind === "pre" && c.condition);
    const z3Pres: any[] = [];
    for (const pre of calleePres) {
        const z3Pre = translateExpr(calleeTctx, pre.condition!, pre.id, calleeName);
        calleeTctx.errors = [];
        if (z3Pre === null || !isBoolSort(z3Pre)) {
            callerTctx.letCounter = calleeTctx.letCounter;
            return null;
        }
        z3Pres.push(z3Pre);
    }

    const preConj =
        z3Pres.length === 0
            ? null
            : z3Pres.length === 1
                ? z3Pres[0]
                : ctx.And(...z3Pres);

    let addedPost = false;
    for (const post of calleePosts) {
        const z3Post = translateExpr(calleeTctx, post.condition!, post.id, calleeName);
        calleeTctx.errors = [];
        if (z3Post !== null && isBoolSort(z3Post)) {
            out.push(preConj !== null ? ctx.Implies(preConj, z3Post) : z3Post);
            addedPost = true;
        }
    }

    callerTctx.letCounter = calleeTctx.letCounter;
    callerTctx.condCounter = calleeTctx.condCounter;
    if (!addedPost) return null;

    markOverApprox(callerTctx);
    constraintsTarget.push(resLenVar.ge(ctx.Int.val(0)), ...out);
    return resLenVar;
}

/** Exact raw output length in bytes for literal `hmac_bytes_raw` algorithm names. */
function hmacBytesRawLiteralLength(algo: string): 32 | 16 | 0 {
    if (/^[sS][hH][aA]-?256$/.test(algo)) return 32;
    if (/^[mM][dD]5$/.test(algo)) return 16;
    return 0;
}

/**
 * Compute an SMT Int expression representing the byte length of a `Bytes`-valued
 * expression (`ident`, record field `access`, `bytes_empty`, `bytes_append`,
 * `bytes_slice`, `bytes_from_array`, `string_to_bytes`, `hmac_bytes_raw`,
 * `hmac_sha256_prepare`, `hmac_sha256_sign`, `hmac_sha256_sign_str`,
 * `if`/`else`, `match`, `block`, and pure or contracted user helper calls).
 *
 * @param tctx - Active translation context
 * @param expr - Bytes-valued AST expression
 * @param contractId - Contract node ID for error attribution
 * @param functionName - Enclosing function name
 * @param outConstraints - Optional constraint sink instead of `tctx.paramConstraints`
 * @returns SMT Int expression for the byte length, or `null` if unmodeled
 */
export function translateBytesLengthExpr(
    tctx: TranslationContext,
    expr: Expression,
    contractId: string,
    functionName: string,
    outConstraints?: any[],
): any | null {
    const { ctx } = tctx;
    const constraintsTarget = outConstraints ?? (tctx.paramConstraints ??= []);
    const zero = ctx.Int.val(0);

    switch (expr.kind) {
        case "ident":
            return tctx.variables.get(`__bytes_len_${expr.name}`) ?? null;

        case "access": {
            const resAcc = resolveAccessChain(tctx, expr);
            if (!resAcc) return null;
            const existing = tctx.variables.get(`__bytes_len_${resAcc.varName}`);
            if (existing !== undefined) return existing;
            if (resAcc.fieldType?.kind === "basic" && resAcc.fieldType.name === "Bytes") {
                return getOrCreateFieldLengthVar(tctx, "__bytes_len_", resAcc.varName, resAcc.smtName);
            }
            return null;
        }

        case "block":
            return translateBytesLengthList(tctx, expr.body, contractId, functionName, constraintsTarget);

        case "if": {
            if (!expr.else || expr.else.length === 0) return null;

            const condErrBefore = tctx.errors.length;
            const condParamBefore = tctx.paramConstraints?.length ?? 0;
            const rawCond = translateBranchCondition(tctx, expr.condition, contractId, functionName);
            tctx.errors.length = condErrBefore;
            const condValid = rawCond !== null && isBoolSort(rawCond);

            if (condValid && outConstraints && outConstraints !== tctx.paramConstraints && tctx.paramConstraints && tctx.paramConstraints.length > condParamBefore) {
                outConstraints.push(...tctx.paramConstraints.splice(condParamBefore));
            } else if (!condValid && tctx.paramConstraints) {
                tctx.paramConstraints.length = condParamBefore;
            }

            if (!condValid && tctx.inContractPredicate) return null;

            const thenLen = translateBytesLengthList(tctx, expr.then, contractId, functionName, constraintsTarget);
            const elseLen = translateBytesLengthList(tctx, expr.else, contractId, functionName, constraintsTarget);
            if (thenLen === null || elseLen === null) return null;

            let cond = rawCond;
            if (!condValid) {
                const seq = tctx.condCounter ?? 0;
                tctx.condCounter = seq + 1;
                markOverApprox(tctx);
                cond = ctx.Bool.const(`__cond_${seq}`);
            }
            return ctx.If(cond, thenLen, elseLen);
        }

        case "match": {
            if (expr.arms.length === 0) return null;

            const targetErrBefore = tctx.errors.length;
            const targetParamBefore = tctx.paramConstraints?.length ?? 0;
            const target = translateExpr(tctx, expr.target, contractId, functionName);
            tctx.errors.length = targetErrBefore;
            if (target !== null && outConstraints && outConstraints !== tctx.paramConstraints && tctx.paramConstraints && tctx.paramConstraints.length > targetParamBefore) {
                outConstraints.push(...tctx.paramConstraints.splice(targetParamBefore));
            } else if (target === null && tctx.paramConstraints) {
                tctx.paramConstraints.length = targetParamBefore;
            }

            const translateArmLen = (arm: { pattern: Pattern; body: Expression[] }, bindTarget: boolean, enumDef?: EnumDef): any | null => {
                const savedVars = new Map(tctx.variables);
                const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
                const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
                const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
                const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
                if (bindTarget && arm.pattern.kind === "binding" && target !== null) {
                    tctx.variables.set(arm.pattern.name, target);
                    if (enumDef) {
                        if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                        tctx.enumVarTypes.set(arm.pattern.name, enumDef);
                    }
                } else if (!bindTarget) {
                    deletePatternBindings(tctx, arm.pattern);
                }
                const armLen = translateBytesLengthList(tctx, arm.body, contractId, functionName, constraintsTarget);
                tctx.variables = savedVars;
                tctx.enumVarTypes = savedEnumTypes;
                tctx.recordVarTypes = savedRecordTypes;
                tctx.recordVarSmtPrefix = savedRecordPrefixes;
                tctx.arrayElementTypes = savedArrayElemTypes;
                return armLen;
            };

            if (target === null) {
                if (tctx.inContractPredicate) return null;
                const armLens: any[] = [];
                for (const arm of expr.arms) {
                    const len = translateArmLen(arm, false);
                    if (len === null) return null;
                    armLens.push(len);
                }
                markOverApprox(tctx);
                let result = armLens[armLens.length - 1]!;
                for (let i = armLens.length - 2; i >= 0; i--) {
                    const seq = tctx.condCounter ?? 0;
                    tctx.condCounter = seq + 1;
                    result = ctx.If(ctx.Bool.const(`__cond_${seq}`), armLens[i]!, result);
                }
                return result;
            }

            const valueArms: { condVal: any; arm: typeof expr.arms[number]; tagIndex?: number }[] = [];
            let defaultArm: typeof expr.arms[number] | null = null;
            let enumDef: EnumDef | undefined;
            let allModeled = true;

            for (const arm of expr.arms) {
                if (arm.pattern.kind === "literal_pattern") {
                    const litErr = tctx.errors.length;
                    const litVal = translateLiteral(tctx, arm.pattern.value, contractId, functionName);
                    tctx.errors.length = litErr;
                    if (litVal === null) {
                        allModeled = false;
                        break;
                    }
                    valueArms.push({ condVal: litVal, arm });
                } else if (arm.pattern.kind === "constructor" && arm.pattern.fields.length === 0) {
                    if (!enumDef) enumDef = resolveMatchEnumDef(tctx, expr);
                    if (!enumDef) {
                        allModeled = false;
                        break;
                    }
                    const tagIdx = enumDef.variants.findIndex(v => v.name === (arm.pattern as { kind: "constructor"; name: string }).name);
                    if (tagIdx < 0) {
                        allModeled = false;
                        break;
                    }
                    valueArms.push({ condVal: ctx.Int.val(tagIdx), arm, tagIndex: tagIdx });
                } else if (arm.pattern.kind === "wildcard" || arm.pattern.kind === "binding") {
                    defaultArm = arm;
                    break;
                } else {
                    allModeled = false;
                    break;
                }
            }

            if (allModeled) {
                let defaultLen: any | null = null;
                let remaining = valueArms;
                if (defaultArm) {
                    defaultLen = translateArmLen(defaultArm, true, enumDef);
                } else if (enumDef && valueArms.length > 0 && valueArms.every(a => a.tagIndex !== undefined)) {
                    const seenTags = new Set<number>();
                    const deduped: typeof valueArms = [];
                    for (const a of valueArms) {
                        if (!seenTags.has(a.tagIndex!)) {
                            seenTags.add(a.tagIndex!);
                            deduped.push(a);
                        }
                    }
                    if (seenTags.size === enumDef.variants.length) {
                        defaultLen = translateArmLen(deduped[deduped.length - 1]!.arm, false, enumDef);
                        remaining = deduped.slice(0, -1);
                    }
                }
                if (defaultLen !== null) {
                    let result = defaultLen;
                    for (let i = remaining.length - 1; i >= 0; i--) {
                        const a = remaining[i]!;
                        const armLen = translateArmLen(a.arm, false, enumDef);
                        if (armLen === null) return null;
                        result = ctx.If(target.eq(a.condVal), armLen, result);
                    }
                    return result;
                }
            }

            if (tctx.inContractPredicate) return null;
            const armLens: any[] = [];
            for (const arm of expr.arms) {
                const len = translateArmLen(arm, false);
                if (len === null) return null;
                armLens.push(len);
            }
            markOverApprox(tctx);
            let result = armLens[armLens.length - 1]!;
            for (let i = armLens.length - 2; i >= 0; i--) {
                const seq = tctx.condCounter ?? 0;
                tctx.condCounter = seq + 1;
                result = ctx.If(ctx.Bool.const(`__cond_${seq}`), armLens[i]!, result);
            }
            return result;
        }

        case "call": {
            if (expr.fn.kind !== "ident") return null;
            const calleeName = expr.fn.name;

            if (calleeName === "bytes_empty" && expr.args.length === 0) {
                return zero;
            }

            if (calleeName === "bytes_append" && expr.args.length === 2) {
                const aLen = translateBytesLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                const bLen = translateBytesLengthExpr(tctx, expr.args[1]!, contractId, functionName, constraintsTarget);
                return aLen !== null && bLen !== null ? aLen.add(bLen) : null;
            }

            if (calleeName === "bytes_slice" && expr.args.length === 3) {
                const bLen = translateBytesLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                if (bLen === null) return null;

                const errBefore = tctx.errors.length;
                const paramBefore = tctx.paramConstraints?.length ?? 0;
                const startZ3 = translateExpr(tctx, expr.args[1]!, contractId, functionName);
                const endZ3 = translateExpr(tctx, expr.args[2]!, contractId, functionName);
                tctx.errors.length = errBefore;

                if (
                    startZ3 !== null &&
                    endZ3 !== null &&
                    !isBoolSort(startZ3) &&
                    !isBoolSort(endZ3) &&
                    startZ3.sort?.name?.() === "Int" &&
                    endZ3.sort?.name?.() === "Int"
                ) {
                    if (outConstraints && outConstraints !== tctx.paramConstraints && tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                        outConstraints.push(...tctx.paramConstraints.splice(paramBefore));
                    }
                    // Fast path for prefix slice `bytes_slice(b, 0, end)`
                    if (expr.args[1]!.kind === "literal" && expr.args[1]!.value === 0) {
                        return ctx.If(endZ3.lt(zero), zero, ctx.If(endZ3.gt(bLen), bLen, endZ3));
                    }
                    const seq = tctx.builtinCounter ?? 0;
                    tctx.builtinCounter = seq + 1;
                    const sVar = ctx.Int.const(`__bslice_s_${seq}`);
                    const eVar = ctx.Int.const(`__bslice_e_${seq}`);
                    constraintsTarget.push(
                        sVar.eq(ctx.If(startZ3.lt(zero), zero, ctx.If(startZ3.gt(bLen), bLen, startZ3))),
                        eVar.eq(ctx.If(endZ3.lt(zero), zero, ctx.If(endZ3.gt(bLen), bLen, endZ3))),
                    );
                    return ctx.If(eVar.ge(sVar), eVar.sub(sVar), zero);
                }

                if (tctx.paramConstraints) tctx.paramConstraints.length = paramBefore;
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                const sliceLen = ctx.Int.const(`__bytes_slice_len_${seq}`);
                constraintsTarget.push(sliceLen.ge(zero), sliceLen.le(bLen));
                return sliceLen;
            }

            if (calleeName === "bytes_from_array" && expr.args.length === 1) {
                const arrLen = translateArrayLengthExpr(tctx, expr.args[0]!, contractId, functionName, constraintsTarget);
                if (arrLen !== null) return arrLen;
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                const v = ctx.Int.const(`__bytes_from_arr_len_${seq}`);
                constraintsTarget.push(v.ge(zero));
                return v;
            }

            if (calleeName === "string_to_bytes" && expr.args.length === 1) {
                const arg = expr.args[0]!;
                if (arg.kind === "literal" && typeof arg.value === "string") {
                    return ctx.Int.val(utf8ByteLength(arg.value));
                }
                const knownByteLen = resolveKnownLengthExpr(tctx, arg, "string_byte");
                if (knownByteLen !== null) return knownByteLen;
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                const v = ctx.Int.const(`__str_to_bytes_len_${seq}`);
                constraintsTarget.push(v.ge(zero));
                return v;
            }

            if (calleeName === "hmac_sha256_prepare" && expr.args.length === 1) {
                return ctx.Int.val(64);
            }

            if (
                (calleeName === "hmac_sha256_sign" || calleeName === "hmac_sha256_sign_str") &&
                expr.args.length === 2
            ) {
                const keyLen = translateBytesLengthExpr(
                    tctx,
                    expr.args[0]!,
                    contractId,
                    functionName,
                    constraintsTarget,
                );
                if (keyLen !== null) {
                    return ctx.If(keyLen.eq(ctx.Int.val(64)), ctx.Int.val(32), zero);
                }
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                const v = ctx.Int.const(`__hmac_sha256_sign_len_${seq}`);
                constraintsTarget.push(
                    v.ge(zero),
                    v.le(ctx.Int.val(32)),
                    ctx.Or(v.eq(zero), v.eq(ctx.Int.val(32))),
                );
                return v;
            }

            if (calleeName === "hmac_bytes_raw" && expr.args.length === 3) {
                const algoArg = expr.args[0]!;
                if (algoArg.kind === "literal" && typeof algoArg.value === "string") {
                    return ctx.Int.val(hmacBytesRawLiteralLength(algoArg.value));
                }
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                const v = ctx.Int.const(`__hmac_bytes_len_${seq}`);
                constraintsTarget.push(
                    v.ge(zero),
                    v.le(ctx.Int.val(32)),
                    ctx.Or(v.eq(zero), v.eq(ctx.Int.val(16)), v.eq(ctx.Int.val(32))),
                );
                return v;
            }

            // User-defined helper returning Bytes: inline or apply modular/inductive postconditions
            if (!tctx.module) return null;
            const calleeDef = tctx.module.definitions.find(
                (d): d is FunctionDef => d.kind === "fn" && d.name === calleeName,
            );
            if (!calleeDef || expr.args.length !== calleeDef.params.length) return null;
            const resolvedCalleeRet = resolveParamType(calleeDef.returnType, tctx.module);
            if (resolvedCalleeRet?.kind !== "basic" || resolvedCalleeRet.name !== "Bytes") return null;

            if (tctx.inductiveTargetFn !== undefined && calleeName === tctx.inductiveTargetFn) {
                return translateModularBytesCalleeLength(
                    tctx,
                    expr,
                    calleeDef,
                    contractId,
                    functionName,
                    constraintsTarget,
                    true,
                );
            }

            const depth = tctx.callDepth ?? 0;
            const visited = tctx.visitedFunctions ?? new Set<string>();
            const canInline =
                calleeDef.effects.includes("pure") &&
                calleeDef.body.length > 0 &&
                depth < MAX_CALL_DEPTH &&
                !visited.has(calleeName);

            if (!canInline) {
                return translateModularBytesCalleeLength(
                    tctx,
                    expr,
                    calleeDef,
                    contractId,
                    functionName,
                    constraintsTarget,
                );
            }

            const savedVars = new Map(tctx.variables);
            const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
            const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
            const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
            const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
            const savedStringParams = tctx.stringParams ? new Set(tctx.stringParams) : undefined;
            const savedArrayParams = tctx.arrayParams ? new Set(tctx.arrayParams) : undefined;
            const savedBytesParams = tctx.bytesParams ? new Set(tctx.bytesParams) : undefined;
            const savedUnsupportedParams = tctx.unsupportedParams ? new Set(tctx.unsupportedParams) : undefined;
            const savedInContractPredicate = tctx.inContractPredicate;
            const savedDepth = tctx.callDepth;
            const savedVisited = tctx.visitedFunctions;

            const nextVars = new Map<string, any>();
            const nextEnumTypes = new Map<string, EnumDef>();
            const nextRecordTypes = new Map<string, RecordDef>();
            const nextRecordPrefixes = new Map<string, string>();
            const nextArrayElemTypes = new Map<string, TypeExpr>();
            const nextStringParams = new Set<string>();
            const nextArrayParams = new Set<string>();
            const nextBytesParams = new Set<string>();
            const nextUnsupportedParams = new Set<string>();
            let aborted = false;

            for (let i = 0; i < calleeDef.params.length; i++) {
                const param = calleeDef.params[i]!;
                const arg = expr.args[i]!;
                const resolvedType = resolveParamType(param.type, tctx.module);

                if (resolvedType?.kind === "basic" && resolvedType.name === "String") {
                    nextStringParams.add(param.name);
                    const lenExpr = resolveKnownLengthExpr(tctx, arg, "string");
                    if (lenExpr !== null) nextVars.set(`__str_len_${param.name}`, lenExpr);
                    const byteLenExpr = resolveKnownLengthExpr(tctx, arg, "string_byte");
                    if (byteLenExpr !== null) nextVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
                    continue;
                }
                if (resolvedType?.kind === "basic" && resolvedType.name === "Bytes") {
                    nextBytesParams.add(param.name);
                    const lenExpr = translateBytesLengthExpr(tctx, arg, contractId, functionName, constraintsTarget);
                    if (lenExpr !== null) nextVars.set(`__bytes_len_${param.name}`, lenExpr);
                    continue;
                }
                if (resolvedType?.kind === "array") {
                    nextArrayParams.add(param.name);
                    nextArrayElemTypes.set(param.name, resolvedType.element);
                    const lenExpr = translateArrayLengthExpr(tctx, arg, contractId, functionName, constraintsTarget);
                    if (lenExpr !== null) nextVars.set(`__arr_len_${param.name}`, lenExpr);
                    continue;
                }

                const errBefore = tctx.errors.length;
                const z3Arg = translateExpr(tctx, arg, contractId, functionName);
                tctx.errors.length = errBefore;
                if (z3Arg !== null) {
                    nextVars.set(param.name, z3Arg);
                    if (resolvedType?.kind === "named") {
                        const enumDef = findEnumDef(tctx.module, resolvedType.name);
                        if (isUnitEnumDef(enumDef)) nextEnumTypes.set(param.name, enumDef);
                    }
                } else {
                    const enumDefForParam =
                        resolvedType?.kind === "named" ? findEnumDef(tctx.module, resolvedType.name) : undefined;
                    const isScalarOrEnum =
                        (resolvedType?.kind === "basic" &&
                            (resolvedType.name === "Int" ||
                                resolvedType.name === "Int64" ||
                                resolvedType.name === "Float" ||
                                resolvedType.name === "Bool")) ||
                        isUnitEnumDef(enumDefForParam);
                    if (isScalarOrEnum) {
                        aborted = true;
                        break;
                    }
                    if (resolvedType?.kind === "named") {
                        const recDef = findRecordDef(tctx.module, resolvedType.name);
                        if (recDef) nextRecordTypes.set(param.name, recDef);
                    }
                    nextUnsupportedParams.add(param.name);
                }
            }

            if (aborted) {
                return translateModularBytesCalleeLength(
                    tctx,
                    expr,
                    calleeDef,
                    contractId,
                    functionName,
                    constraintsTarget,
                );
            }

            tctx.variables = nextVars;
            tctx.enumVarTypes = nextEnumTypes;
            tctx.recordVarTypes = nextRecordTypes;
            tctx.recordVarSmtPrefix = nextRecordPrefixes;
            tctx.arrayElementTypes = nextArrayElemTypes;
            tctx.stringParams = nextStringParams;
            tctx.arrayParams = nextArrayParams;
            tctx.bytesParams = nextBytesParams;
            tctx.unsupportedParams = nextUnsupportedParams;
            tctx.inContractPredicate = false;
            tctx.callDepth = depth + 1;
            tctx.visitedFunctions = new Set(visited);
            tctx.visitedFunctions.add(calleeName);

            const inlinedLen = translateBytesLengthList(
                tctx,
                calleeDef.body,
                contractId,
                functionName,
                constraintsTarget,
            );

            tctx.variables = savedVars;
            tctx.enumVarTypes = savedEnumTypes;
            tctx.recordVarTypes = savedRecordTypes;
            tctx.recordVarSmtPrefix = savedRecordPrefixes;
            tctx.arrayElementTypes = savedArrayElemTypes;
            tctx.stringParams = savedStringParams;
            tctx.arrayParams = savedArrayParams;
            tctx.bytesParams = savedBytesParams;
            tctx.unsupportedParams = savedUnsupportedParams;
            tctx.inContractPredicate = savedInContractPredicate;
            tctx.callDepth = savedDepth;
            tctx.visitedFunctions = savedVisited;

            if (inlinedLen !== null) return inlinedLen;
            return translateModularBytesCalleeLength(
                tctx,
                expr,
                calleeDef,
                contractId,
                functionName,
                constraintsTarget,
            );
        }

        default:
            return null;
    }
}

/**
 * Register `"result"` as a `Bytes` variable with non-negative SMT length
 * `__bytes_len_result >= 0` and translate a `Bytes`-returning function body
 * into SMT constraints binding `__bytes_len_result` to the returned buffer's
 * byte length.
 *
 * Enables postconditions referencing `bytes_length(result)` (such as
 * `bytes_length(result) <= cap` or `bytes_length(result) == bytes_length(a) + bytes_length(b)`)
 * to verify across both Tier-1 synchronous and Tier-2 Z3 solvers.
 *
 * @param tctx - Active translation context
 * @param body - Function body expressions
 * @param contractId - Contract node ID for error attribution
 * @param functionName - Enclosing function name
 * @returns Array of Bool SMT constraints binding `__bytes_len_result`, or `null` if body length could not be extracted
 */
export function translateBytesBodyLengthConstraints(
    tctx: TranslationContext,
    body: Expression[],
    contractId: string,
    functionName: string,
): any[] | null {
    const { ctx } = tctx;
    if (!tctx.bytesParams) tctx.bytesParams = new Set();
    tctx.bytesParams.add("result");

    const resLenVar = ctx.Int.const("__bytes_len_result");
    tctx.variables.set("__bytes_len_result", resLenVar);
    if (!tctx.paramConstraints) tctx.paramConstraints = [];
    tctx.paramConstraints.push(resLenVar.ge(ctx.Int.val(0)));

    if (body.length === 0) return null;

    const localConstraints: any[] = [];
    const bodyLen = translateBytesLengthList(
        tctx,
        body,
        contractId,
        functionName,
        localConstraints,
    );
    if (bodyLen === null) return null;

    return [...localConstraints, resLenVar.eq(bodyLen)];
}

function emitRecordCopyConstraints(
    tctx: TranslationContext,
    srcVarPrefix: string,
    srcSmtPrefix: string,
    srcIsBacked: boolean,
    recordDef: RecordDef,
    targetPrefix: string,
    seenRecords: Set<string>,
): any[] {
    const { ctx } = tctx;
    const out: any[] = [];

    for (const fieldDef of recordDef.fields) {
        const dstVarName = `${targetPrefix}.${fieldDef.name}`;
        const srcVarName = `${srcVarPrefix}.${fieldDef.name}`;
        const srcSmtName = `${srcSmtPrefix}.${fieldDef.name}`;
        const ft = resolveParamType(fieldDef.type, tctx.module);
        if (!ft) continue;

        if (ft.kind === "basic" && ft.name === "String") {
            let srcLen = tctx.variables.get(`__str_len_${srcVarName}`);
            if (srcLen === undefined && srcIsBacked) {
                srcLen = getOrCreateFieldLengthVar(tctx, "__str_len_", srcVarName, srcSmtName);
            }
            if (srcLen !== undefined) {
                const dstLen = getOrCreateFieldLengthVar(tctx, "__str_len_", dstVarName, dstVarName);
                out.push(dstLen.eq(srcLen));
            }
            let srcByteLen = tctx.variables.get(`__str_byte_len_${srcVarName}`);
            if (srcByteLen === undefined && srcIsBacked) {
                srcByteLen = getOrCreateFieldLengthVar(tctx, "__str_byte_len_", srcVarName, srcSmtName);
            }
            if (srcByteLen !== undefined) {
                const dstByteLen = getOrCreateFieldLengthVar(tctx, "__str_byte_len_", dstVarName, dstVarName);
                out.push(dstByteLen.eq(srcByteLen));
            }
            continue;
        }

        if (ft.kind === "basic" && ft.name === "Bytes") {
            let srcLen = tctx.variables.get(`__bytes_len_${srcVarName}`);
            if (srcLen === undefined && srcIsBacked) {
                srcLen = getOrCreateFieldLengthVar(tctx, "__bytes_len_", srcVarName, srcSmtName);
            }
            if (srcLen !== undefined) {
                const dstLen = getOrCreateFieldLengthVar(tctx, "__bytes_len_", dstVarName, dstVarName);
                out.push(dstLen.eq(srcLen));
            }
            continue;
        }

        if (ft.kind === "array") {
            let srcLen = tctx.variables.get(`__arr_len_${srcVarName}`);
            if (srcLen === undefined && srcIsBacked) {
                srcLen = getOrCreateFieldLengthVar(tctx, "__arr_len_", srcVarName, srcSmtName);
            }
            if (srcLen !== undefined) {
                const dstLen = getOrCreateFieldLengthVar(tctx, "__arr_len_", dstVarName, dstVarName);
                out.push(dstLen.eq(srcLen));
            }
            continue;
        }

        if (ft.kind === "named") {
            const nestedRec = findRecordDef(tctx.module, ft.name);
            if (nestedRec && !seenRecords.has(nestedRec.name)) {
                const nextSeen = new Set(seenRecords);
                nextSeen.add(nestedRec.name);
                out.push(
                    ...emitRecordCopyConstraints(
                        tctx,
                        srcVarName,
                        srcSmtName,
                        srcIsBacked,
                        nestedRec,
                        dstVarName,
                        nextSeen,
                    ),
                );
                continue;
            }
        }

        const dstVar = tctx.variables.get(dstVarName);
        if (!dstVar) continue;

        let srcVal = tctx.variables.get(srcVarName);
        if (srcVal === undefined && srcIsBacked) {
            if (ft.kind === "basic") {
                if (ft.name === "Bool") srcVal = ctx.Bool.const(srcSmtName);
                else if (ft.name === "Float") srcVal = ctx.Real.const(srcSmtName);
                else if (ft.name === "Int" || ft.name === "Int64") srcVal = ctx.Int.const(srcSmtName);
                if (srcVal !== undefined) tctx.variables.set(srcVarName, srcVal);
            } else if (ft.kind === "named") {
                const enumDef = findEnumDef(tctx.module, ft.name);
                if (isUnitEnumDef(enumDef)) {
                    srcVal = ctx.Int.const(srcSmtName);
                    tctx.variables.set(srcVarName, srcVal);
                    if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                    tctx.enumVarTypes.set(srcVarName, enumDef);
                    out.push(
                        srcVal.ge(ctx.Int.val(0)),
                        srcVal.lt(ctx.Int.val(enumDef.variants.length)),
                    );
                }
            }
        }

        if (srcVal !== undefined) {
            const eq = buildFieldEq(tctx, dstVar, srcVal);
            if (eq !== null) out.push(eq);
        }
    }

    return out;
}

function emitRecordListConstraints(
    tctx: TranslationContext,
    exprs: Expression[],
    recordDef: RecordDef,
    targetPrefix: string,
    contractId: string,
    functionName: string,
    seenRecords: Set<string>,
): any[] {
    if (exprs.length === 0) return [];

    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
    const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
    const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;

    const localConstraints: any[] = [];
    for (let i = 0; i < exprs.length - 1; i++) {
        const e = exprs[i]!;
        if (e.kind === "let") {
            // Preserve per-branch field constraints for let-bound records from if/match/block/call
            if (
                e.value.kind === "if" ||
                e.value.kind === "match" ||
                e.value.kind === "block" ||
                e.value.kind === "call"
            ) {
                const rawLetType = e.type ?? inferFallbackLetType(e.value, tctx.module, tctx);
                const resolvedLetType = resolveParamType(rawLetType, tctx.module);
                const letRec =
                    resolvedLetType?.kind === "named"
                        ? findRecordDef(tctx.module, resolvedLetType.name)
                        : undefined;
                if (letRec) {
                    const errBefore = tctx.errors.length;
                    const paramBefore = tctx.paramConstraints?.length ?? 0;
                    const seq = tctx.letCounter ?? 0;
                    tctx.letCounter = seq + 1;
                    const freshPrefix = `__let_${e.name}_${seq}`;

                    // Evaluate value BEFORE overwriting any shadowed binding of `e.name`
                    const tempTarget = `__let_tmp_${seq}`;
                    registerRecordResultVariables(tctx, letRec, tempTarget, freshPrefix, new Set());
                    const letRecConstraints = emitRecordValueConstraints(
                        tctx,
                        e.value,
                        letRec,
                        tempTarget,
                        contractId,
                        functionName,
                        new Set([letRec.name]),
                    );
                    tctx.errors.length = errBefore;

                    // Move tempTarget.* bindings onto e.name.* if constraints succeeded
                    const tmpDot = `${tempTarget}.`;
                    const tmpStr = `__str_len_${tempTarget}.`;
                    const tmpStrByte = `__str_byte_len_${tempTarget}.`;
                    const tmpArr = `__arr_len_${tempTarget}.`;
                    const tmpBytes = `__bytes_len_${tempTarget}.`;
                    const movedVars: [string, any][] = [];
                    const movedEnums: [string, EnumDef][] = [];
                    for (const [k, v] of [...tctx.variables.entries()]) {
                        if (k.startsWith(tmpDot)) {
                            movedVars.push([`${e.name}.${k.slice(tmpDot.length)}`, v]);
                            tctx.variables.delete(k);
                        } else if (k.startsWith(tmpStr)) {
                            movedVars.push([`__str_len_${e.name}.${k.slice(tmpStr.length)}`, v]);
                            tctx.variables.delete(k);
                        } else if (k.startsWith(tmpStrByte)) {
                            movedVars.push([`__str_byte_len_${e.name}.${k.slice(tmpStrByte.length)}`, v]);
                            tctx.variables.delete(k);
                        } else if (k.startsWith(tmpArr)) {
                            movedVars.push([`__arr_len_${e.name}.${k.slice(tmpArr.length)}`, v]);
                            tctx.variables.delete(k);
                        } else if (k.startsWith(tmpBytes)) {
                            movedVars.push([`__bytes_len_${e.name}.${k.slice(tmpBytes.length)}`, v]);
                            tctx.variables.delete(k);
                        }
                    }
                    if (tctx.enumVarTypes) {
                        for (const [k, v] of [...tctx.enumVarTypes.entries()]) {
                            if (k.startsWith(tmpDot)) {
                                movedEnums.push([`${e.name}.${k.slice(tmpDot.length)}`, v]);
                                tctx.enumVarTypes.delete(k);
                            }
                        }
                    }
                    tctx.recordVarTypes?.delete(tempTarget);
                    tctx.recordVarSmtPrefix?.delete(tempTarget);

                    if (letRecConstraints.length > 0) {
                        clearRecordFieldVars(tctx, e.name);
                        tctx.variables.delete(e.name);
                        tctx.variables.delete(`__str_len_${e.name}`);
                        tctx.variables.delete(`__str_byte_len_${e.name}`);
                        tctx.variables.delete(`__str_byte_len_ident_${e.name}`);
                        tctx.variables.delete(`__arr_len_${e.name}`);
                        tctx.variables.delete(`__bytes_len_${e.name}`);
                        tctx.variables.delete(`__json_len_ident_${e.name}`);
                        tctx.enumVarTypes?.delete(e.name);
                        tctx.arrayElementTypes?.delete(e.name);
                        if (!tctx.recordVarTypes) tctx.recordVarTypes = new Map();
                        if (!tctx.recordVarSmtPrefix) tctx.recordVarSmtPrefix = new Map();
                        tctx.recordVarTypes.set(e.name, letRec);
                        tctx.recordVarSmtPrefix.set(e.name, freshPrefix);
                        for (const [k, v] of movedVars) tctx.variables.set(k, v);
                        if (movedEnums.length > 0) {
                            if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                            for (const [k, v] of movedEnums) tctx.enumVarTypes.set(k, v);
                        }
                        if (tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                            localConstraints.push(...tctx.paramConstraints.splice(paramBefore));
                        }
                        localConstraints.push(...letRecConstraints);
                        continue;
                    }
                    if (tctx.paramConstraints) tctx.paramConstraints.length = paramBefore;
                }
            }

            const errBefore = tctx.errors.length;
            const paramBefore = tctx.paramConstraints?.length ?? 0;
            applyLetBinding(
                tctx,
                { name: e.name, type: e.type, value: e.value },
                contractId,
                functionName,
                localConstraints,
            );
            tctx.errors.length = errBefore;
            if (tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                localConstraints.push(...tctx.paramConstraints.splice(paramBefore));
            }
        }
    }

    const tailParamBefore = tctx.paramConstraints?.length ?? 0;
    const tailConstraints = emitRecordValueConstraints(
        tctx,
        exprs[exprs.length - 1]!,
        recordDef,
        targetPrefix,
        contractId,
        functionName,
        seenRecords,
    );
    const tailAux =
        tctx.paramConstraints && tctx.paramConstraints.length > tailParamBefore
            ? tctx.paramConstraints.splice(tailParamBefore)
            : [];

    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    tctx.recordVarTypes = savedRecordTypes;
    tctx.recordVarSmtPrefix = savedRecordPrefixes;
    tctx.arrayElementTypes = savedArrayElemTypes;

    if (tailConstraints.length === 0) return [];
    return [...localConstraints, ...tailAux, ...tailConstraints];
}

function emitModularRecordCalleeConstraints(
    callerTctx: TranslationContext,
    callExpr: Expression & { kind: "call" },
    calleeDef: FunctionDef,
    recordDef: RecordDef,
    targetPrefix: string,
    contractId: string,
    enclosingFnName: string,
    allowInductiveSelf: boolean = false,
): any[] {
    const module = callerTctx.module;
    if (!module || calleeDef.params.length !== callExpr.args.length) return [];
    const calleeName = calleeDef.name;
    if (!allowInductiveSelf) {
        if (
            calleeName === enclosingFnName ||
            calleeCanReach(module, calleeName, enclosingFnName, callerTctx)
        ) {
            return [];
        }
    } else if (calleeName !== callerTctx.inductiveTargetFn) {
        return [];
    }

    const calleePosts = calleeDef.contracts.filter(c => c.kind === "post" && c.condition);
    const out: any[] = [];

    if (allowInductiveSelf) {
        // Sound inductive base property: any valid returned instance of `recordDef` satisfies its invariants
        assertRecordInvariants(callerTctx, targetPrefix, recordDef, contractId, enclosingFnName, out);
    }

    if (calleePosts.length === 0) return allowInductiveSelf ? out : [];

    const { ctx } = callerTctx;
    const calleeVars = new Map<string, any>();
    const calleeEnumTypes = new Map<string, EnumDef>();
    const calleeRecordTypes = new Map<string, RecordDef>();
    const calleeRecordPrefixes = new Map<string, string>();
    const calleeArrayElemTypes = new Map<string, TypeExpr>();
    const calleeStringParams = new Set<string>();
    const calleeArrayParams = new Set<string>();
    const calleeBytesParams = new Set<string>();
    const calleeUnsupportedParams = new Set<string>();
    const freshRecordParamsToAssume: { paramName: string; recDef: RecordDef }[] = [];

    const dotPrefix = `${targetPrefix}.`;
    const strPrefix = `__str_len_${targetPrefix}.`;
    const strBytePrefix = `__str_byte_len_${targetPrefix}.`;
    const arrPrefix = `__arr_len_${targetPrefix}.`;
    const bytesPrefix = `__bytes_len_${targetPrefix}.`;
    for (const [k, v] of callerTctx.variables) {
        if (k.startsWith(dotPrefix)) {
            calleeVars.set(`result.${k.slice(dotPrefix.length)}`, v);
        } else if (k.startsWith(strPrefix)) {
            calleeVars.set(`__str_len_result.${k.slice(strPrefix.length)}`, v);
        } else if (k.startsWith(strBytePrefix)) {
            calleeVars.set(`__str_byte_len_result.${k.slice(strBytePrefix.length)}`, v);
        } else if (k.startsWith(arrPrefix)) {
            calleeVars.set(`__arr_len_result.${k.slice(arrPrefix.length)}`, v);
        } else if (k.startsWith(bytesPrefix)) {
            calleeVars.set(`__bytes_len_result.${k.slice(bytesPrefix.length)}`, v);
        }
    }
    if (callerTctx.enumVarTypes) {
        for (const [k, v] of callerTctx.enumVarTypes) {
            if (k.startsWith(dotPrefix)) {
                calleeEnumTypes.set(`result.${k.slice(dotPrefix.length)}`, v);
            }
        }
    }
    calleeRecordTypes.set("result", recordDef);
    calleeRecordPrefixes.set("result", callerTctx.recordVarSmtPrefix?.get(targetPrefix) ?? targetPrefix);

    const savedErrLen = callerTctx.errors.length;
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = callExpr.args[i]!;
        const resolvedParamType = resolveParamType(param.type, module);

        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "String") {
            calleeStringParams.add(param.name);
            const lenExpr = resolveKnownLengthExpr(callerTctx, arg, "string");
            if (lenExpr !== null) calleeVars.set(`__str_len_${param.name}`, lenExpr);
            const byteLenExpr = resolveKnownLengthExpr(callerTctx, arg, "string_byte");
            if (byteLenExpr !== null) calleeVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
            continue;
        }
        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "Bytes") {
            calleeBytesParams.add(param.name);
            const lenExpr = translateBytesLengthExpr(callerTctx, arg, contractId, enclosingFnName, out);
            if (lenExpr !== null) calleeVars.set(`__bytes_len_${param.name}`, lenExpr);
            continue;
        }
        if (resolvedParamType?.kind === "array") {
            calleeArrayParams.add(param.name);
            calleeArrayElemTypes.set(param.name, resolvedParamType.element);
            const lenExpr = translateArrayLengthExpr(callerTctx, arg, contractId, enclosingFnName, out);
            if (lenExpr !== null) calleeVars.set(`__arr_len_${param.name}`, lenExpr);
            continue;
        }

        const paramBefore = callerTctx.paramConstraints?.length ?? 0;
        const z3Arg = translateExpr(callerTctx, arg, contractId, enclosingFnName);
        callerTctx.errors.length = savedErrLen;
        if (z3Arg !== null) {
            if (callerTctx.paramConstraints && callerTctx.paramConstraints.length > paramBefore) {
                out.push(...callerTctx.paramConstraints.splice(paramBefore));
            }
            calleeVars.set(param.name, z3Arg);
            if (resolvedParamType?.kind === "named") {
                const enumDef = findEnumDef(module, resolvedParamType.name);
                if (isUnitEnumDef(enumDef)) calleeEnumTypes.set(param.name, enumDef);
            }
        } else {
            if (callerTctx.paramConstraints) callerTctx.paramConstraints.length = paramBefore;
            if (resolvedParamType?.kind === "named") {
                const recDef = findRecordDef(module, resolvedParamType.name);
                if (recDef) {
                    calleeRecordTypes.set(param.name, recDef);
                    if (arg.kind === "ident" && callerTctx.recordVarTypes?.get(arg.name) === recDef) {
                        const srcPrefix = callerTctx.recordVarSmtPrefix?.get(arg.name) ?? arg.name;
                        calleeRecordPrefixes.set(param.name, srcPrefix);
                        const srcDot = `${arg.name}.`;
                        const srcStr = `__str_len_${arg.name}.`;
                        const srcStrByte = `__str_byte_len_${arg.name}.`;
                        const srcArr = `__arr_len_${arg.name}.`;
                        const srcBytes = `__bytes_len_${arg.name}.`;
                        for (const [k, v] of callerTctx.variables) {
                            if (k.startsWith(srcDot)) {
                                calleeVars.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                            } else if (k.startsWith(srcStr)) {
                                calleeVars.set(`__str_len_${param.name}.${k.slice(srcStr.length)}`, v);
                            } else if (k.startsWith(srcStrByte)) {
                                calleeVars.set(`__str_byte_len_${param.name}.${k.slice(srcStrByte.length)}`, v);
                            } else if (k.startsWith(srcArr)) {
                                calleeVars.set(`__arr_len_${param.name}.${k.slice(srcArr.length)}`, v);
                            } else if (k.startsWith(srcBytes)) {
                                calleeVars.set(`__bytes_len_${param.name}.${k.slice(srcBytes.length)}`, v);
                            }
                        }
                        if (callerTctx.enumVarTypes) {
                            for (const [k, v] of callerTctx.enumVarTypes) {
                                if (k.startsWith(srcDot)) {
                                    calleeEnumTypes.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                                }
                            }
                        }
                    } else if (arg.kind === "record_expr") {
                        for (const f of recDef.fields) {
                            const init = arg.fields.find(fi => fi.name === f.name)?.value ?? f.defaultValue;
                            if (!init) continue;
                            const ft = resolveParamType(f.type, module);
                            if (ft?.kind === "basic" && ft.name === "String") {
                                const lenExpr = resolveKnownLengthExpr(callerTctx, init, "string");
                                if (lenExpr !== null) calleeVars.set(`__str_len_${param.name}.${f.name}`, lenExpr);
                                const byteLenExpr = resolveKnownLengthExpr(callerTctx, init, "string_byte");
                                if (byteLenExpr !== null) calleeVars.set(`__str_byte_len_${param.name}.${f.name}`, byteLenExpr);
                                continue;
                            }
                            if (ft?.kind === "basic" && ft.name === "Bytes") {
                                const lenExpr = translateBytesLengthExpr(callerTctx, init, contractId, enclosingFnName, out);
                                if (lenExpr !== null) calleeVars.set(`__bytes_len_${param.name}.${f.name}`, lenExpr);
                                continue;
                            }
                            if (ft?.kind === "array") {
                                const lenExpr = translateArrayLengthExpr(callerTctx, init, contractId, enclosingFnName, out);
                                if (lenExpr !== null) calleeVars.set(`__arr_len_${param.name}.${f.name}`, lenExpr);
                                continue;
                            }
                            const fErr = callerTctx.errors.length;
                            const fParam = callerTctx.paramConstraints?.length ?? 0;
                            const z3Field = translateExpr(callerTctx, init, contractId, enclosingFnName);
                            callerTctx.errors.length = fErr;
                            if (z3Field !== null) {
                                if (callerTctx.paramConstraints && callerTctx.paramConstraints.length > fParam) {
                                    out.push(...callerTctx.paramConstraints.splice(fParam));
                                }
                                calleeVars.set(`${param.name}.${f.name}`, z3Field);
                                if (ft?.kind === "named") {
                                    const enumDef = findEnumDef(module, ft.name);
                                    if (isUnitEnumDef(enumDef)) calleeEnumTypes.set(`${param.name}.${f.name}`, enumDef);
                                }
                            } else if (callerTctx.paramConstraints) {
                                callerTctx.paramConstraints.length = fParam;
                            }
                        }
                    } else {
                        const arrRec = arg.kind === "call" ? resolveArrayGetRecord(callerTctx, arg, out) : null;
                        if (arrRec && arrRec.recDef.name === recDef.name) {
                            calleeRecordPrefixes.set(param.name, arrRec.smtPrefix);
                            const srcDot = `${arrRec.rootName}.`;
                            const srcStr = `__str_len_${arrRec.rootName}.`;
                            const srcStrByte = `__str_byte_len_${arrRec.rootName}.`;
                            const srcArr = `__arr_len_${arrRec.rootName}.`;
                            const srcBytes = `__bytes_len_${arrRec.rootName}.`;
                            for (const [k, v] of callerTctx.variables) {
                                if (k.startsWith(srcDot)) {
                                    calleeVars.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                                } else if (k.startsWith(srcStr)) {
                                    calleeVars.set(`__str_len_${param.name}.${k.slice(srcStr.length)}`, v);
                                } else if (k.startsWith(srcStrByte)) {
                                    calleeVars.set(`__str_byte_len_${param.name}.${k.slice(srcStrByte.length)}`, v);
                                } else if (k.startsWith(srcArr)) {
                                    calleeVars.set(`__arr_len_${param.name}.${k.slice(srcArr.length)}`, v);
                                } else if (k.startsWith(srcBytes)) {
                                    calleeVars.set(`__bytes_len_${param.name}.${k.slice(srcBytes.length)}`, v);
                                }
                            }
                            if (callerTctx.enumVarTypes) {
                                for (const [k, v] of callerTctx.enumVarTypes) {
                                    if (k.startsWith(srcDot)) {
                                        calleeEnumTypes.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                                    }
                                }
                            }
                        } else {
                            const seq = callerTctx.letCounter ?? 0;
                            callerTctx.letCounter = seq + 1;
                            calleeRecordPrefixes.set(param.name, `__arg_${param.name}_${seq}`);
                            freshRecordParamsToAssume.push({ paramName: param.name, recDef });
                        }
                    }
                }
            }
            calleeUnsupportedParams.add(param.name);
        }
    }

    const calleeTctx: TranslationContext = {
        ctx,
        variables: calleeVars,
        errors: [],
        module,
        callDepth: (callerTctx.callDepth ?? 0) + 1,
        visitedFunctions: new Set([...(callerTctx.visitedFunctions ?? []), calleeName]),
        paramConstraints: out,
        stringParams: calleeStringParams,
        arrayParams: calleeArrayParams,
        bytesParams: calleeBytesParams,
        unsupportedParams: calleeUnsupportedParams,
        enumVarTypes: calleeEnumTypes,
        recordVarTypes: calleeRecordTypes,
        recordVarSmtPrefix: calleeRecordPrefixes,
        arrayElementTypes: calleeArrayElemTypes,
        letCounter: callerTctx.letCounter ?? 0,
        condCounter: callerTctx.condCounter ?? 0,
        inContractPredicate: true,
    };

    for (const { paramName, recDef } of freshRecordParamsToAssume) {
        assertRecordInvariants(calleeTctx, paramName, recDef, contractId, calleeName, out);
    }

    const calleePres = calleeDef.contracts.filter(c => c.kind === "pre" && c.condition);
    const z3Pres: any[] = [];
    for (const pre of calleePres) {
        const z3Pre = translateExpr(calleeTctx, pre.condition!, pre.id, calleeName);
        calleeTctx.errors = [];
        if (z3Pre === null || !isBoolSort(z3Pre)) {
            callerTctx.letCounter = calleeTctx.letCounter;
            return allowInductiveSelf ? out : [];
        }
        z3Pres.push(z3Pre);
    }

    const preConj =
        z3Pres.length === 0
            ? null
            : z3Pres.length === 1
                ? z3Pres[0]
                : ctx.And(...z3Pres);

    let addedPost = false;
    for (const post of calleePosts) {
        const z3Post = translateExpr(calleeTctx, post.condition!, post.id, calleeName);
        calleeTctx.errors = [];
        if (z3Post !== null && isBoolSort(z3Post)) {
            out.push(preConj !== null ? ctx.Implies(preConj, z3Post) : z3Post);
            addedPost = true;
        }
    }

    callerTctx.letCounter = calleeTctx.letCounter;
    callerTctx.condCounter = calleeTctx.condCounter;
    if (addedPost || (allowInductiveSelf && out.length > 0)) {
        markOverApprox(callerTctx);
        return out;
    }
    return [];
}

function emitRecordCallConstraints(
    tctx: TranslationContext,
    expr: Expression & { kind: "call" },
    recordDef: RecordDef,
    targetPrefix: string,
    contractId: string,
    functionName: string,
    seenRecords: Set<string>,
): any[] {
    if (expr.fn.kind !== "ident" || !tctx.module) return [];
    const calleeName = expr.fn.name;

    // Builtin array_get(Array<Record>, idx) returning `recordDef`: copy from canonical
    // element record instance and assume its RecordDef invariants locally.
    if (calleeName === "array_get") {
        const localInvs: any[] = [];
        const rec = resolveArrayGetRecord(tctx, expr, localInvs);
        if (!rec || rec.recDef.name !== recordDef.name) return [];
        const copy = emitRecordCopyConstraints(
            tctx,
            rec.rootName,
            rec.smtPrefix,
            true,
            recordDef,
            targetPrefix,
            seenRecords,
        );
        return [...localInvs, ...copy];
    }

    const calleeDef = tctx.module.definitions.find(
        (d): d is FunctionDef => d.kind === "fn" && d.name === calleeName,
    );
    if (!calleeDef || expr.args.length !== calleeDef.params.length) {
        return [];
    }
    const resolvedCalleeRet = resolveParamType(calleeDef.returnType, tctx.module);
    if (resolvedCalleeRet?.kind !== "named" || resolvedCalleeRet.name !== recordDef.name) {
        return [];
    }

    // Direct self-recursion on the Record-returning function currently being verified:
    // emit inductive hypothesis (record invariants + pre => post on self-call result)
    // instead of unrolling or dropping the recursive branch.
    if (tctx.inductiveTargetFn !== undefined && calleeName === tctx.inductiveTargetFn) {
        return emitModularRecordCalleeConstraints(
            tctx,
            expr,
            calleeDef,
            recordDef,
            targetPrefix,
            contractId,
            functionName,
            true,
        );
    }

    const depth = tctx.callDepth ?? 0;
    const visited = tctx.visitedFunctions ?? new Set<string>();
    const canInline =
        calleeDef.effects.includes("pure") &&
        calleeDef.body.length > 0 &&
        depth < MAX_CALL_DEPTH &&
        !visited.has(calleeName);

    if (!canInline) {
        return emitModularRecordCalleeConstraints(
            tctx,
            expr,
            calleeDef,
            recordDef,
            targetPrefix,
            contractId,
            functionName,
        );
    }

    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
    const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
    const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
    const savedStringParams = tctx.stringParams ? new Set(tctx.stringParams) : undefined;
    const savedArrayParams = tctx.arrayParams ? new Set(tctx.arrayParams) : undefined;
    const savedBytesParams = tctx.bytesParams ? new Set(tctx.bytesParams) : undefined;
    const savedUnsupportedParams = tctx.unsupportedParams ? new Set(tctx.unsupportedParams) : undefined;
    const savedInContractPredicate = tctx.inContractPredicate;
    const savedDepth = tctx.callDepth;
    const savedVisited = tctx.visitedFunctions;

    const nextVars = new Map<string, any>();
    const nextEnumTypes = new Map<string, EnumDef>();
    const nextRecordTypes = new Map<string, RecordDef>();
    const nextRecordPrefixes = new Map<string, string>();
    const nextArrayElemTypes = new Map<string, TypeExpr>();
    const nextStringParams = new Set<string>();
    const nextArrayParams = new Set<string>();
    const nextBytesParams = new Set<string>();
    const nextUnsupportedParams = new Set<string>();
    const callAux: any[] = [];
    const freshRecordParamsToAssume: { paramName: string; recDef: RecordDef }[] = [];

    // Preserve target result.* variables in callee scope so emitted constraints bind them
    const dotPrefix = `${targetPrefix}.`;
    const strPrefix = `__str_len_${targetPrefix}.`;
    const strBytePrefix = `__str_byte_len_${targetPrefix}.`;
    const arrPrefix = `__arr_len_${targetPrefix}.`;
    const bytesPrefix = `__bytes_len_${targetPrefix}.`;
    for (const [k, v] of savedVars) {
        if (
            k.startsWith(dotPrefix) ||
            k.startsWith(strPrefix) ||
            k.startsWith(strBytePrefix) ||
            k.startsWith(arrPrefix) ||
            k.startsWith(bytesPrefix)
        ) {
            nextVars.set(k, v);
        }
    }
    if (savedEnumTypes) {
        for (const [k, v] of savedEnumTypes) {
            if (k.startsWith(dotPrefix)) nextEnumTypes.set(k, v);
        }
    }

    let aborted = false;
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = expr.args[i]!;
        const resolvedType = resolveParamType(param.type, tctx.module);

        if (resolvedType?.kind === "basic" && resolvedType.name === "String") {
            nextStringParams.add(param.name);
            const lenExpr = resolveKnownLengthExpr(tctx, arg, "string");
            if (lenExpr !== null) nextVars.set(`__str_len_${param.name}`, lenExpr);
            const byteLenExpr = resolveKnownLengthExpr(tctx, arg, "string_byte");
            if (byteLenExpr !== null) nextVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
            continue;
        }
        if (resolvedType?.kind === "basic" && resolvedType.name === "Bytes") {
            nextBytesParams.add(param.name);
            const lenExpr = translateBytesLengthExpr(tctx, arg, contractId, functionName, callAux);
            if (lenExpr !== null) nextVars.set(`__bytes_len_${param.name}`, lenExpr);
            continue;
        }
        if (resolvedType?.kind === "array") {
            nextArrayParams.add(param.name);
            nextArrayElemTypes.set(param.name, resolvedType.element);
            const lenExpr = resolveKnownLengthExpr(tctx, arg, "array");
            if (lenExpr !== null) nextVars.set(`__arr_len_${param.name}`, lenExpr);
            continue;
        }

        const errBefore = tctx.errors.length;
        const paramBefore = tctx.paramConstraints?.length ?? 0;
        const z3Arg = translateExpr(tctx, arg, contractId, functionName);
        tctx.errors.length = errBefore;
        if (z3Arg !== null) {
            if (tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                callAux.push(...tctx.paramConstraints.splice(paramBefore));
            }
            nextVars.set(param.name, z3Arg);
            if (resolvedType?.kind === "named") {
                const enumDef = findEnumDef(tctx.module, resolvedType.name);
                if (isUnitEnumDef(enumDef)) nextEnumTypes.set(param.name, enumDef);
            }
        } else {
            if (tctx.paramConstraints) tctx.paramConstraints.length = paramBefore;
            const enumDefForParam =
                resolvedType?.kind === "named" ? findEnumDef(tctx.module, resolvedType.name) : undefined;
            const isScalarOrEnum =
                (resolvedType?.kind === "basic" &&
                    (resolvedType.name === "Int" ||
                        resolvedType.name === "Int64" ||
                        resolvedType.name === "Float" ||
                        resolvedType.name === "Bool")) ||
                isUnitEnumDef(enumDefForParam);
            if (isScalarOrEnum) {
                aborted = true;
                break;
            }
            if (resolvedType?.kind === "named") {
                const recDef = findRecordDef(tctx.module, resolvedType.name);
                if (recDef) {
                    nextRecordTypes.set(param.name, recDef);
                    if (arg.kind === "ident" && savedRecordTypes?.get(arg.name) === recDef) {
                        const srcPrefix = savedRecordPrefixes?.get(arg.name) ?? arg.name;
                        nextRecordPrefixes.set(param.name, srcPrefix);
                        const srcDot = `${arg.name}.`;
                        const srcStr = `__str_len_${arg.name}.`;
                        const srcStrByte = `__str_byte_len_${arg.name}.`;
                        const srcArr = `__arr_len_${arg.name}.`;
                        const srcBytes = `__bytes_len_${arg.name}.`;
                        for (const [k, v] of savedVars) {
                            if (k.startsWith(srcDot)) {
                                nextVars.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                            } else if (k.startsWith(srcStr)) {
                                nextVars.set(`__str_len_${param.name}.${k.slice(srcStr.length)}`, v);
                            } else if (k.startsWith(srcStrByte)) {
                                nextVars.set(`__str_byte_len_${param.name}.${k.slice(srcStrByte.length)}`, v);
                            } else if (k.startsWith(srcArr)) {
                                nextVars.set(`__arr_len_${param.name}.${k.slice(srcArr.length)}`, v);
                            } else if (k.startsWith(srcBytes)) {
                                nextVars.set(`__bytes_len_${param.name}.${k.slice(srcBytes.length)}`, v);
                            }
                        }
                        if (savedEnumTypes) {
                            for (const [k, v] of savedEnumTypes) {
                                if (k.startsWith(srcDot)) {
                                    nextEnumTypes.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                                }
                            }
                        }
                    } else if (arg.kind === "record_expr") {
                        for (const f of recDef.fields) {
                            const init = arg.fields.find(fi => fi.name === f.name)?.value ?? f.defaultValue;
                            if (!init) continue;
                            const ft = resolveParamType(f.type, tctx.module);
                            if (ft?.kind === "basic" && ft.name === "String") {
                                const lenExpr = resolveKnownLengthExpr(tctx, init, "string");
                                if (lenExpr !== null) nextVars.set(`__str_len_${param.name}.${f.name}`, lenExpr);
                                const byteLenExpr = resolveKnownLengthExpr(tctx, init, "string_byte");
                                if (byteLenExpr !== null) nextVars.set(`__str_byte_len_${param.name}.${f.name}`, byteLenExpr);
                                continue;
                            }
                            if (ft?.kind === "basic" && ft.name === "Bytes") {
                                const lenExpr = translateBytesLengthExpr(tctx, init, contractId, functionName, callAux);
                                if (lenExpr !== null) nextVars.set(`__bytes_len_${param.name}.${f.name}`, lenExpr);
                                continue;
                            }
                            const fErr = tctx.errors.length;
                            const fParam = tctx.paramConstraints?.length ?? 0;
                            const z3Field = translateExpr(tctx, init, contractId, functionName);
                            tctx.errors.length = fErr;
                            if (z3Field !== null) {
                                if (tctx.paramConstraints && tctx.paramConstraints.length > fParam) {
                                    callAux.push(...tctx.paramConstraints.splice(fParam));
                                }
                                nextVars.set(`${param.name}.${f.name}`, z3Field);
                            } else if (tctx.paramConstraints) {
                                tctx.paramConstraints.length = fParam;
                            }
                        }
                    } else {
                        const seq = tctx.letCounter ?? 0;
                        tctx.letCounter = seq + 1;
                        nextRecordPrefixes.set(param.name, `__arg_${param.name}_${seq}`);
                        freshRecordParamsToAssume.push({ paramName: param.name, recDef });
                    }
                }
            }
            nextUnsupportedParams.add(param.name);
        }
    }

    if (aborted) return [];

    tctx.variables = nextVars;
    tctx.enumVarTypes = nextEnumTypes;
    tctx.recordVarTypes = nextRecordTypes;
    tctx.recordVarSmtPrefix = nextRecordPrefixes;
    tctx.arrayElementTypes = nextArrayElemTypes;
    tctx.stringParams = nextStringParams;
    tctx.arrayParams = nextArrayParams;
    tctx.bytesParams = nextBytesParams;
    tctx.unsupportedParams = nextUnsupportedParams;
    tctx.inContractPredicate = Boolean(savedInContractPredicate);
    tctx.callDepth = depth + 1;
    tctx.visitedFunctions = new Set(visited);
    tctx.visitedFunctions.add(calleeName);

    for (const { paramName, recDef } of freshRecordParamsToAssume) {
        assertRecordInvariants(tctx, paramName, recDef, contractId, calleeName, callAux);
    }

    const bodyConstraints = emitRecordListConstraints(
        tctx,
        calleeDef.body,
        recordDef,
        targetPrefix,
        contractId,
        functionName,
        seenRecords,
    );

    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    tctx.recordVarTypes = savedRecordTypes;
    tctx.recordVarSmtPrefix = savedRecordPrefixes;
    tctx.arrayElementTypes = savedArrayElemTypes;
    tctx.stringParams = savedStringParams;
    tctx.arrayParams = savedArrayParams;
    tctx.bytesParams = savedBytesParams;
    tctx.unsupportedParams = savedUnsupportedParams;
    tctx.inContractPredicate = savedInContractPredicate;
    tctx.callDepth = savedDepth;
    tctx.visitedFunctions = savedVisited;

    if (bodyConstraints.length === 0) {
        return emitModularRecordCalleeConstraints(
            tctx,
            expr,
            calleeDef,
            recordDef,
            targetPrefix,
            contractId,
            functionName,
        );
    }
    return [...callAux, ...bodyConstraints];
}

function emitRecordValueConstraints(
    tctx: TranslationContext,
    expr: Expression,
    recordDef: RecordDef,
    targetPrefix: string,
    contractId: string,
    functionName: string,
    seenRecords: Set<string>,
): any[] {
    const { ctx } = tctx;

    switch (expr.kind) {
        case "record_expr": {
            if (expr.name !== recordDef.name) return [];
            const out: any[] = [];
            for (const fieldDef of recordDef.fields) {
                const init = expr.fields.find(fi => fi.name === fieldDef.name)?.value ?? fieldDef.defaultValue;
                if (!init) continue;
                const fieldVarName = `${targetPrefix}.${fieldDef.name}`;
                const ft = resolveParamType(fieldDef.type, tctx.module);
                if (!ft) continue;

                if (ft.kind === "basic" && ft.name === "String") {
                    const paramBefore = tctx.paramConstraints?.length ?? 0;
                    const lenExpr = resolveKnownLengthExpr(tctx, init, "string");
                    if (lenExpr !== null) {
                        if (tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                            out.push(...tctx.paramConstraints.splice(paramBefore));
                        }
                        const targetLenVar = getOrCreateFieldLengthVar(tctx, "__str_len_", fieldVarName, fieldVarName);
                        out.push(targetLenVar.eq(lenExpr));
                    } else if (tctx.paramConstraints) {
                        tctx.paramConstraints.length = paramBefore;
                    }
                    const byteParamBefore = tctx.paramConstraints?.length ?? 0;
                    const byteLenExpr = resolveKnownLengthExpr(tctx, init, "string_byte");
                    if (byteLenExpr !== null) {
                        if (tctx.paramConstraints && tctx.paramConstraints.length > byteParamBefore) {
                            out.push(...tctx.paramConstraints.splice(byteParamBefore));
                        }
                        const targetByteLenVar = getOrCreateFieldLengthVar(tctx, "__str_byte_len_", fieldVarName, fieldVarName);
                        out.push(targetByteLenVar.eq(byteLenExpr));
                    } else if (tctx.paramConstraints) {
                        tctx.paramConstraints.length = byteParamBefore;
                    }
                    continue;
                }

                if (ft.kind === "basic" && ft.name === "Bytes") {
                    const paramBefore = tctx.paramConstraints?.length ?? 0;
                    const lenExpr = translateBytesLengthExpr(tctx, init, contractId, functionName, out);
                    if (lenExpr !== null) {
                        if (tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                            out.push(...tctx.paramConstraints.splice(paramBefore));
                        }
                        const targetLenVar = getOrCreateFieldLengthVar(tctx, "__bytes_len_", fieldVarName, fieldVarName);
                        out.push(targetLenVar.eq(lenExpr));
                    } else if (tctx.paramConstraints) {
                        tctx.paramConstraints.length = paramBefore;
                    }
                    continue;
                }

                if (ft.kind === "array") {
                    const paramBefore = tctx.paramConstraints?.length ?? 0;
                    const lenExpr = resolveKnownLengthExpr(tctx, init, "array");
                    if (lenExpr !== null) {
                        if (tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                            out.push(...tctx.paramConstraints.splice(paramBefore));
                        }
                        const targetLenVar = getOrCreateFieldLengthVar(tctx, "__arr_len_", fieldVarName, fieldVarName);
                        out.push(targetLenVar.eq(lenExpr));
                    } else if (tctx.paramConstraints) {
                        tctx.paramConstraints.length = paramBefore;
                    }
                    continue;
                }

                if (ft.kind === "named") {
                    const nestedRec = findRecordDef(tctx.module, ft.name);
                    if (nestedRec && !seenRecords.has(nestedRec.name)) {
                        const nextSeen = new Set(seenRecords);
                        nextSeen.add(nestedRec.name);
                        out.push(
                            ...emitRecordValueConstraints(
                                tctx,
                                init,
                                nestedRec,
                                fieldVarName,
                                contractId,
                                functionName,
                                nextSeen,
                            ),
                        );
                        continue;
                    }
                }

                const targetVar = tctx.variables.get(fieldVarName);
                if (!targetVar) continue;

                const errBefore = tctx.errors.length;
                const paramBefore = tctx.paramConstraints?.length ?? 0;
                const typedInit: Expression =
                    init.kind === "literal" && !init.type
                        ? { ...init, type: fieldDef.type }
                        : init;
                const fieldValZ3 = translateExpr(tctx, typedInit, contractId, functionName);
                tctx.errors.length = errBefore;

                if (fieldValZ3 !== null) {
                    const eq = buildFieldEq(tctx, targetVar, fieldValZ3);
                    if (eq !== null) {
                        if (tctx.paramConstraints && tctx.paramConstraints.length > paramBefore) {
                            out.push(...tctx.paramConstraints.splice(paramBefore));
                        }
                        out.push(eq);
                    } else if (tctx.paramConstraints) {
                        tctx.paramConstraints.length = paramBefore;
                    }
                } else if (tctx.paramConstraints) {
                    tctx.paramConstraints.length = paramBefore;
                }
            }
            return out;
        }

        case "block":
            return emitRecordListConstraints(
                tctx,
                expr.body,
                recordDef,
                targetPrefix,
                contractId,
                functionName,
                seenRecords,
            );

        case "if": {
            if (!expr.else || expr.else.length === 0) return [];

            const condErrBefore = tctx.errors.length;
            const condParamBefore = tctx.paramConstraints?.length ?? 0;
            const rawCond = translateBranchCondition(tctx, expr.condition, contractId, functionName);
            tctx.errors.length = condErrBefore;
            const condValid = rawCond !== null && isBoolSort(rawCond);
            const condAux =
                condValid && tctx.paramConstraints && tctx.paramConstraints.length > condParamBefore
                    ? tctx.paramConstraints.splice(condParamBefore)
                    : [];
            if (!condValid && tctx.paramConstraints) {
                tctx.paramConstraints.length = condParamBefore;
            }

            const thenConstraints = emitRecordListConstraints(
                tctx,
                expr.then,
                recordDef,
                targetPrefix,
                contractId,
                functionName,
                seenRecords,
            );
            const elseConstraints = emitRecordListConstraints(
                tctx,
                expr.else,
                recordDef,
                targetPrefix,
                contractId,
                functionName,
                seenRecords,
            );

            if (condValid) {
                if (thenConstraints.length === 0 && elseConstraints.length === 0) return [];
                const out: any[] = [...condAux];
                if (thenConstraints.length > 0) {
                    out.push(ctx.Implies(rawCond, conjunctConstraints(ctx, thenConstraints)));
                }
                if (elseConstraints.length > 0) {
                    out.push(ctx.Implies(ctx.Not(rawCond), conjunctConstraints(ctx, elseConstraints)));
                }
                return out;
            }

            // Unmodeled condition: sound over-approximation via fresh Bool guard when
            // both branches produce valid record field constraints.
            if (thenConstraints.length > 0 && elseConstraints.length > 0) {
                const seq = tctx.condCounter ?? 0;
                tctx.condCounter = seq + 1;
                markOverApprox(tctx);
                const freshCond = ctx.Bool.const(`__cond_${seq}`);
                return [
                    ctx.Implies(freshCond, conjunctConstraints(ctx, thenConstraints)),
                    ctx.Implies(ctx.Not(freshCond), conjunctConstraints(ctx, elseConstraints)),
                ];
            }
            return [];
        }

        case "match": {
            if (expr.arms.length === 0) return [];

            const targetErrBefore = tctx.errors.length;
            const targetParamBefore = tctx.paramConstraints?.length ?? 0;
            const target = translateExpr(tctx, expr.target, contractId, functionName);
            tctx.errors.length = targetErrBefore;
            const targetAux =
                target !== null && tctx.paramConstraints && tctx.paramConstraints.length > targetParamBefore
                    ? tctx.paramConstraints.splice(targetParamBefore)
                    : [];
            if (target === null && tctx.paramConstraints) {
                tctx.paramConstraints.length = targetParamBefore;
            }

            type ModeledArm =
                | { kind: "value"; key: string; matchCond: any; body: Expression[] }
                | { kind: "default"; bindingName: string | null; body: Expression[] };

            let modeledArms: ModeledArm[] | null = null;
            let enumDef: EnumDef | undefined;

            if (target !== null) {
                const parsed: ModeledArm[] = [];
                let allModeled = true;
                for (const arm of expr.arms) {
                    if (arm.pattern.kind === "literal_pattern") {
                        const litErrBefore = tctx.errors.length;
                        const litVal = translateLiteral(tctx, arm.pattern.value, contractId, functionName);
                        tctx.errors.length = litErrBefore;
                        const matchCond = litVal !== null ? buildFieldEq(tctx, target, litVal) : null;
                        if (matchCond === null || !isBoolSort(matchCond)) {
                            allModeled = false;
                            break;
                        }
                        parsed.push({
                            kind: "value",
                            key: `lit:${typeof arm.pattern.value}:${String(arm.pattern.value)}`,
                            matchCond,
                            body: arm.body,
                        });
                    } else if (arm.pattern.kind === "constructor" && arm.pattern.fields.length === 0) {
                        if (!enumDef) enumDef = resolveMatchEnumDef(tctx, expr);
                        if (!enumDef) {
                            allModeled = false;
                            break;
                        }
                        const tagIdx = enumDef.variants.findIndex(v => v.name === (arm.pattern as { kind: "constructor"; name: string }).name);
                        if (tagIdx < 0) {
                            allModeled = false;
                            break;
                        }
                        const matchCond = buildFieldEq(tctx, target, ctx.Int.val(tagIdx));
                        if (matchCond === null || !isBoolSort(matchCond)) {
                            allModeled = false;
                            break;
                        }
                        parsed.push({
                            kind: "value",
                            key: `enum:${tagIdx}`,
                            matchCond,
                            body: arm.body,
                        });
                    } else if (arm.pattern.kind === "wildcard") {
                        parsed.push({ kind: "default", bindingName: null, body: arm.body });
                        break;
                    } else if (arm.pattern.kind === "binding") {
                        parsed.push({ kind: "default", bindingName: arm.pattern.name, body: arm.body });
                        break;
                    } else {
                        allModeled = false;
                        break;
                    }
                }
                if (allModeled) modeledArms = parsed;
            }

            if (modeledArms !== null) {
                const out: any[] = [];
                const seenKeys = new Set<string>();
                const negatedPrev: any[] = [];

                for (const arm of modeledArms) {
                    if (arm.kind === "value") {
                        if (seenKeys.has(arm.key)) continue;
                        seenKeys.add(arm.key);
                        const armConstraints = emitRecordListConstraints(
                            tctx,
                            arm.body,
                            recordDef,
                            targetPrefix,
                            contractId,
                            functionName,
                            seenRecords,
                        );
                        if (armConstraints.length > 0) {
                            out.push(ctx.Implies(arm.matchCond, conjunctConstraints(ctx, armConstraints)));
                        }
                        negatedPrev.push(ctx.Not(arm.matchCond));
                    } else {
                        const savedVars = new Map(tctx.variables);
                        const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
                        if (arm.bindingName !== null) {
                            tctx.variables.set(arm.bindingName, target);
                            if (enumDef) {
                                if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                                tctx.enumVarTypes.set(arm.bindingName, enumDef);
                            }
                        }
                        const armConstraints = emitRecordListConstraints(
                            tctx,
                            arm.body,
                            recordDef,
                            targetPrefix,
                            contractId,
                            functionName,
                            seenRecords,
                        );
                        tctx.variables = savedVars;
                        tctx.enumVarTypes = savedEnumTypes;
                        if (armConstraints.length > 0) {
                            if (negatedPrev.length === 0) {
                                out.push(...armConstraints);
                            } else {
                                out.push(ctx.Implies(conjunctConstraints(ctx, negatedPrev), conjunctConstraints(ctx, armConstraints)));
                            }
                        }
                    }
                }

                if (out.length === 0) return [];
                return [...targetAux, ...out];
            }

            // Unmodeled match target or pattern: sound exhaustive disjunction across all arms.
            const armConstraintLists: any[][] = [];
            for (const arm of expr.arms) {
                const savedVars = new Map(tctx.variables);
                const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
                const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
                const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
                const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
                deletePatternBindings(tctx, arm.pattern);
                const armConstraints = emitRecordListConstraints(
                    tctx,
                    arm.body,
                    recordDef,
                    targetPrefix,
                    contractId,
                    functionName,
                    seenRecords,
                );
                tctx.variables = savedVars;
                tctx.enumVarTypes = savedEnumTypes;
                tctx.recordVarTypes = savedRecordTypes;
                tctx.recordVarSmtPrefix = savedRecordPrefixes;
                tctx.arrayElementTypes = savedArrayElemTypes;

                if (armConstraints.length === 0) {
                    // An unconstrained arm makes the overall disjunction tautological (true)
                    return [];
                }
                armConstraintLists.push(armConstraints);
            }

            if (armConstraintLists.length === 0) return [];
            markOverApprox(tctx);
            if (armConstraintLists.length === 1) return armConstraintLists[0]!;
            return [ctx.Or(...armConstraintLists.map(cs => conjunctConstraints(ctx, cs)))];
        }

        case "ident": {
            const srcRec = tctx.recordVarTypes?.get(expr.name);
            if (!srcRec || srcRec.name !== recordDef.name) return [];
            const srcSmtPrefix = tctx.recordVarSmtPrefix?.get(expr.name) ?? expr.name;
            const srcIsBacked = Boolean(
                tctx.unsupportedParams?.has(expr.name) ||
                tctx.recordVarSmtPrefix?.has(expr.name),
            );
            return emitRecordCopyConstraints(
                tctx,
                expr.name,
                srcSmtPrefix,
                srcIsBacked,
                recordDef,
                targetPrefix,
                seenRecords,
            );
        }

        case "access": {
            const resolved = resolveAccessChain(tctx, expr);
            if (!resolved || resolved.fieldType?.kind !== "named" || resolved.fieldType.name !== recordDef.name) {
                return [];
            }
            const srcIsBacked = Boolean(
                tctx.unsupportedParams?.has(resolved.rootName) ||
                tctx.recordVarSmtPrefix?.has(resolved.rootName),
            );
            return emitRecordCopyConstraints(
                tctx,
                resolved.varName,
                resolved.smtName,
                srcIsBacked,
                recordDef,
                targetPrefix,
                seenRecords,
            );
        }

        case "call":
            return emitRecordCallConstraints(
                tctx,
                expr,
                recordDef,
                targetPrefix,
                contractId,
                functionName,
                seenRecords,
            );

        default:
            return [];
    }
}

/**
 * Translate a record-returning function body into per-field SMT constraints
 * binding `result.<field>` (and string/array length variables) across `let`
 * bindings, `record_expr`, `if`, `match`, `block`, record `ident`/`access`
 * passthroughs, and pure helper calls.
 *
 * Registers `"result"` in `tctx.recordVarTypes` and pre-creates typed SMT
 * variables for all modeled fields so postconditions resolve exact field sorts
 * (Bool, Int, Real, unit Enum, String/Array lengths). Untranslatable fields
 * are left unconstrained as a sound over-approximation.
 *
 * @param tctx - Active translation context
 * @param body - Function body expressions
 * @param recordDef - Resolved return RecordDef
 * @param contractId - Contract node ID for error attribution
 * @param functionName - Enclosing function name
 * @returns Array of Bool SMT constraints binding `result.<field>`, or `null` if none could be extracted
 */
export function translateRecordBodyConstraints(
    tctx: TranslationContext,
    body: Expression[],
    recordDef: RecordDef,
    contractId: string,
    functionName: string,
): any[] | null {
    registerRecordResultVariables(tctx, recordDef, "result", "result", new Set());
    if (body.length === 0) return null;
    const prevInductiveTarget = tctx.inductiveTargetFn;
    tctx.inductiveTargetFn = functionName;
    try {
        const constraints = emitRecordListConstraints(
            tctx,
            body,
            recordDef,
            "result",
            contractId,
            functionName,
            new Set([recordDef.name]),
        );
        return constraints.length > 0 ? constraints : null;
    } finally {
        tctx.inductiveTargetFn = prevInductiveTarget;
    }
}

// ---------------------------------------------------------------------------
// If expression → Z3 ite
// ---------------------------------------------------------------------------

function translateIf(
    tctx: TranslationContext,
    expr: Expression & { kind: "if" },
    contractId: string,
    functionName: string,
): any | null {
    // Both branches required for Z3 ite
    if (!expr.else || expr.else.length === 0) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "if:missing_else" });
        return null;
    }

    const condErrStart = tctx.errors.length;
    const rawCond = translateBranchCondition(tctx, expr.condition, contractId, functionName);
    const condErrEnd = tctx.errors.length;
    const condValid = rawCond !== null && isBoolSort(rawCond);

    if (!condValid && tctx.inContractPredicate) {
        if (rawCond !== null && !isBoolSort(rawCond)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "if:non_bool_condition" });
        }
        return null;
    }

    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
    const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
    const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
    let thenVal = translateExprList(tctx, expr.then, contractId, functionName);
    tctx.variables = new Map(savedVars);
    tctx.enumVarTypes = savedEnumTypes ? new Map(savedEnumTypes) : undefined;
    tctx.recordVarTypes = savedRecordTypes ? new Map(savedRecordTypes) : undefined;
    tctx.recordVarSmtPrefix = savedRecordPrefixes ? new Map(savedRecordPrefixes) : undefined;
    tctx.arrayElementTypes = savedArrayElemTypes ? new Map(savedArrayElemTypes) : undefined;
    if (thenVal === null) return null;

    let elseVal = translateExprList(tctx, expr.else, contractId, functionName);
    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    tctx.recordVarTypes = savedRecordTypes;
    tctx.recordVarSmtPrefix = savedRecordPrefixes;
    tctx.arrayElementTypes = savedArrayElemTypes;
    if (elseVal === null) return null;

    const thenSort = thenVal.sort?.name?.();
    const elseSort = elseVal.sort?.name?.();
    if (!thenSort || !elseSort) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "if:sort_mismatch" });
        return null;
    }
    if (thenSort !== elseSort) {
        if ((thenSort === "Int" && elseSort === "Real") || (thenSort === "Real" && elseSort === "Int")) {
            thenVal = toRealExpr(tctx, thenVal);
            elseVal = toRealExpr(tctx, elseVal);
        } else {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "if:sort_mismatch" });
            return null;
        }
    }

    let cond = rawCond;
    if (!condValid) {
        // Sound over-approximation: clear cond translation errors and abstract
        // the unmodeled condition with a fresh unconstrained Bool SMT variable.
        tctx.errors.splice(condErrStart, condErrEnd - condErrStart);
        const seq = tctx.condCounter ?? 0;
        tctx.condCounter = seq + 1;
        markOverApprox(tctx);
        cond = tctx.ctx.Bool.const(`__cond_${seq}`);
    }

    return tctx.ctx.If(cond, thenVal, elseVal);
}

// ---------------------------------------------------------------------------
// Let expression → variable binding (not a value)
// ---------------------------------------------------------------------------

function translateLet(
    tctx: TranslationContext,
    expr: Expression & { kind: "let" },
    contractId: string,
    functionName: string,
): any | null {
    applyLetBinding(tctx, { name: expr.name, type: expr.type, value: expr.value }, contractId, functionName);
    // let is not a value-producing expression
    return null;
}

// ---------------------------------------------------------------------------
// Enum constructor (unit variants) → integer variant tag index
// ---------------------------------------------------------------------------

function translateEnumConstructor(
    tctx: TranslationContext,
    expr: Expression & { kind: "enum_constructor" },
    contractId: string,
    functionName: string,
): any | null {
    if (expr.fields.length > 0) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "enum_constructor:with_fields" });
        return null;
    }

    const enumDef = findEnumDef(tctx.module, expr.enumName);
    if (!enumDef) {
        tctx.errors.push({
            contractId,
            functionName,
            unsupportedNodeKind: `enum_constructor:unknown_enum:${expr.enumName}`,
        });
        return null;
    }

    const tagIndex = enumDef.variants.findIndex(v => v.name === expr.variant);
    if (tagIndex < 0) {
        tctx.errors.push({
            contractId,
            functionName,
            unsupportedNodeKind: `enum_constructor:unknown_variant:${expr.enumName}.${expr.variant}`,
        });
        return null;
    }

    return tctx.ctx.Int.val(tagIndex);
}

// ---------------------------------------------------------------------------
// Match expression → chained Z3 ite
// ---------------------------------------------------------------------------

function resolveMatchEnumDef(
    tctx: TranslationContext,
    expr: Expression & { kind: "match" },
): EnumDef | undefined {
    if (expr.target.kind === "ident") {
        const known = tctx.enumVarTypes?.get(expr.target.name);
        if (known) return known;
    } else if (expr.target.kind === "access") {
        const resolved = resolveAccessChain(tctx, expr.target);
        if (resolved) {
            const known = tctx.enumVarTypes?.get(resolved.varName);
            if (known) return known;
            if (resolved.fieldType?.kind === "named") {
                const enumDef = findEnumDef(tctx.module, resolved.fieldType.name);
                if (isUnitEnumDef(enumDef)) return enumDef;
            }
        }
    } else if (expr.target.kind === "enum_constructor") {
        const known = findEnumDef(tctx.module, expr.target.enumName);
        if (known) return known;
    }

    if (tctx.module) {
        const ctorNames = expr.arms
            .filter(a => a.pattern.kind === "constructor")
            .map(a => (a.pattern as { kind: "constructor"; name: string }).name);
        if (ctorNames.length > 0) {
            const matches = tctx.module.definitions.filter(
                (d): d is EnumDef =>
                    d.kind === "enum" &&
                    ctorNames.every(name => d.variants.some(v => v.name === name)),
            );
            if (matches.length === 1) return matches[0];
        }
    }
    return undefined;
}

function deletePatternBindings(tctx: TranslationContext, pattern: Pattern): void {
    switch (pattern.kind) {
        case "binding":
            tctx.variables.delete(pattern.name);
            tctx.variables.delete(`__str_len_${pattern.name}`);
            tctx.variables.delete(`__str_byte_len_${pattern.name}`);
            tctx.variables.delete(`__str_byte_len_ident_${pattern.name}`);
            tctx.variables.delete(`__arr_len_${pattern.name}`);
            tctx.variables.delete(`__bytes_len_${pattern.name}`);
            tctx.variables.delete(`__json_len_ident_${pattern.name}`);
            tctx.enumVarTypes?.delete(pattern.name);
            tctx.recordVarTypes?.delete(pattern.name);
            tctx.arrayElementTypes?.delete(pattern.name);
            clearRecordFieldVars(tctx, pattern.name);
            break;
        case "constructor":
            for (const f of pattern.fields) deletePatternBindings(tctx, f);
            break;
        case "literal_pattern":
        case "wildcard":
            break;
    }
}

function translateMatch(
    tctx: TranslationContext,
    expr: Expression & { kind: "match" },
    contractId: string,
    functionName: string,
): any | null {
    if (expr.arms.length === 0) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "match:empty" });
        return null;
    }

    const targetErrStart = tctx.errors.length;
    const target = translateExpr(tctx, expr.target, contractId, functionName);
    const targetErrEnd = tctx.errors.length;

    if (target === null) {
        if (tctx.inContractPredicate) return null;

        // Sound over-approximation for unmodeled match targets (e.g., String match):
        // if every arm body translates cleanly to the same compatible sort without
        // needing the unmodeled target or pattern bindings, chain fresh Bool SMT
        // variables with ctx.If(...).
        const armVals: any[] = [];
        let expectedSort: string | undefined;
        let allTranslated = true;

        for (const arm of expr.arms) {
            const savedVars = new Map(tctx.variables);
            const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
            const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
            const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
            const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
            deletePatternBindings(tctx, arm.pattern);
            const val = translateExprList(tctx, arm.body, contractId, functionName);
            tctx.variables = savedVars;
            tctx.enumVarTypes = savedEnumTypes;
            tctx.recordVarTypes = savedRecordTypes;
            tctx.recordVarSmtPrefix = savedRecordPrefixes;
            tctx.arrayElementTypes = savedArrayElemTypes;

            if (val === null) {
                allTranslated = false;
                break;
            }
            const sort = val.sort?.name?.();
            if (!sort) {
                allTranslated = false;
                break;
            }
            if (expectedSort === undefined) expectedSort = sort;
            else if (expectedSort !== sort) {
                allTranslated = false;
                break;
            }
            armVals.push(val);
        }

        if (!allTranslated || armVals.length === 0) {
            return null;
        }

        // Clear target translation errors — over-approximation succeeded
        tctx.errors.splice(targetErrStart, targetErrEnd - targetErrStart);
        markOverApprox(tctx);
        let result = armVals[armVals.length - 1]!;
        for (let i = armVals.length - 2; i >= 0; i--) {
            const seq = tctx.condCounter ?? 0;
            tctx.condCounter = seq + 1;
            const condVar = tctx.ctx.Bool.const(`__cond_${seq}`);
            result = tctx.ctx.If(condVar, armVals[i]!, result);
        }
        return result;
    }

    // Separate value arms (literal / unit enum constructor) from wildcard/binding
    const valueArms: { condVal: any; body: Expression[]; tagIndex?: number }[] = [];
    let wildcardBody: Expression[] | null = null;
    let bindingName: string | null = null;
    let enumDef: EnumDef | undefined;

    for (const arm of expr.arms) {
        switch (arm.pattern.kind) {
            case "literal_pattern": {
                const litVal = translateLiteral(tctx, arm.pattern.value, contractId, functionName);
                if (litVal === null) return null;
                valueArms.push({ condVal: litVal, body: arm.body });
                break;
            }
            case "constructor": {
                if (arm.pattern.fields.length > 0) {
                    tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "match:constructor_with_fields" });
                    return null;
                }
                if (!enumDef) {
                    enumDef = resolveMatchEnumDef(tctx, expr);
                }
                if (!enumDef) {
                    tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "match:constructor" });
                    return null;
                }
                const ctorName = arm.pattern.name;
                const tagIdx = enumDef.variants.findIndex(v => v.name === ctorName);
                if (tagIdx < 0) {
                    tctx.errors.push({
                        contractId,
                        functionName,
                        unsupportedNodeKind: `match:unknown_variant:${ctorName}`,
                    });
                    return null;
                }
                valueArms.push({
                    condVal: tctx.ctx.Int.val(tagIdx),
                    body: arm.body,
                    tagIndex: tagIdx,
                });
                break;
            }
            case "wildcard":
                wildcardBody = arm.body;
                break;
            case "binding":
                // binding = wildcard + name binding (target → arm.pattern.name)
                wildcardBody = arm.body;
                bindingName = arm.pattern.name;
                break;
            default:
                tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `match:${(arm.pattern as any).kind}` });
                return null;
        }
    }

    const translateArmBody = (body: Expression[], bindName: string | null): any | null => {
        const savedVars = new Map(tctx.variables);
        const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
        const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
        const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
        const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
        if (bindName !== null) {
            tctx.variables.set(bindName, target);
            if (enumDef) {
                if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
                tctx.enumVarTypes.set(bindName, enumDef);
            }
        }
        const val = translateExprList(tctx, body, contractId, functionName);
        tctx.variables = savedVars;
        tctx.enumVarTypes = savedEnumTypes;
        tctx.recordVarTypes = savedRecordTypes;
        tctx.recordVarSmtPrefix = savedRecordPrefixes;
        tctx.arrayElementTypes = savedArrayElemTypes;
        return val;
    };

    // Determine default arm: wildcard/binding, or exhaustive enum constructor coverage
    let defaultVal: any;
    let remainingArms = valueArms;

    if (wildcardBody !== null) {
        defaultVal = translateArmBody(wildcardBody, bindingName);
        if (defaultVal === null) return null;
    } else if (enumDef && valueArms.length > 0 && valueArms.every(a => a.tagIndex !== undefined)) {
        // Deduplicate by tag index (first match wins) and check exhaustiveness
        const seenTags = new Set<number>();
        const deduped: typeof valueArms = [];
        for (const arm of valueArms) {
            if (!seenTags.has(arm.tagIndex!)) {
                seenTags.add(arm.tagIndex!);
                deduped.push(arm);
            }
        }
        if (seenTags.size !== enumDef.variants.length) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "match:no_wildcard" });
            return null;
        }
        const lastArm = deduped[deduped.length - 1]!;
        defaultVal = translateArmBody(lastArm.body, null);
        if (defaultVal === null) return null;
        remainingArms = deduped.slice(0, -1);
    } else {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "match:no_wildcard" });
        return null;
    }

    // Build chained ite from right to left
    let result = defaultVal;
    for (let i = remainingArms.length - 1; i >= 0; i--) {
        const arm = remainingArms[i]!;
        const bodyVal = translateArmBody(arm.body, null);
        if (bodyVal === null) return null;

        result = tctx.ctx.If(target.eq(arm.condVal), bodyVal, result);
    }

    return result;
}

// ---------------------------------------------------------------------------
// Call expression → builtin string_length or inline pure callee body
// ---------------------------------------------------------------------------

const MAX_CALL_DEPTH = 5;

/**
 * Pure boolean string/bytes predicates whose exact value depends on string or
 * byte contents that SMT length modeling does not track. Inside function bodies
 * (`!tctx.inContractPredicate`), each call is soundly over-approximated as a
 * fresh unconstrained Bool SMT constant so direct calls in `if`/`else`, `not`,
 * `and`, `or`, `match`, `block`, and return expressions work uniformly with
 * `let`-bound calls without skipping verification.
 */
const PURE_BOOL_STRING_BYTES_PREDICATES: ReadonlyMap<string, number> = new Map([
    ["string_startsWith", 2],
    ["string_endsWith", 2],
    ["string_contains", 2],
    ["string_contains_ci", 2],
    ["string_glob_match", 2],
    ["string_equals", 2],
    ["bytes_ct_eq", 2],
    ["bytes_is_valid_base64", 1],
    ["bytes_is_valid_base64_strict", 1],
    ["isValidUtf8", 1],
]);

function translateCall(
    tctx: TranslationContext,
    expr: Expression & { kind: "call" },
    contractId: string,
    functionName: string,
): any | null {
    // Only ident-based calls can be translated
    if (expr.fn.kind !== "ident") {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:complex_fn" });
        return null;
    }

    const calleeName = expr.fn.name;

    // Built-in string_length(s): return __str_len_<s>, field length var, or literal string length
    if (calleeName === "string_length") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:string_length" });
            return null;
        }
        const arg = expr.args[0]!;
        if (arg.kind === "literal" && typeof arg.value === "string") {
            return tctx.ctx.Int.val(arg.value.length);
        }
        if (arg.kind === "ident") {
            const lenVar = tctx.variables.get(`__str_len_${arg.name}`);
            if (lenVar !== undefined) {
                return lenVar;
            }
            if (tctx.unsupportedParams?.has(arg.name)) {
                tctx.errors.push({
                    contractId,
                    functionName,
                    unsupportedNodeKind: `ident:${arg.name}`,
                    unsupportedParam: arg.name,
                });
                return null;
            }
        }
        if (arg.kind === "access") {
            const resolved = resolveAccessChain(tctx, arg);
            if (resolved) {
                const existing = tctx.variables.get(`__str_len_${resolved.varName}`);
                if (existing !== undefined) return existing;
                if (resolved.fieldType?.kind === "basic" && resolved.fieldType.name === "String") {
                    return getOrCreateFieldLengthVar(tctx, "__str_len_", resolved.varName, resolved.smtName);
                }
            }
        }
        const knownStrLen = resolveKnownLengthExpr(tctx, arg, "string");
        if (knownStrLen !== null) {
            return knownStrLen;
        }
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:string_length:unsupported_arg" });
        return null;
    }

    // Built-in string_byte_length(s): exact UTF-8 byte count on literals,
    // deterministic non-negative __str_byte_len_<s> per variable/field, or fresh >= 0 Int
    if (calleeName === "string_byte_length") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:string_byte_length" });
            return null;
        }
        const arg = expr.args[0]!;
        if (arg.kind === "literal" && typeof arg.value === "string") {
            return tctx.ctx.Int.val(utf8ByteLength(arg.value));
        }
        if (arg.kind === "ident") {
            const byteLenVar = tctx.variables.get(`__str_byte_len_${arg.name}`);
            if (byteLenVar !== undefined) {
                return byteLenVar;
            }
            if (tctx.inContractPredicate && tctx.unsupportedParams?.has(arg.name)) {
                tctx.errors.push({
                    contractId,
                    functionName,
                    unsupportedNodeKind: `ident:${arg.name}`,
                    unsupportedParam: arg.name,
                });
                return null;
            }
            if (!tctx.inContractPredicate) {
                const key = `__str_byte_len_ident_${arg.name}`;
                let lenVar = tctx.variables.get(key);
                if (!lenVar) {
                    const seq = tctx.builtinCounter ?? 0;
                    tctx.builtinCounter = seq + 1;
                    markOverApprox(tctx);
                    lenVar = tctx.ctx.Int.const(`__str_byte_len_ident_${arg.name}_${seq}`);
                    tctx.variables.set(key, lenVar);
                    if (!tctx.paramConstraints) tctx.paramConstraints = [];
                    tctx.paramConstraints.push(lenVar.ge(tctx.ctx.Int.val(0)));
                }
                return lenVar;
            }
        }
        if (arg.kind === "access") {
            const resolved = resolveAccessChain(tctx, arg);
            if (resolved) {
                const existing = tctx.variables.get(`__str_byte_len_${resolved.varName}`);
                if (existing !== undefined) return existing;
                if (resolved.fieldType?.kind === "basic" && resolved.fieldType.name === "String") {
                    return getOrCreateFieldLengthVar(tctx, "__str_byte_len_", resolved.varName, resolved.smtName);
                }
            }
        }
        const knownStrByteLen = resolveKnownLengthExpr(tctx, arg, "string_byte");
        if (knownStrByteLen !== null) {
            return knownStrByteLen;
        }
        if (!tctx.inContractPredicate) {
            const seq = tctx.builtinCounter ?? 0;
            tctx.builtinCounter = seq + 1;
            markOverApprox(tctx);
            const lenVar = tctx.ctx.Int.const(`__str_byte_len_expr_${seq}`);
            if (!tctx.paramConstraints) tctx.paramConstraints = [];
            tctx.paramConstraints.push(lenVar.ge(tctx.ctx.Int.val(0)));
            return lenVar;
        }
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:string_byte_length:unsupported_arg" });
        return null;
    }

    // Built-in array_length(a): return __arr_len_<a>, field length var, or array literal element count
    if (calleeName === "array_length") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:array_length" });
            return null;
        }
        const arg = expr.args[0]!;
        if (arg.kind === "array") {
            return tctx.ctx.Int.val(arg.elements.length);
        }
        if (arg.kind === "ident") {
            const lenVar = tctx.variables.get(`__arr_len_${arg.name}`);
            if (lenVar !== undefined) {
                return lenVar;
            }
            if (tctx.unsupportedParams?.has(arg.name)) {
                tctx.errors.push({
                    contractId,
                    functionName,
                    unsupportedNodeKind: `ident:${arg.name}`,
                    unsupportedParam: arg.name,
                });
                return null;
            }
        }
        if (arg.kind === "access") {
            const resolved = resolveAccessChain(tctx, arg);
            if (resolved) {
                const existing = tctx.variables.get(`__arr_len_${resolved.varName}`);
                if (existing !== undefined) return existing;
                if (resolved.fieldType?.kind === "array") {
                    return getOrCreateFieldLengthVar(tctx, "__arr_len_", resolved.varName, resolved.smtName);
                }
            }
        }
        const computedLen = translateArrayLengthExpr(tctx, arg, contractId, functionName);
        if (computedLen !== null) {
            return computedLen;
        }
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:array_length:unsupported_arg" });
        return null;
    }

    // Built-in bytes_length(b): return __bytes_len_<b>, field length var, or modeled Bytes expression length
    if (calleeName === "bytes_length") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:bytes_length" });
            return null;
        }
        const arg = expr.args[0]!;
        if (arg.kind === "ident") {
            const lenVar = tctx.variables.get(`__bytes_len_${arg.name}`);
            if (lenVar !== undefined) {
                return lenVar;
            }
            if (tctx.unsupportedParams?.has(arg.name)) {
                tctx.errors.push({
                    contractId,
                    functionName,
                    unsupportedNodeKind: `ident:${arg.name}`,
                    unsupportedParam: arg.name,
                });
                return null;
            }
        }
        if (arg.kind === "access") {
            const resolved = resolveAccessChain(tctx, arg);
            if (resolved) {
                const existing = tctx.variables.get(`__bytes_len_${resolved.varName}`);
                if (existing !== undefined) return existing;
                if (resolved.fieldType?.kind === "basic" && resolved.fieldType.name === "Bytes") {
                    return getOrCreateFieldLengthVar(tctx, "__bytes_len_", resolved.varName, resolved.smtName);
                }
            }
        }
        const computedLen = translateBytesLengthExpr(tctx, arg, contractId, functionName);
        if (computedLen !== null) {
            return computedLen;
        }
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:bytes_length:unsupported_arg" });
        return null;
    }

    // Built-in bytes_byte_at(b, idx): sound unsigned byte reader (-1 on OOB, 0..255 in bounds)
    if (calleeName === "bytes_byte_at") {
        if (expr.args.length !== 2) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:bytes_byte_at" });
            return null;
        }
        const bLen = translateBytesLengthExpr(tctx, expr.args[0]!, contractId, functionName);
        const idxVal = translateExpr(tctx, expr.args[1]!, contractId, functionName);
        if (idxVal === null) return null;
        if (isBoolSort(idxVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:bytes_byte_at:non_numeric" });
            return null;
        }
        const { ctx } = tctx;
        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        markOverApprox(tctx);
        const v = ctx.Int.const(`__bytes_byte_at_${seq}`);
        const zero = ctx.Int.val(0);
        const negOne = ctx.Int.val(-1);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(
            v.ge(negOne),
            v.le(ctx.Int.val(255)),
        );
        if (bLen !== null) {
            const inBounds = ctx.And(idxVal.ge(zero), idxVal.lt(bLen));
            const outOfBounds = ctx.Or(idxVal.lt(zero), idxVal.ge(bLen));
            tctx.paramConstraints.push(
                ctx.Implies(inBounds, v.ge(zero)),
                ctx.Implies(outOfBounds, v.eq(negOne)),
            );
        }
        return v;
    }

    // Built-in string_byte_at(s, idx): sound unsigned UTF-8 byte reader (-1 on OOB, 0..255 in bounds)
    if (calleeName === "string_byte_at") {
        if (expr.args.length !== 2) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:string_byte_at" });
            return null;
        }
        const sLen = resolveKnownLengthExpr(tctx, expr.args[0]!, "string_byte");
        const idxVal = translateExpr(tctx, expr.args[1]!, contractId, functionName);
        if (idxVal === null) return null;
        if (isBoolSort(idxVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:string_byte_at:non_numeric" });
            return null;
        }
        const { ctx } = tctx;
        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        markOverApprox(tctx);
        const v = ctx.Int.const(`__string_byte_at_${seq}`);
        const zero = ctx.Int.val(0);
        const negOne = ctx.Int.val(-1);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(
            v.ge(negOne),
            v.le(ctx.Int.val(255)),
        );
        if (sLen !== null) {
            const inBounds = ctx.And(idxVal.ge(zero), idxVal.lt(sLen));
            const outOfBounds = ctx.Or(idxVal.lt(zero), idxVal.ge(sLen));
            tctx.paramConstraints.push(
                ctx.Implies(inBounds, v.ge(zero)),
                ctx.Implies(outOfBounds, v.eq(negOne)),
            );
        }
        return v;
    }

    // Built-in zero-alloc integer readers: bytes_u16_{le,be}_at (0..65535 or -1)
    // and bytes_u32_{le,be}_at (0..4294967295 or -1)
    if (
        calleeName === "bytes_u16_le_at" ||
        calleeName === "bytes_u16_be_at" ||
        calleeName === "bytes_u32_le_at" ||
        calleeName === "bytes_u32_be_at"
    ) {
        if (expr.args.length !== 2) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        const isU16 = calleeName === "bytes_u16_le_at" || calleeName === "bytes_u16_be_at";
        const width = isU16 ? 2 : 4;
        const maxVal = isU16 ? 65535 : 4294967295;
        const bLen = translateBytesLengthExpr(tctx, expr.args[0]!, contractId, functionName);
        const offVal = translateExpr(tctx, expr.args[1]!, contractId, functionName);
        if (offVal === null) return null;
        if (isBoolSort(offVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:${calleeName}:non_numeric` });
            return null;
        }
        const { ctx } = tctx;
        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        markOverApprox(tctx);
        const v = ctx.Int.const(`__${calleeName}_${seq}`);
        const zero = ctx.Int.val(0);
        const negOne = ctx.Int.val(-1);
        const widthVal = ctx.Int.val(width);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(
            v.ge(negOne),
            v.le(ctx.Int.val(maxVal)),
        );
        if (bLen !== null) {
            const endOff = offVal.add(widthVal);
            const inBounds = ctx.And(offVal.ge(zero), endOff.le(bLen));
            const outOfBounds = ctx.Or(offVal.lt(zero), endOff.gt(bLen));
            tctx.paramConstraints.push(
                ctx.Implies(inBounds, v.ge(zero)),
                ctx.Implies(outOfBounds, v.eq(negOne)),
            );
        }
        return v;
    }

    // Built-in json_len(h): deterministic non-negative Int per handle expression (`>= 0`)
    if (calleeName === "json_len") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:json_len" });
            return null;
        }
        const arg = expr.args[0]!;
        const errBefore = tctx.errors.length;
        const paramBefore = tctx.paramConstraints?.length ?? 0;
        const argVal = translateExpr(tctx, arg, contractId, functionName);
        if (argVal !== null && isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:json_len:non_numeric" });
            return null;
        }
        if (argVal !== null) {
            const key = `__json_len_${argVal.toString()}`;
            let lenVar = tctx.variables.get(key);
            if (!lenVar) {
                markOverApprox(tctx);
                lenVar = tctx.ctx.Int.const(key);
                tctx.variables.set(key, lenVar);
                if (!tctx.paramConstraints) tctx.paramConstraints = [];
                tctx.paramConstraints.push(lenVar.ge(tctx.ctx.Int.val(0)));
            }
            return lenVar;
        }

        // `json_len(h)` unconditionally returns `>= 0` in WASM (returns 0 for
        // invalid handles `<= 0` and non-containers, and non-negative count for
        // arrays/objects). Even when `h` itself is unmodeled (e.g. `match Ok(root)`,
        // unannotated `let`, or nested `json_field(...)`), returning a fresh
        // non-negative Int variable is 100% sound.
        //
        // Exception: inside a contract predicate (`pre`/`post`), preserve
        // unsupported-param failures so we do not reject a callee precondition
        // like `json_len(h) >= 1` when `h` was an unmodeled call-site argument.
        if (
            tctx.inContractPredicate &&
            arg.kind === "ident" &&
            tctx.unsupportedParams?.has(arg.name)
        ) {
            return null;
        }

        tctx.errors.length = errBefore;
        if (tctx.paramConstraints) {
            tctx.paramConstraints.length = paramBefore;
        }

        if (arg.kind === "ident") {
            const key = `__json_len_ident_${arg.name}`;
            let lenVar = tctx.variables.get(key);
            if (!lenVar) {
                const seq = tctx.builtinCounter ?? 0;
                tctx.builtinCounter = seq + 1;
                markOverApprox(tctx);
                // Unique SSA symbol name prevents aliasing if `arg.name` is shadowed later
                lenVar = tctx.ctx.Int.const(`__json_len_ident_${arg.name}_${seq}`);
                tctx.variables.set(key, lenVar);
                if (!tctx.paramConstraints) tctx.paramConstraints = [];
                tctx.paramConstraints.push(lenVar.ge(tctx.ctx.Int.val(0)));
            }
            return lenVar;
        }

        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        markOverApprox(tctx);
        const lenVar = tctx.ctx.Int.const(`__json_len_unmodeled_${seq}`);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(lenVar.ge(tctx.ctx.Int.val(0)));
        return lenVar;
    }

    // Built-in intToInt64(x): lossless mathematical integer widening (identity in SMT Int)
    if (calleeName === "intToInt64") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:intToInt64" });
            return null;
        }
        const argVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        if (argVal === null) return null;
        if (isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:intToInt64:non_numeric" });
            return null;
        }
        return argVal;
    }

    // Built-in intToFloat(x) / int64ToFloat(x): lossless Int -> Real promotion
    if (calleeName === "intToFloat" || calleeName === "int64ToFloat") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        const argVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        if (argVal === null) return null;
        if (isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:${calleeName}:non_numeric` });
            return null;
        }
        return toRealExpr(tctx, argVal);
    }

    // Built-in abs(x): exact ITE encoding `if x >= 0 then x else -x`
    if (calleeName === "abs") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:abs" });
            return null;
        }
        const argVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        if (argVal === null) return null;
        if (isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:abs:non_numeric" });
            return null;
        }
        const zero = argVal.sort?.name?.() === "Real" ? tctx.ctx.Real.val(0) : tctx.ctx.Int.val(0);
        return tctx.ctx.If(argVal.ge(zero), argVal, argVal.neg());
    }

    // Built-in min(a, b) / max(a, b): exact ITE encoding
    if (calleeName === "min" || calleeName === "max") {
        if (expr.args.length !== 2) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        let leftVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        let rightVal = translateExpr(tctx, expr.args[1]!, contractId, functionName);
        if (leftVal === null || rightVal === null) return null;
        if (isBoolSort(leftVal) || isBoolSort(rightVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:${calleeName}:non_numeric` });
            return null;
        }
        if (leftVal.sort?.name?.() !== rightVal.sort?.name?.()) {
            leftVal = toRealExpr(tctx, leftVal);
            rightVal = toRealExpr(tctx, rightVal);
        }
        const cond = calleeName === "min" ? leftVal.le(rightVal) : leftVal.ge(rightVal);
        return tctx.ctx.If(cond, leftVal, rightVal);
    }

    // Built-in round(x) / roundFloat(x): sound axioms `x - 0.5 <= v <= x + 0.5`
    // (holds for all rounding tie-breaking modes: half-up, half-away, ties-to-even).
    if (calleeName === "round" || calleeName === "roundFloat") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        const argVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        if (argVal === null) return null;
        if (isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:${calleeName}:non_numeric` });
            return null;
        }
        const { ctx } = tctx;
        const xReal = toRealExpr(tctx, argVal);
        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        markOverApprox(tctx);
        const vInt = ctx.Int.const(`__${calleeName}_${seq}`);
        const vReal = toRealExpr(tctx, vInt);
        const half = ctx.Real.val(0.5);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(
            vReal.ge(xReal.sub(half)),
            vReal.le(xReal.add(half)),
        );
        return calleeName === "roundFloat" ? vReal : vInt;
    }

    // Built-in floor(x) / floorFloat(x): exact axioms `v <= x && x < v + 1`
    if (calleeName === "floor" || calleeName === "floorFloat") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        const argVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        if (argVal === null) return null;
        if (isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:${calleeName}:non_numeric` });
            return null;
        }
        const { ctx } = tctx;
        const xReal = toRealExpr(tctx, argVal);
        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        const vInt = ctx.Int.const(`__${calleeName}_${seq}`);
        const vReal = toRealExpr(tctx, vInt);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(
            vReal.le(xReal),
            xReal.lt(vReal.add(ctx.Real.val(1))),
        );
        return calleeName === "floorFloat" ? vReal : vInt;
    }

    // Built-in ceil(x) / ceilFloat(x): exact axioms `x <= v && v < x + 1`
    if (calleeName === "ceil" || calleeName === "ceilFloat") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        const argVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        if (argVal === null) return null;
        if (isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:${calleeName}:non_numeric` });
            return null;
        }
        const { ctx } = tctx;
        const xReal = toRealExpr(tctx, argVal);
        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        const vInt = ctx.Int.const(`__${calleeName}_${seq}`);
        const vReal = toRealExpr(tctx, vInt);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(
            xReal.le(vReal),
            vReal.lt(xReal.add(ctx.Real.val(1))),
        );
        return calleeName === "ceilFloat" ? vReal : vInt;
    }

    // Built-in floatToInt(x) / floatToInt64(x): exact truncation-toward-zero axioms
    // `(x >= 0 => (v <= x && x < v + 1)) && (x <= 0 => (x <= v && v < x + 1))`
    if (calleeName === "floatToInt" || calleeName === "floatToInt64") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        const argVal = translateExpr(tctx, expr.args[0]!, contractId, functionName);
        if (argVal === null) return null;
        if (isBoolSort(argVal)) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:${calleeName}:non_numeric` });
            return null;
        }
        const { ctx } = tctx;
        const xReal = toRealExpr(tctx, argVal);
        const seq = tctx.builtinCounter ?? 0;
        tctx.builtinCounter = seq + 1;
        const vInt = ctx.Int.const(`__${calleeName}_${seq}`);
        const vReal = toRealExpr(tctx, vInt);
        const zero = ctx.Real.val(0);
        const one = ctx.Real.val(1);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(
            ctx.Implies(xReal.ge(zero), ctx.And(vReal.le(xReal), xReal.lt(vReal.add(one)))),
            ctx.Implies(xReal.le(zero), ctx.And(xReal.le(vReal), vReal.lt(xReal.add(one)))),
        );
        return vInt;
    }

    // Pure boolean string/bytes predicates: inside function bodies
    // (`!tctx.inContractPredicate`), soundly over-approximate with a fresh
    // unconstrained Bool so direct calls in `if`/`else`, `not`, `and`, `or`,
    // `match`, `block`, or return expressions behave uniformly with `let`-bound
    // calls instead of returning null and triggering `contract_skipped_unsupported_params`.
    // Inside contract predicates (`pre`/`post`), keep unmodeled so content-dependent
    // contracts are safely skipped/flagged rather than falsely proven.
    const pureBoolPredArity = PURE_BOOL_STRING_BYTES_PREDICATES.get(calleeName);
    if (
        pureBoolPredArity !== undefined &&
        !(tctx.module && getModuleFnMap(tctx.module, tctx).has(calleeName))
    ) {
        if (expr.args.length !== pureBoolPredArity) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
            return null;
        }
        if (!tctx.inContractPredicate) {
            const seq = tctx.builtinCounter ?? 0;
            tctx.builtinCounter = seq + 1;
            markOverApprox(tctx);
            return tctx.ctx.Bool.const(`__pred_${calleeName}_${seq}`);
        }
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:builtin:${calleeName}` });
        return null;
    }

    // Need module context for function lookup
    if (!tctx.module) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:no_module" });
        return null;
    }

    // Look up callee in module definitions (O(1) via cached fnMap)
    const calleeDef = getModuleFnMap(tctx.module, tctx).get(calleeName);
    if (!calleeDef) {
        const unsupportedNodeKind = BUILTIN_FUNCTIONS.has(calleeName)
            ? `call:builtin:${calleeName}`
            : `call:unknown_fn:${calleeName}`;
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind });
        return null;
    }

    // Arity check
    if (expr.args.length !== calleeDef.params.length) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
        return null;
    }

    const tryModularFallback = (
        errLenBefore: number,
        allowInductiveSelf: boolean = false,
        requirePostConstraints: boolean = false,
    ): any | null => {
        if (tctx.inContractPredicate) return null;
        const resolvedRet = resolveParamType(calleeDef.returnType, tctx.module);
        if (!resolvedRet) return null;

        const { ctx } = tctx;
        const seq = tctx.letCounter ?? 0;
        const freshName = `__call_${calleeName}_${seq}`;
        let freshVar: any | null = null;
        let freshEnumDef: EnumDef | undefined;
        const typeBounds: any[] = [];

        if (resolvedRet.kind === "basic") {
            if (resolvedRet.name === "Int" || resolvedRet.name === "Int64") {
                freshVar = ctx.Int.const(freshName);
            } else if (resolvedRet.name === "Float") {
                freshVar = ctx.Real.const(freshName);
            } else if (resolvedRet.name === "Bool") {
                freshVar = ctx.Bool.const(freshName);
            }
        } else if (resolvedRet.kind === "named") {
            const enumDef = findEnumDef(tctx.module, resolvedRet.name);
            if (isUnitEnumDef(enumDef)) {
                freshVar = ctx.Int.const(freshName);
                freshEnumDef = enumDef;
                typeBounds.push(
                    freshVar.ge(ctx.Int.val(0)),
                    freshVar.lt(ctx.Int.val(enumDef.variants.length)),
                );
            }
        }
        if (freshVar === null) return null;

        tctx.letCounter = seq + 1;
        const postConstraints: any[] = [];
        assertCalleePostconditions(
            tctx,
            expr,
            freshVar,
            freshEnumDef,
            contractId,
            functionName,
            postConstraints,
            allowInductiveSelf,
        );
        if (requirePostConstraints && postConstraints.length === 0) return null;
        // Inside function bodies (`inContractPredicate === false`), soundly
        // over-approximate uncontracted scalar / unit-enum helper calls as fresh
        // typed SMT constants (matching `applyLetBinding`) so enclosing expressions
        // like `max(0, helper(arr))` can still prove bounds cleanly.
        if (postConstraints.length === 0 && tctx.inContractPredicate !== false) return null;

        tctx.errors.length = errLenBefore;
        markOverApprox(tctx);
        if (!tctx.paramConstraints) tctx.paramConstraints = [];
        tctx.paramConstraints.push(...typeBounds, ...postConstraints);
        return freshVar;
    };

    const callErrStart = tctx.errors.length;

    // Direct self-recursion on a proven-terminating function: apply sound
    // well-founded inductive hypothesis (`pre(args) => post(args, res)`) directly.
    if (tctx.inductiveTargetFn !== undefined && calleeName === tctx.inductiveTargetFn) {
        const inductive = tryModularFallback(callErrStart, true);
        if (inductive !== null) return inductive;
    }

    // When modular summaries are preferred for recursive callees (e.g. termination
    // analysis), use the callee's verified postconditions directly instead of
    // unfolding one iteration of a recursive helper into branching ITEs.
    const calleeHasPosts = calleeDef.contracts.some(c => c.kind === "post" && c.condition);
    if (
        tctx.preferModularRecursiveCallees &&
        !tctx.inContractPredicate &&
        calleeHasPosts &&
        isFunctionSelfRecursive(tctx.module, calleeName, tctx)
    ) {
        const modular = tryModularFallback(callErrStart, false, true);
        if (modular !== null) return modular;
    }

    // Must be pure
    if (!calleeDef.effects.includes("pure")) {
        const modular = tryModularFallback(callErrStart);
        if (modular !== null) return modular;
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:not_pure:${calleeName}` });
        return null;
    }

    // Must have non-empty body
    if (calleeDef.body.length === 0) {
        const modular = tryModularFallback(callErrStart);
        if (modular !== null) return modular;
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:empty_body:${calleeName}` });
        return null;
    }

    // Recursion guard
    const depth = tctx.callDepth ?? 0;
    if (depth >= MAX_CALL_DEPTH) {
        const modular = tryModularFallback(callErrStart);
        if (modular !== null) return modular;
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:max_depth:${calleeName}` });
        return null;
    }

    const visited = tctx.visitedFunctions ?? new Set<string>();
    if (visited.has(calleeName)) {
        const modular = tryModularFallback(callErrStart);
        if (modular !== null) return modular;
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:recursive:${calleeName}` });
        return null;
    }

    // Save variable & param metadata state
    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const savedRecordTypes = tctx.recordVarTypes ? new Map(tctx.recordVarTypes) : undefined;
    const savedRecordPrefixes = tctx.recordVarSmtPrefix ? new Map(tctx.recordVarSmtPrefix) : undefined;
    const savedArrayElemTypes = tctx.arrayElementTypes ? new Map(tctx.arrayElementTypes) : undefined;
    const savedStringParams = tctx.stringParams ? new Set(tctx.stringParams) : undefined;
    const savedArrayParams = tctx.arrayParams ? new Set(tctx.arrayParams) : undefined;
    const savedBytesParams = tctx.bytesParams ? new Set(tctx.bytesParams) : undefined;
    const savedUnsupportedParams = tctx.unsupportedParams ? new Set(tctx.unsupportedParams) : undefined;
    const savedInContractPredicate = tctx.inContractPredicate;

    const nextVars = new Map<string, any>();
    const nextEnumTypes = new Map<string, EnumDef>();
    const nextRecordTypes = new Map<string, RecordDef>();
    const nextRecordPrefixes = new Map<string, string>();
    const nextArrayElemTypes = new Map<string, TypeExpr>();
    const nextStringParams = new Set<string>();
    const nextArrayParams = new Set<string>();
    const nextBytesParams = new Set<string>();
    const nextUnsupportedParams = new Set<string>();
    const freshRecordParamsToAssume: { paramName: string; recDef: RecordDef }[] = [];
    let argOverApproximated = false;

    // Translate and bind callee params (supporting String/Array/Bytes length, Enum, Record, and partial params)
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = expr.args[i]!;
        const resolvedType = resolveParamType(param.type, tctx.module);

        if (resolvedType?.kind === "basic" && resolvedType.name === "String") {
            nextStringParams.add(param.name);
            const lenExpr = resolveKnownLengthExpr(tctx, arg, "string");
            if (lenExpr !== null) nextVars.set(`__str_len_${param.name}`, lenExpr);
            else argOverApproximated = true;
            const byteLenExpr = resolveKnownLengthExpr(tctx, arg, "string_byte");
            if (byteLenExpr !== null) nextVars.set(`__str_byte_len_${param.name}`, byteLenExpr);
            continue;
        }

        if (resolvedType?.kind === "basic" && resolvedType.name === "Bytes") {
            nextBytesParams.add(param.name);
            const lenExpr = translateBytesLengthExpr(tctx, arg, contractId, functionName);
            if (lenExpr !== null) nextVars.set(`__bytes_len_${param.name}`, lenExpr);
            else argOverApproximated = true;
            continue;
        }

        if (resolvedType?.kind === "array") {
            nextArrayParams.add(param.name);
            nextArrayElemTypes.set(param.name, resolvedType.element);
            const lenExpr = resolveKnownLengthExpr(tctx, arg, "array");
            if (lenExpr !== null) nextVars.set(`__arr_len_${param.name}`, lenExpr);
            else argOverApproximated = true;
            continue;
        }

        const prevErrLen = tctx.errors.length;
        const z3Arg = translateExpr(tctx, arg, contractId, functionName);
        if (z3Arg !== null) {
            nextVars.set(param.name, z3Arg);
            if (resolvedType?.kind === "named") {
                const enumDef = findEnumDef(tctx.module, resolvedType.name);
                if (enumDef) nextEnumTypes.set(param.name, enumDef);
            }
        } else {
            const enumDefForParam =
                resolvedType?.kind === "named" ? findEnumDef(tctx.module, resolvedType.name) : undefined;
            const isScalarOrEnum =
                (resolvedType?.kind === "basic" &&
                    (resolvedType.name === "Int" ||
                        resolvedType.name === "Int64" ||
                        resolvedType.name === "Float" ||
                        resolvedType.name === "Bool")) ||
                (enumDefForParam !== undefined &&
                    enumDefForParam.variants.length > 0 &&
                    enumDefForParam.variants.every(v => v.fields.length === 0));
            if (isScalarOrEnum) {
                const modular = tryModularFallback(callErrStart);
                if (modular !== null) return modular;
                return null;
            }
            // Unsupported param type — leave uninterpreted; track RecordDef if known
            tctx.errors.length = prevErrLen;
            if (resolvedType?.kind === "named") {
                const recDef = findRecordDef(tctx.module, resolvedType.name);
                if (recDef) {
                    nextRecordTypes.set(param.name, recDef);
                    if (arg.kind === "ident" && savedRecordTypes?.get(arg.name) === recDef) {
                        const srcPrefix = savedRecordPrefixes?.get(arg.name) ?? arg.name;
                        nextRecordPrefixes.set(param.name, srcPrefix);
                        const srcDot = `${arg.name}.`;
                        const srcStr = `__str_len_${arg.name}.`;
                        const srcStrByte = `__str_byte_len_${arg.name}.`;
                        const srcArr = `__arr_len_${arg.name}.`;
                        const srcBytes = `__bytes_len_${arg.name}.`;
                        for (const [k, v] of savedVars) {
                            if (k.startsWith(srcDot)) {
                                nextVars.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                            } else if (k.startsWith(srcStr)) {
                                nextVars.set(`__str_len_${param.name}.${k.slice(srcStr.length)}`, v);
                            } else if (k.startsWith(srcStrByte)) {
                                nextVars.set(`__str_byte_len_${param.name}.${k.slice(srcStrByte.length)}`, v);
                            } else if (k.startsWith(srcArr)) {
                                nextVars.set(`__arr_len_${param.name}.${k.slice(srcArr.length)}`, v);
                            } else if (k.startsWith(srcBytes)) {
                                nextVars.set(`__bytes_len_${param.name}.${k.slice(srcBytes.length)}`, v);
                            }
                        }
                        if (savedEnumTypes) {
                            for (const [k, v] of savedEnumTypes) {
                                if (k.startsWith(srcDot)) {
                                    nextEnumTypes.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                                }
                            }
                        }
                    } else if (arg.kind === "record_expr") {
                        for (const f of recDef.fields) {
                            const init = arg.fields.find(fi => fi.name === f.name)?.value ?? f.defaultValue;
                            if (!init) continue;
                            const ft = resolveParamType(f.type, tctx.module);
                            if (ft?.kind === "basic" && ft.name === "String") {
                                const lenExpr = resolveKnownLengthExpr(tctx, init, "string");
                                if (lenExpr !== null) nextVars.set(`__str_len_${param.name}.${f.name}`, lenExpr);
                                const byteLenExpr = resolveKnownLengthExpr(tctx, init, "string_byte");
                                if (byteLenExpr !== null) nextVars.set(`__str_byte_len_${param.name}.${f.name}`, byteLenExpr);
                                continue;
                            }
                            if (ft?.kind === "basic" && ft.name === "Bytes") {
                                const lenExpr = translateBytesLengthExpr(tctx, init, contractId, functionName);
                                tctx.errors.length = prevErrLen;
                                if (lenExpr !== null) nextVars.set(`__bytes_len_${param.name}.${f.name}`, lenExpr);
                                continue;
                            }
                            const z3Field = translateExpr(tctx, init, contractId, functionName);
                            tctx.errors.length = prevErrLen;
                            if (z3Field !== null) {
                                nextVars.set(`${param.name}.${f.name}`, z3Field);
                            }
                        }
                    } else {
                        const arrRec = arg.kind === "call" ? resolveArrayGetRecord(tctx, arg) : null;
                        if (arrRec && arrRec.recDef.name === recDef.name) {
                            nextRecordPrefixes.set(param.name, arrRec.smtPrefix);
                            const srcDot = `${arrRec.rootName}.`;
                            const srcStr = `__str_len_${arrRec.rootName}.`;
                            const srcStrByte = `__str_byte_len_${arrRec.rootName}.`;
                            const srcArr = `__arr_len_${arrRec.rootName}.`;
                            const srcBytes = `__bytes_len_${arrRec.rootName}.`;
                            for (const [k, v] of tctx.variables) {
                                if (k.startsWith(srcDot)) {
                                    nextVars.set(`${param.name}.${k.slice(srcDot.length)}`, v);
                                } else if (k.startsWith(srcStr)) {
                                    nextVars.set(`__str_len_${param.name}.${k.slice(srcStr.length)}`, v);
                                } else if (k.startsWith(srcStrByte)) {
                                    nextVars.set(`__str_byte_len_${param.name}.${k.slice(srcStrByte.length)}`, v);
                                } else if (k.startsWith(srcArr)) {
                                    nextVars.set(`__arr_len_${param.name}.${k.slice(srcArr.length)}`, v);
                                } else if (k.startsWith(srcBytes)) {
                                    nextVars.set(`__bytes_len_${param.name}.${k.slice(srcBytes.length)}`, v);
                                }
                            }
                        } else {
                            const seq = tctx.letCounter ?? 0;
                            tctx.letCounter = seq + 1;
                            markOverApprox(tctx);
                            nextRecordPrefixes.set(param.name, `__arg_${param.name}_${seq}`);
                            freshRecordParamsToAssume.push({ paramName: param.name, recDef });
                        }
                    }
                }
            }
            nextUnsupportedParams.add(param.name);
        }
    }

    tctx.variables = nextVars;
    tctx.enumVarTypes = nextEnumTypes;
    tctx.recordVarTypes = nextRecordTypes;
    tctx.recordVarSmtPrefix = nextRecordPrefixes;
    tctx.arrayElementTypes = nextArrayElemTypes;
    tctx.stringParams = nextStringParams;
    tctx.arrayParams = nextArrayParams;
    tctx.bytesParams = nextBytesParams;
    tctx.unsupportedParams = nextUnsupportedParams;
    tctx.inContractPredicate = Boolean(savedInContractPredicate);

    for (const { paramName, recDef } of freshRecordParamsToAssume) {
        assertRecordInvariants(
            tctx,
            paramName,
            recDef,
            contractId,
            calleeName,
            tctx.paramConstraints,
        );
    }

    // Set recursion guard state
    const savedDepth = tctx.callDepth;
    const savedVisited = tctx.visitedFunctions;
    tctx.callDepth = depth + 1;
    tctx.visitedFunctions = new Set(visited);
    tctx.visitedFunctions.add(calleeName);

    // Track whether inlining the callee body introduces any over-approximation
    const overApproxBefore = tctx.overApproxCount ?? 0;

    // Translate callee body (supports multi-expression bodies with let bindings)
    const result = translateExprList(tctx, calleeDef.body, contractId, functionName);

    // Restore state
    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    tctx.recordVarTypes = savedRecordTypes;
    tctx.recordVarSmtPrefix = savedRecordPrefixes;
    tctx.arrayElementTypes = savedArrayElemTypes;
    tctx.stringParams = savedStringParams;
    tctx.arrayParams = savedArrayParams;
    tctx.bytesParams = savedBytesParams;
    tctx.unsupportedParams = savedUnsupportedParams;
    tctx.inContractPredicate = savedInContractPredicate;
    tctx.callDepth = savedDepth;
    tctx.visitedFunctions = savedVisited;

    if (result === null) {
        const modular = tryModularFallback(callErrStart);
        if (modular !== null) return modular;
    } else if (
        !tctx.inContractPredicate &&
        calleeHasPosts &&
        ((tctx.overApproxCount ?? 0) > overApproxBefore || nextUnsupportedParams.size > 0 || argOverApproximated)
    ) {
        // Soundly strengthen the inlined result with the callee's verified postconditions
        // ONLY when inlining introduced an over-approximation (fresh unconstrained var)
        // or received an unsupported/partially-approximated parameter. When inlining is
        // 100% exact, asserting redundant callee postconditions into paramConstraints
        // cross-couples variables across helpers and defeats Tier-1 additive separability.
        const resolvedRet = resolveParamType(calleeDef.returnType, tctx.module);
        const retEnumDef =
            resolvedRet?.kind === "named" ? findEnumDef(tctx.module, resolvedRet.name) : undefined;
        assertCalleePostconditions(
            tctx,
            expr,
            result,
            isUnitEnumDef(retEnumDef) ? retEnumDef : undefined,
            contractId,
            functionName,
            (tctx.paramConstraints ??= []),
        );
    }

    return result;
}

// ---------------------------------------------------------------------------
// Block expression → walk body, return last
// ---------------------------------------------------------------------------

function translateBlock(
    tctx: TranslationContext,
    expr: Expression & { kind: "block" },
    contractId: string,
    functionName: string,
): any | null {
    return translateExprList(tctx, expr.body, contractId, functionName);
}

// ---------------------------------------------------------------------------
// Quantifier (forall / exists) → Z3 ForAll / Exists
// ---------------------------------------------------------------------------

function translateQuantifier(
    tctx: TranslationContext,
    expr: Expression & { kind: "forall" | "exists" },
    contractId: string,
    functionName: string,
): any | null {
    const { ctx } = tctx;

    // Translate range bounds
    const fromZ3 = translateExpr(tctx, expr.range.from, contractId, functionName);
    const toZ3 = translateExpr(tctx, expr.range.to, contractId, functionName);
    if (fromZ3 === null || toZ3 === null) return null;

    // Create a fresh Z3 integer constant for the bound variable
    const boundVar = ctx.Int.const(expr.variable);

    // Save variable state, bind the quantified variable
    const savedVars = new Map(tctx.variables);
    tctx.variables.set(expr.variable, boundVar);

    // Translate the body predicate
    const bodyZ3 = translateExpr(tctx, expr.body, contractId, functionName);

    // Restore variables
    tctx.variables = savedVars;

    if (bodyZ3 === null) return null;

    // Range constraint: from <= variable < to
    const rangeConstraint = ctx.And(boundVar.ge(fromZ3), boundVar.lt(toZ3));

    if (expr.kind === "forall") {
        // ∀ variable ∈ [from, to) → body
        // Encoded as: ForAll([variable], range => body)
        if (!ctx.ForAll) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "forall" });
            return null;
        }
        return ctx.ForAll([boundVar], ctx.Implies(rangeConstraint, bodyZ3));
    } else {
        // ∃ variable ∈ [from, to) ∧ body
        // Encoded as: Exists([variable], range ∧ body)
        if (!ctx.Exists) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "exists" });
            return null;
        }
        return ctx.Exists([boundVar], ctx.And(rangeConstraint, bodyZ3));
    }
}

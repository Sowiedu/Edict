// =============================================================================
// Edict Expression → Z3 Expression Translator
// =============================================================================
// Translates Edict AST Expression nodes into Z3 SMT expressions.
// Unsupported expression kinds return null and push a TranslationError.

import type { Expression, Param, EdictModule, FunctionDef, EnumDef, TypeDef, TypeExpr } from "../ast/nodes.js";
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
    /** Implicit solver constraints from parameter types (enum tag bounds, string_length >= 0, array_length >= 0) */
    paramConstraints?: any[];
    /** String-typed parameters (length modeled via __str_len_<name> >= 0) */
    stringParams?: Set<string>;
    /** Array-typed parameters (length modeled via __arr_len_<name> >= 0) */
    arrayParams?: Set<string>;
    /** Uninterpreted parameters whose types cannot be modeled directly (Record, payload Enum, etc.) */
    unsupportedParams?: Set<string>;
    /** EnumDef lookup by variable name for enum-typed parameters and let bindings */
    enumVarTypes?: Map<string, EnumDef>;
    /** Monotonic counter for fresh SSA names of abstracted unmodeled let bindings */
    letCounter?: number;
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
    if (!tctx.unsupportedParams) tctx.unsupportedParams = new Set();
    if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();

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
                    tctx.variables.set(`__str_len_${p.name}`, lenVar);
                    tctx.paramConstraints.push(lenVar.ge(ctx.Int.val(0)));
                    tctx.stringParams.add(p.name);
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

    // Track whether this missing identifier is an unsupported/string/array parameter
    const isUnsupportedParam =
        tctx.unsupportedParams?.has(name) ||
        tctx.stringParams?.has(name) ||
        tctx.arrayParams?.has(name);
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
    const left = translateExpr(tctx, expr.left, contractId, functionName);
    const right = translateExpr(tctx, expr.right, contractId, functionName);
    if (left === null || right === null) return null;

    const { ctx } = tctx;

    switch (expr.op) {
        // Arithmetic
        case "+": return left.add(right);
        case "-": return left.sub(right);
        case "*": return left.mul(right);
        case "/": return left.div(right);
        case "%": return left.mod(right);

        // Comparison
        case "==": return left.eq(right);
        case "!=": return left.neq(right);
        case "<": return left.lt(right);
        case ">": return left.gt(right);
        case "<=": return left.le(right);
        case ">=": return left.ge(right);

        // Logical
        case "and": return ctx.And(left, right);
        case "or": return ctx.Or(left, right);
        case "implies": return ctx.Implies(left, right);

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
        case "not": return tctx.ctx.Not(operand);
        case "-": return operand.neg();
        default:
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `unop:${expr.op}` });
            return null;
    }
}

// ---------------------------------------------------------------------------
// Field access (e.g., x.length → fresh Z3 Int variable)
// ---------------------------------------------------------------------------

function translateAccess(
    tctx: TranslationContext,
    expr: Expression & { kind: "access" },
    contractId: string,
    functionName: string,
): any | null {
    // Compute a synthetic variable name from the target
    let targetName: string;
    if (expr.target.kind === "ident") {
        targetName = expr.target.name;
    } else {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "access:complex_target" });
        return null;
    }

    const varName = `${targetName}.${expr.field}`;

    // Reuse if already created, otherwise create fresh Int variable
    let v = tctx.variables.get(varName);
    if (!v) {
        v = tctx.ctx.Int.const(varName);
        tctx.variables.set(varName, v);
    }
    return v;
}

// ---------------------------------------------------------------------------
// Expression list & Let-binding helpers (shared across verify & record-invariants)
// ---------------------------------------------------------------------------

export interface LetBindingInput {
    name: string;
    type?: TypeExpr;
    value: Expression;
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
            return expr.op === "not" ? { kind: "basic", name: "Bool" } : undefined;
        case "enum_constructor":
            return { kind: "named", name: expr.enumName };
        case "call": {
            if (expr.fn.kind !== "ident") return undefined;
            const fnName = expr.fn.name;
            if (module) {
                const fnDef = module.definitions.find(
                    (d): d is FunctionDef => d.kind === "fn" && d.name === fnName,
                );
                if (fnDef?.returnType) return fnDef.returnType;
            }
            const builtin = BUILTIN_FUNCTIONS.get(fnName);
            if (builtin && builtin.type.returnType.kind !== "type_var") {
                return builtin.type.returnType;
            }
            return undefined;
        }
        case "if": {
            const thenLast = expr.then[expr.then.length - 1];
            const t = thenLast ? inferFallbackLetType(thenLast, module) : undefined;
            if (t) return t;
            const elseLast = expr.else?.[expr.else.length - 1];
            return elseLast ? inferFallbackLetType(elseLast, module) : undefined;
        }
        case "block": {
            const last = expr.body[expr.body.length - 1];
            return last ? inferFallbackLetType(last, module) : undefined;
        }
        case "match": {
            for (const arm of expr.arms) {
                const last = arm.body[arm.body.length - 1];
                const t = last ? inferFallbackLetType(last, module) : undefined;
                if (t) return t;
            }
            return undefined;
        }
        default:
            return undefined;
    }
}

/**
 * Check whether `startFn` can transitively call `targetFn` within `module`.
 * Used to guard modular callee postcondition assumptions against direct or
 * mutual circular self-proofs.
 */
function calleeCanReach(
    module: EdictModule,
    startFn: string,
    targetFn: string,
): boolean {
    if (startFn === targetFn) return true;
    const fnMap = new Map<string, FunctionDef>();
    for (const def of module.definitions) {
        if (def.kind === "fn") fnMap.set(def.name, def);
    }

    const visited = new Set<string>([startFn]);
    const queue: string[] = [startFn];

    while (queue.length > 0) {
        const curName = queue.shift()!;
        const fnDef = fnMap.get(curName);
        if (!fnDef) continue;

        let reached = false;
        for (const expr of fnDef.body) {
            walkExpression(expr, {
                enter(node) {
                    if (node.kind === "call" && node.fn.kind === "ident") {
                        const next = node.fn.name;
                        if (next === targetFn) {
                            reached = true;
                            return false;
                        }
                        if (!visited.has(next) && fnMap.has(next)) {
                            visited.add(next);
                            queue.push(next);
                        }
                    }
                },
            });
            if (reached) return true;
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
): void {
    const module = callerTctx.module;
    if (!module || callExpr.fn.kind !== "ident") return;

    const calleeName = callExpr.fn.name;
    // Prevent direct or mutual circular postcondition self-assumption
    if (
        calleeName === enclosingFnName ||
        callerTctx.visitedFunctions?.has(calleeName) ||
        calleeCanReach(module, calleeName, enclosingFnName)
    ) {
        return;
    }

    const calleeDef = module.definitions.find(
        (d): d is FunctionDef => d.kind === "fn" && d.name === calleeName,
    );
    if (!calleeDef || calleeDef.params.length !== callExpr.args.length) return;

    const calleePosts = calleeDef.contracts.filter(c => c.kind === "post" && c.condition);
    if (calleePosts.length === 0) return;

    const { ctx } = callerTctx;
    const calleeVars = new Map<string, any>();
    const calleeEnumTypes = new Map<string, EnumDef>();
    const calleeStringParams = new Set<string>();
    const calleeArrayParams = new Set<string>();
    const calleeUnsupportedParams = new Set<string>();

    const savedErrLen = callerTctx.errors.length;
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = callExpr.args[i]!;
        const resolvedParamType = resolveParamType(param.type, module);

        if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "String") {
            calleeStringParams.add(param.name);
            if (arg.kind === "literal" && typeof arg.value === "string") {
                calleeVars.set(`__str_len_${param.name}`, ctx.Int.val(arg.value.length));
            } else if (arg.kind === "ident" && callerTctx.variables.has(`__str_len_${arg.name}`)) {
                calleeVars.set(`__str_len_${param.name}`, callerTctx.variables.get(`__str_len_${arg.name}`));
            }
            continue;
        }

        if (resolvedParamType?.kind === "array") {
            calleeArrayParams.add(param.name);
            if (arg.kind === "array") {
                calleeVars.set(`__arr_len_${param.name}`, ctx.Int.val(arg.elements.length));
            } else if (arg.kind === "ident" && callerTctx.variables.has(`__arr_len_${arg.name}`)) {
                calleeVars.set(`__arr_len_${param.name}`, callerTctx.variables.get(`__arr_len_${arg.name}`));
            }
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
        unsupportedParams: calleeUnsupportedParams,
        enumVarTypes: calleeEnumTypes,
        letCounter: callerTctx.letCounter ?? 0,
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
        const z3Post = translateExpr(calleeTctx, post.condition!, post.id, calleeName);
        calleeTctx.errors = [];
        if (z3Post !== null && z3Post.sort?.name?.() === "Bool") {
            constraintsTarget.push(preConj !== null ? ctx.Implies(preConj, z3Post) : z3Post);
        }
    }

    callerTctx.letCounter = calleeTctx.letCounter;
}

/**
 * Apply a `let` binding to `tctx`:
 * - Tracks `__str_len_<name>` for string literals/aliases and `__arr_len_<name>` for arrays.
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
        tctx.variables.delete(name);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.enumVarTypes?.delete(name);
        return;
    }
    if (
        valueExpr.kind === "ident" &&
        !tctx.variables.has(valueExpr.name) &&
        tctx.variables.has(`__str_len_${valueExpr.name}`)
    ) {
        tctx.variables.set(`__str_len_${name}`, tctx.variables.get(`__str_len_${valueExpr.name}`));
        tctx.variables.delete(name);
        tctx.variables.delete(`__arr_len_${name}`);
        tctx.enumVarTypes?.delete(name);
        return;
    }

    // Preserve array length for let-bound array literals or array params
    if (valueExpr.kind === "array") {
        tctx.variables.set(`__arr_len_${name}`, ctx.Int.val(valueExpr.elements.length));
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.enumVarTypes?.delete(name);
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
        tctx.enumVarTypes?.delete(name);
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
        tctx.variables.delete(`__arr_len_${name}`);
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

    // Fallback: abstract unmodeled scalar / unit-enum / length-tracked let bindings
    const rawType = lb.type ?? inferFallbackLetType(valueExpr, tctx.module);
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
                const lenVar = ctx.Int.const(`__str_len_${freshName}`);
                tctx.variables.set(`__str_len_${name}`, lenVar);
                tctx.variables.delete(name);
                tctx.variables.delete(`__arr_len_${name}`);
                tctx.enumVarTypes?.delete(name);
                constraintsTarget.push(lenVar.ge(ctx.Int.val(0)));
                tctx.errors.length = prevErrLen;
                return;
            }
        }
    } else if (resolvedType?.kind === "array") {
        const lenVar = ctx.Int.const(`__arr_len_${freshName}`);
        tctx.variables.set(`__arr_len_${name}`, lenVar);
        tctx.variables.delete(name);
        tctx.variables.delete(`__str_len_${name}`);
        tctx.enumVarTypes?.delete(name);
        constraintsTarget.push(lenVar.ge(ctx.Int.val(0)));
        tctx.errors.length = prevErrLen;
        return;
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
        }
    }

    if (abstracted && freshVar !== null) {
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
        tctx.variables.delete(`__arr_len_${name}`);
        if (freshEnumDef) {
            if (!tctx.enumVarTypes) tctx.enumVarTypes = new Map();
            tctx.enumVarTypes.set(name, freshEnumDef);
        } else {
            tctx.enumVarTypes?.delete(name);
        }
        tctx.errors.length = prevErrLen;
        return;
    }

    // Unmodeled composite type (Record, Option, Result, payload Enum, unknown)
    tctx.variables.delete(name);
    tctx.variables.delete(`__str_len_${name}`);
    tctx.variables.delete(`__arr_len_${name}`);
    tctx.enumVarTypes?.delete(name);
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

    const cond = translateExpr(tctx, expr.condition, contractId, functionName);
    if (cond === null) return null;

    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const thenVal = translateExprList(tctx, expr.then, contractId, functionName);
    tctx.variables = new Map(savedVars);
    tctx.enumVarTypes = savedEnumTypes ? new Map(savedEnumTypes) : undefined;
    if (thenVal === null) return null;

    const elseVal = translateExprList(tctx, expr.else, contractId, functionName);
    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    if (elseVal === null) return null;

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

function translateMatch(
    tctx: TranslationContext,
    expr: Expression & { kind: "match" },
    contractId: string,
    functionName: string,
): any | null {
    const target = translateExpr(tctx, expr.target, contractId, functionName);
    if (target === null) return null;

    if (expr.arms.length === 0) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "match:empty" });
        return null;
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

    // Built-in string_length(s): return __str_len_<s> or literal string length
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
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:string_length:unsupported_arg" });
        return null;
    }

    // Built-in array_length(a): return __arr_len_<a> or array literal element count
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
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:array_length:unsupported_arg" });
        return null;
    }

    // Built-in intToInt64(x): lossless mathematical integer widening (identity in SMT Int)
    if (calleeName === "intToInt64") {
        if (expr.args.length !== 1) {
            tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:arity:intToInt64" });
            return null;
        }
        return translateExpr(tctx, expr.args[0]!, contractId, functionName);
    }

    // Need module context for function lookup
    if (!tctx.module) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: "call:no_module" });
        return null;
    }

    // Look up callee in module definitions
    const calleeDef = tctx.module.definitions.find(
        (d): d is FunctionDef => d.kind === "fn" && d.name === calleeName,
    );
    if (!calleeDef) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:unknown_fn:${calleeName}` });
        return null;
    }

    // Must be pure
    if (!calleeDef.effects.includes("pure")) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:not_pure:${calleeName}` });
        return null;
    }

    // Must have non-empty body
    if (calleeDef.body.length === 0) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:empty_body:${calleeName}` });
        return null;
    }

    // Recursion guard
    const depth = tctx.callDepth ?? 0;
    if (depth >= MAX_CALL_DEPTH) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:max_depth:${calleeName}` });
        return null;
    }

    const visited = tctx.visitedFunctions ?? new Set<string>();
    if (visited.has(calleeName)) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:recursive:${calleeName}` });
        return null;
    }

    // Arity check
    if (expr.args.length !== calleeDef.params.length) {
        tctx.errors.push({ contractId, functionName, unsupportedNodeKind: `call:arity:${calleeName}` });
        return null;
    }

    // Save variable & param metadata state
    const savedVars = new Map(tctx.variables);
    const savedEnumTypes = tctx.enumVarTypes ? new Map(tctx.enumVarTypes) : undefined;
    const savedStringParams = tctx.stringParams ? new Set(tctx.stringParams) : undefined;
    const savedArrayParams = tctx.arrayParams ? new Set(tctx.arrayParams) : undefined;
    const savedUnsupportedParams = tctx.unsupportedParams ? new Set(tctx.unsupportedParams) : undefined;

    const nextVars = new Map<string, any>();
    const nextEnumTypes = new Map<string, EnumDef>();
    const nextStringParams = new Set<string>();
    const nextArrayParams = new Set<string>();
    const nextUnsupportedParams = new Set<string>();

    // Translate and bind callee params (supporting String/Array length, Enum, and partial params)
    for (let i = 0; i < calleeDef.params.length; i++) {
        const param = calleeDef.params[i]!;
        const arg = expr.args[i]!;
        const resolvedType = resolveParamType(param.type, tctx.module);

        if (resolvedType?.kind === "basic" && resolvedType.name === "String") {
            nextStringParams.add(param.name);
            if (arg.kind === "literal" && typeof arg.value === "string") {
                nextVars.set(`__str_len_${param.name}`, tctx.ctx.Int.val(arg.value.length));
            } else if (arg.kind === "ident" && savedVars.has(`__str_len_${arg.name}`)) {
                nextVars.set(`__str_len_${param.name}`, savedVars.get(`__str_len_${arg.name}`));
            }
            continue;
        }

        if (resolvedType?.kind === "array") {
            nextArrayParams.add(param.name);
            if (arg.kind === "array") {
                nextVars.set(`__arr_len_${param.name}`, tctx.ctx.Int.val(arg.elements.length));
            } else if (arg.kind === "ident" && savedVars.has(`__arr_len_${arg.name}`)) {
                nextVars.set(`__arr_len_${param.name}`, savedVars.get(`__arr_len_${arg.name}`));
            }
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
                return null;
            }
            // Unsupported param type — leave uninterpreted; body fails only if it actually uses it
            tctx.errors.length = prevErrLen;
            nextUnsupportedParams.add(param.name);
        }
    }

    tctx.variables = nextVars;
    tctx.enumVarTypes = nextEnumTypes;
    tctx.stringParams = nextStringParams;
    tctx.arrayParams = nextArrayParams;
    tctx.unsupportedParams = nextUnsupportedParams;

    // Set recursion guard state
    const savedDepth = tctx.callDepth;
    const savedVisited = tctx.visitedFunctions;
    tctx.callDepth = depth + 1;
    tctx.visitedFunctions = new Set(visited);
    tctx.visitedFunctions.add(calleeName);

    // Translate callee body (supports multi-expression bodies with let bindings)
    const result = translateExprList(tctx, calleeDef.body, contractId, functionName);

    // Restore state
    tctx.variables = savedVars;
    tctx.enumVarTypes = savedEnumTypes;
    tctx.stringParams = savedStringParams;
    tctx.arrayParams = savedArrayParams;
    tctx.unsupportedParams = savedUnsupportedParams;
    tctx.callDepth = savedDepth;
    tctx.visitedFunctions = savedVisited;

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

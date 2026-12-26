// =============================================================================
// Static Uniqueness / Ownership Analysis for COW Array & String Reuse
// =============================================================================
// Identifies self-tail-recursive parameters (Array<T> or String) that are
// linearly threaded through a TCO loop without aliasing or escaping, enabling
// safe in-place copy-on-write mutation while preserving 100% immutable semantics
// for any caller-supplied value (owned starts at 0 on entry, flips to 1 after
// the first fresh COW allocation).

import type { IRCall, IRExpr, IRFunction, IRLet } from "../ir/types.js";
import type { Pattern } from "../ast/nodes.js";
import type { TypeExpr } from "../ast/types.js";

/** Pure WASM read-only builtins that inspect a value without aliasing or caching it. */
const PURE_READ_ONLY_BUILTINS = new Set([
    "array_length",
    "array_get",
    "array_isEmpty",
    "array_contains",
    "string_length",
    "string_byte_length",
    "string_byte_at",
    "string_contains",
    "string_contains_ci",
    "string_startsWith",
    "string_endsWith",
    "string_indexOf",
    "string_equals",
    "bytes_length",
    "bytes_byte_at",
    "bytes_ct_eq",
    "bytes_is_valid_base64",
    "bytes_is_valid_base64_strict",
]);

/** Read-only parameter slot indices per pure scalar-returning user function. */
export type ReadOnlyParamMap = ReadonlyMap<string, ReadonlySet<number>>;

/** Plan entry for a linear COW `ir_let` binding inside a TCO tail sequence. */
export interface CowLetBindingPlan {
    /** 0-based parameter slot index owned by this linear binding. */
    readonly paramSlot: number;
    /** Active linear variable name consumed by the `ir_let` initializer. */
    readonly sourceVarName: string;
}

/** Complete ownership & COW lowering plan for a self-tail-recursive function. */
export interface TcoOwnershipPlan {
    /** 0-based parameter indices eligible for runtime `__owned` COW reuse. */
    readonly eligibleSlots: Set<number>;
    /** Proven-safe COW `ir_let` nodes keyed by node identity. */
    readonly cowLets: Map<IRLet, CowLetBindingPlan>;
    /** Active linear variable name per owned slot at each self-tail-call site. */
    readonly callSlotVars: Map<IRCall, Map<number, string>>;
    /** Fixed-point map of proven read-only non-escaping user helper parameters. */
    readonly readOnlyParams: ReadOnlyParamMap;
}

/** Return true if a type supports COW linear reuse (Array or String). */
export function isCowReusableType(t: TypeExpr): boolean {
    const unwrapped = unwrapWrapperTypes(t);
    return unwrapped.kind === "array" || (unwrapped.kind === "basic" && unwrapped.name === "String");
}

function unwrapWrapperTypes(t: TypeExpr): TypeExpr {
    let cur = t;
    while (
        cur.kind === "refined"
        || cur.kind === "confidence"
        || cur.kind === "provenance"
        || cur.kind === "fresh"
    ) {
        cur = cur.base;
    }
    return cur;
}

/** Return true if a return type is a pure scalar (cannot return or wrap a heap reference). */
function isPureScalarType(t: TypeExpr): boolean {
    const unwrapped = unwrapWrapperTypes(t);
    if (unwrapped.kind === "unit_type") return true;
    return unwrapped.kind === "basic"
        && (unwrapped.name === "Int"
            || unwrapped.name === "Int64"
            || unwrapped.name === "Float"
            || unwrapped.name === "Bool");
}

/** Return true if a match pattern binds `name`. */
function patternBindsName(pattern: Pattern, name: string): boolean {
    switch (pattern.kind) {
        case "binding":
            return pattern.name === name;
        case "constructor":
            return pattern.fields.some(f => patternBindsName(f, name));
        case "wildcard":
        case "literal_pattern":
            return false;
    }
}

/** Return true if a match pattern binds any name in `names`. */
function patternBindsAny(pattern: Pattern, names: ReadonlySet<string>): boolean {
    if (names.size === 0) return false;
    switch (pattern.kind) {
        case "binding":
            return names.has(pattern.name);
        case "constructor":
            return pattern.fields.some(f => patternBindsAny(f, names));
        case "wildcard":
        case "literal_pattern":
            return false;
    }
}

/**
 * Compute the greatest fixed-point map of pure, scalar-returning user functions
 * whose parameters are guaranteed read-only and non-escaping.
 *
 * A user function `g`'s parameter `p` at index `argIdx` is read-only & non-escaping if:
 * - `g` is a top-level non-lambda function with pure effects only
 * - `g` returns a pure scalar (`Int`, `Int64`, `Float`, `Bool`, or unit type)
 * - Every expression in `g.body` satisfies `checkReadOnlyExpr(..., p.name, roMap)`
 */
export function computeReadOnlyUserParams(
    allFns: readonly IRFunction[],
): Map<string, Set<number>> {
    const fnMap = new Map<string, IRFunction>();
    const roMap = new Map<string, Set<number>>();

    for (const fn of allFns) {
        if (fn.isLambda) continue;
        if (!fn.effects.every(e => e === "pure")) continue;
        if (!isPureScalarType(fn.resolvedReturnType)) continue;
        fnMap.set(fn.name, fn);
        const slots = new Set<number>();
        for (let i = 0; i < fn.params.length; i++) {
            slots.add(i);
        }
        if (slots.size > 0) {
            roMap.set(fn.name, slots);
        }
    }

    let changed = true;
    while (changed) {
        changed = false;
        for (const [fnName, slots] of roMap) {
            const fn = fnMap.get(fnName);
            if (!fn) continue;
            for (const slot of [...slots]) {
                const pName = fn.params[slot]!.name;
                if (!fn.body.every(e => checkReadOnlyExpr(e, pName, roMap))) {
                    slots.delete(slot);
                    changed = true;
                }
            }
            if (slots.size === 0) {
                roMap.delete(fnName);
            }
        }
    }

    return roMap;
}

/**
 * Return true if user function `fnName`'s parameter at `argIdx` is proven
 * read-only and non-escaping across `allFns`.
 */
export function isUserFnParamReadOnly(
    fnName: string,
    argIdx: number,
    allFns: readonly IRFunction[],
): boolean {
    const roMap = computeReadOnlyUserParams(allFns);
    return roMap.get(fnName)?.has(argIdx) ?? false;
}

/**
 * Determine which parameter indices of a self-tail-recursive function `irFn`
 * can safely carry a runtime `__owned` flag across loop iterations.
 *
 * @param irFn - Candidate self-tail-recursive IR function
 * @param allFns - All module IR functions (used for pure read-only helper analysis)
 * @returns Set of 0-based parameter indices eligible for COW reuse
 */
export function findUniqueTcoParams(
    irFn: IRFunction,
    allFns: readonly IRFunction[] = [],
): Set<number> {
    return analyzeUniqueTcoParams(irFn, allFns).eligibleSlots;
}

/**
 * Analyze a self-tail-recursive function `irFn` and produce the full ownership
 * plan including eligible COW parameter slots, linear COW `ir_let` bindings,
 * active variable mappings at each self-tail-call site, and pure read-only helpers.
 *
 * @param irFn - Candidate self-tail-recursive IR function
 * @param allFns - All module IR functions (used for pure read-only helper analysis)
 * @returns Ownership and COW lowering plan
 */
export function analyzeUniqueTcoParams(
    irFn: IRFunction,
    allFns: readonly IRFunction[] = [],
): TcoOwnershipPlan {
    const readOnlyParams = allFns.length > 0
        ? computeReadOnlyUserParams(allFns)
        : new Map<string, Set<number>>();
    const eligibleSlots = new Set<number>();
    const cowLets = new Map<IRLet, CowLetBindingPlan>();
    const callSlotVars = new Map<IRCall, Map<number, string>>();
    const fnParamNames = new Set(irFn.params.map(p => p.name));

    for (let paramIdx = 0; paramIdx < irFn.params.length; paramIdx++) {
        const param = irFn.params[paramIdx]!;
        if (!isCowReusableType(param.resolvedType)) continue;

        const slotCowLets = new Map<IRLet, string>();
        const slotCallVars = new Map<IRCall, string>();
        const ok = checkSequenceLinear(
            irFn.body,
            irFn.name,
            paramIdx,
            true,
            param.name,
            new Set<string>(),
            fnParamNames,
            readOnlyParams,
            cowLets,
            slotCowLets,
            slotCallVars,
        );

        if (ok) {
            eligibleSlots.add(paramIdx);
            for (const [letNode, sourceVarName] of slotCowLets) {
                cowLets.set(letNode, { paramSlot: paramIdx, sourceVarName });
            }
            for (const [callNode, activeVar] of slotCallVars) {
                let bySlot = callSlotVars.get(callNode);
                if (!bySlot) {
                    bySlot = new Map<number, string>();
                    callSlotVars.set(callNode, bySlot);
                }
                bySlot.set(paramIdx, activeVar);
            }
        }
    }

    return { eligibleSlots, cowLets, callSlotVars, readOnlyParams };
}

/**
 * Check a statement sequence for linear threading of `currentVar` (slot `paramIdx`).
 * Supports single-use linear `ir_let` bindings wrapping a COW slot update when
 * `inTail` is true, marking the previous variable dead so it can never be read
 * after an in-place COW mutation.
 */
function checkSequenceLinear(
    body: readonly IRExpr[],
    fnName: string,
    paramIdx: number,
    inTail: boolean,
    initialVar: string,
    initialDead: ReadonlySet<string>,
    fnParamNames: ReadonlySet<string>,
    readOnlyParams: ReadOnlyParamMap,
    claimedLets: ReadonlyMap<IRLet, CowLetBindingPlan>,
    slotCowLets: Map<IRLet, string>,
    slotCallVars: Map<IRCall, string>,
): boolean {
    let currentVar = initialVar;
    let deadVars = initialDead;

    for (let i = 0; i < body.length; i++) {
        const expr = body[i]!;
        const isLast = i === body.length - 1;

        if (exprReferencesAny(expr, deadVars)) return false;

        if (expr.kind === "ir_let") {
            // Shadowing the active linear variable or a dead predecessor disqualifies
            if (expr.name === currentVar || deadVars.has(expr.name)) return false;

            // Normal read-only let binding (does not consume or alias currentVar)
            if (checkReadOnlyExpr(expr.value, currentVar, readOnlyParams)) {
                continue;
            }

            // Linear COW alias binding in tail-leading position:
            //   let next = <cow-valid expr on currentVar>; ...; f(..., next, ...)
            if (
                inTail
                && !isLast
                && !fnParamNames.has(expr.name)
                && !claimedLets.has(expr)
                && isCowReusableType(expr.boundType)
                && exprReferences(expr.value, currentVar)
                && isCowSlotExpr(expr.value, currentVar, readOnlyParams)
                && (
                    containsCowConsumingUpdate(expr.value, currentVar, readOnlyParams)
                    || (expr.value.kind === "ir_ident" && expr.value.name === currentVar)
                )
            ) {
                slotCowLets.set(expr, currentVar);
                const nextDead = new Set(deadVars);
                nextDead.add(currentVar);
                deadVars = nextDead;
                currentVar = expr.name;
                continue;
            }

            return false;
        }

        if (
            !checkExprLinear(
                expr,
                fnName,
                paramIdx,
                inTail && isLast,
                currentVar,
                deadVars,
                fnParamNames,
                readOnlyParams,
                claimedLets,
                slotCowLets,
                slotCallVars,
            )
        ) {
            return false;
        }
    }

    return true;
}

function checkExprLinear(
    expr: IRExpr,
    fnName: string,
    paramIdx: number,
    inTail: boolean,
    currentVar: string,
    deadVars: ReadonlySet<string>,
    fnParamNames: ReadonlySet<string>,
    readOnlyParams: ReadOnlyParamMap,
    claimedLets: ReadonlyMap<IRLet, CowLetBindingPlan>,
    slotCowLets: Map<IRLet, string>,
    slotCallVars: Map<IRCall, string>,
): boolean {
    if (exprReferencesAny(expr, deadVars)) return false;

    switch (expr.kind) {
        case "ir_literal":
            return true;

        case "ir_ident":
            // Returning `currentVar` in tail position exits the function (safe).
            if (expr.name === currentVar) return inTail;
            return true;

        case "ir_lambda_ref":
            return !(expr.captures?.some(c => c.name === currentVar || deadVars.has(c.name)));

        case "ir_let":
            if (expr.name === currentVar || deadVars.has(expr.name)) return false;
            return checkReadOnlyExpr(expr.value, currentVar, readOnlyParams);

        case "ir_block":
            if (!inTail) return checkReadOnlyExpr(expr, currentVar, readOnlyParams);
            return checkSequenceLinear(
                expr.body,
                fnName,
                paramIdx,
                true,
                currentVar,
                deadVars,
                fnParamNames,
                readOnlyParams,
                claimedLets,
                slotCowLets,
                slotCallVars,
            );

        case "ir_if":
            if (!inTail) return checkReadOnlyExpr(expr, currentVar, readOnlyParams);
            if (!checkReadOnlyExpr(expr.condition, currentVar, readOnlyParams)) return false;
            if (expr.else.length === 0) {
                // if-without-else wraps then-value into Option (escapes!)
                return expr.then.every(e => checkReadOnlyExpr(e, currentVar, readOnlyParams));
            }
            return checkSequenceLinear(
                expr.then,
                fnName,
                paramIdx,
                true,
                currentVar,
                deadVars,
                fnParamNames,
                readOnlyParams,
                claimedLets,
                slotCowLets,
                slotCallVars,
            ) && checkSequenceLinear(
                expr.else,
                fnName,
                paramIdx,
                true,
                currentVar,
                deadVars,
                fnParamNames,
                readOnlyParams,
                claimedLets,
                slotCowLets,
                slotCallVars,
            );

        case "ir_match":
            if (!inTail) return checkReadOnlyExpr(expr, currentVar, readOnlyParams);
            if (!checkReadOnlyExpr(expr.target, currentVar, readOnlyParams)) return false;
            return expr.arms.every(arm => {
                if (patternBindsName(arm.pattern, currentVar) || patternBindsAny(arm.pattern, deadVars)) {
                    return false;
                }
                return checkSequenceLinear(
                    arm.body,
                    fnName,
                    paramIdx,
                    true,
                    currentVar,
                    deadVars,
                    fnParamNames,
                    readOnlyParams,
                    claimedLets,
                    slotCowLets,
                    slotCallVars,
                );
            });

        case "ir_call": {
            // Self-tail-call check
            if (
                inTail
                && expr.callKind === "direct"
                && expr.fn.kind === "ir_ident"
                && expr.fn.name === fnName
                && paramIdx < expr.args.length
            ) {
                // Arguments before paramIdx: read-only uses of currentVar are safe
                // (evaluated left-to-right before paramIdx executes).
                for (let j = 0; j < paramIdx; j++) {
                    if (!checkReadOnlyExpr(expr.args[j]!, currentVar, readOnlyParams)) return false;
                }
                // Arguments AFTER paramIdx: must NOT reference currentVar at all
                // (paramIdx may mutate currentVar in place before j > paramIdx runs).
                for (let j = paramIdx + 1; j < expr.args.length; j++) {
                    if (exprReferences(expr.args[j]!, currentVar)) return false;
                }
                // Slot paramIdx: unchanged ident, direct COW op, conditional/match/block
                // COW update, or non-escaping read-only expression.
                const slotArg = expr.args[paramIdx]!;
                if (!isCowSlotExpr(slotArg, currentVar, readOnlyParams)) return false;
                slotCallVars.set(expr, currentVar);
                return true;
            }

            return checkReadOnlyExpr(expr, currentVar, readOnlyParams);
        }

        default:
            return checkReadOnlyExpr(expr, currentVar, readOnlyParams);
    }
}

/**
 * Check if `expr` is a direct consuming COW update whose target is `paramName`
 * (e.g. `array_push(p, v)`, `array_set(p, i, v)`, `array_pop(p)`, `string_concat(p, rhs)`,
 * or string `p + rhs`), and all other operands satisfy read-only access (evaluated
 * before the in-place COW operation executes).
 */
export function isCowConsumingUpdate(
    expr: IRExpr,
    paramName: string,
    readOnlyParams?: ReadOnlyParamMap,
): boolean {
    if (expr.kind === "ir_call" && expr.callKind === "builtin" && expr.fn.kind === "ir_ident") {
        const name = expr.fn.name;
        if (name === "array_push" && expr.args.length === 2) {
            return expr.args[0]!.kind === "ir_ident"
                && expr.args[0]!.name === paramName
                && checkReadOnlyExpr(expr.args[1]!, paramName, readOnlyParams);
        }
        if (name === "array_set" && expr.args.length === 3) {
            return expr.args[0]!.kind === "ir_ident"
                && expr.args[0]!.name === paramName
                && checkReadOnlyExpr(expr.args[1]!, paramName, readOnlyParams)
                && checkReadOnlyExpr(expr.args[2]!, paramName, readOnlyParams);
        }
        if (name === "array_pop" && expr.args.length === 1) {
            return expr.args[0]!.kind === "ir_ident" && expr.args[0]!.name === paramName;
        }
        if (name === "string_concat" && expr.args.length === 2) {
            return expr.args[0]!.kind === "ir_ident"
                && expr.args[0]!.name === paramName
                && checkReadOnlyExpr(expr.args[1]!, paramName, readOnlyParams);
        }
    }
    if (
        expr.kind === "ir_binop"
        && expr.op === "+"
        && expr.resolvedOperandType.kind === "basic"
        && expr.resolvedOperandType.name === "String"
    ) {
        return expr.left.kind === "ir_ident"
            && expr.left.name === paramName
            && checkReadOnlyExpr(expr.right, paramName, readOnlyParams);
    }
    return false;
}

/**
 * Check if `expr` is a valid COW slot expression for `paramName`:
 * - bare `ir_ident(paramName)` (passthrough)
 * - direct COW-consuming op (`array_push`, `array_set`, `array_pop`, `string_concat`, String `+`)
 * - `ir_if` (with non-empty else) whose branches recursively end in valid COW slot expressions
 * - `ir_match` whose arms recursively end in valid COW slot expressions
 * - `ir_block` whose final expression is a valid COW slot expression
 * - any non-escaping read-only expression (conservatively resets `owned = 0` at runtime)
 */
export function isCowSlotExpr(
    expr: IRExpr,
    paramName: string,
    readOnlyParams?: ReadOnlyParamMap,
): boolean {
    if (expr.kind === "ir_ident" && expr.name === paramName) return true;
    if (isCowConsumingUpdate(expr, paramName, readOnlyParams)) return true;

    if (expr.kind === "ir_if") {
        if (expr.then.length === 0 || expr.else.length === 0) return false;
        if (!checkReadOnlyExpr(expr.condition, paramName, readOnlyParams)) return false;
        for (let i = 0; i < expr.then.length - 1; i++) {
            if (!checkReadOnlyExpr(expr.then[i]!, paramName, readOnlyParams)) return false;
        }
        for (let i = 0; i < expr.else.length - 1; i++) {
            if (!checkReadOnlyExpr(expr.else[i]!, paramName, readOnlyParams)) return false;
        }
        return isCowSlotExpr(expr.then[expr.then.length - 1]!, paramName, readOnlyParams)
            && isCowSlotExpr(expr.else[expr.else.length - 1]!, paramName, readOnlyParams);
    }

    if (expr.kind === "ir_match") {
        if (expr.arms.length === 0) return false;
        if (!checkReadOnlyExpr(expr.target, paramName, readOnlyParams)) return false;
        return expr.arms.every(arm => {
            if (arm.body.length === 0) return false;
            if (patternBindsName(arm.pattern, paramName)) return false;
            for (let i = 0; i < arm.body.length - 1; i++) {
                if (!checkReadOnlyExpr(arm.body[i]!, paramName, readOnlyParams)) return false;
            }
            return isCowSlotExpr(arm.body[arm.body.length - 1]!, paramName, readOnlyParams);
        });
    }

    if (expr.kind === "ir_block") {
        if (expr.body.length === 0) return false;
        for (let i = 0; i < expr.body.length - 1; i++) {
            if (!checkReadOnlyExpr(expr.body[i]!, paramName, readOnlyParams)) return false;
        }
        return isCowSlotExpr(expr.body[expr.body.length - 1]!, paramName, readOnlyParams);
    }

    return checkReadOnlyExpr(expr, paramName, readOnlyParams);
}

/** Return true if a COW slot expression contains at least one COW-consuming op in a tail branch. */
function containsCowConsumingUpdate(
    expr: IRExpr,
    paramName: string,
    readOnlyParams?: ReadOnlyParamMap,
): boolean {
    if (isCowConsumingUpdate(expr, paramName, readOnlyParams)) return true;
    if (expr.kind === "ir_if" && expr.then.length > 0 && expr.else.length > 0) {
        return containsCowConsumingUpdate(expr.then[expr.then.length - 1]!, paramName, readOnlyParams)
            || containsCowConsumingUpdate(expr.else[expr.else.length - 1]!, paramName, readOnlyParams);
    }
    if (expr.kind === "ir_match") {
        return expr.arms.some(
            arm => arm.body.length > 0
                && containsCowConsumingUpdate(arm.body[arm.body.length - 1]!, paramName, readOnlyParams),
        );
    }
    if (expr.kind === "ir_block" && expr.body.length > 0) {
        return containsCowConsumingUpdate(expr.body[expr.body.length - 1]!, paramName, readOnlyParams);
    }
    return false;
}

/**
 * Check that `expr` ONLY accesses `paramName` through pure read-only builtins
 * or proven pure scalar-returning read-only user helpers (never escapes, aliases,
 * stores, or passes to host functions that might cache it).
 */
function checkReadOnlyExpr(
    expr: IRExpr,
    paramName: string,
    readOnlyParams?: ReadOnlyParamMap,
): boolean {
    switch (expr.kind) {
        case "ir_literal":
            return true;
        case "ir_ident":
            return expr.name !== paramName;
        case "ir_lambda_ref":
            return !(expr.captures?.some(c => c.name === paramName));
        case "ir_binop":
            // String comparisons use WASM __string_eq / __string_cmp (pure read-only, never cache)
            if (
                (expr.op === "==" || expr.op === "!=" || expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=")
                && expr.resolvedOperandType.kind === "basic"
                && expr.resolvedOperandType.name === "String"
            ) {
                const lOk = expr.left.kind === "ir_ident" && expr.left.name === paramName
                    ? true
                    : checkReadOnlyExpr(expr.left, paramName, readOnlyParams);
                const rOk = expr.right.kind === "ir_ident" && expr.right.name === paramName
                    ? true
                    : checkReadOnlyExpr(expr.right, paramName, readOnlyParams);
                return lOk && rOk;
            }
            return checkReadOnlyExpr(expr.left, paramName, readOnlyParams)
                && checkReadOnlyExpr(expr.right, paramName, readOnlyParams);
        case "ir_unop":
            return checkReadOnlyExpr(expr.operand, paramName, readOnlyParams);
        case "ir_call":
            if (
                expr.callKind === "builtin"
                && expr.fn.kind === "ir_ident"
                && PURE_READ_ONLY_BUILTINS.has(expr.fn.name)
            ) {
                return expr.args.every(a =>
                    (a.kind === "ir_ident" && a.name === paramName)
                    || checkReadOnlyExpr(a, paramName, readOnlyParams),
                );
            }
            if (
                expr.callKind === "direct"
                && expr.fn.kind === "ir_ident"
                && readOnlyParams?.has(expr.fn.name)
            ) {
                const roSlots = readOnlyParams.get(expr.fn.name)!;
                return expr.args.every((a, j) =>
                    (roSlots.has(j) && a.kind === "ir_ident" && a.name === paramName)
                    || checkReadOnlyExpr(a, paramName, readOnlyParams),
                );
            }
            return checkReadOnlyExpr(expr.fn, paramName, readOnlyParams)
                && expr.args.every(a => checkReadOnlyExpr(a, paramName, readOnlyParams));
        case "ir_if":
            return checkReadOnlyExpr(expr.condition, paramName, readOnlyParams)
                && expr.then.every(e => checkReadOnlyExpr(e, paramName, readOnlyParams))
                && expr.else.every(e => checkReadOnlyExpr(e, paramName, readOnlyParams));
        case "ir_let":
            if (expr.name === paramName) return false;
            return checkReadOnlyExpr(expr.value, paramName, readOnlyParams);
        case "ir_block":
            return expr.body.every(e => checkReadOnlyExpr(e, paramName, readOnlyParams));
        case "ir_match":
            return checkReadOnlyExpr(expr.target, paramName, readOnlyParams)
                && expr.arms.every(arm =>
                    !patternBindsName(arm.pattern, paramName)
                    && arm.body.every(e => checkReadOnlyExpr(e, paramName, readOnlyParams)),
                );
        case "ir_array":
        case "ir_tuple":
            return expr.elements.every(e => checkReadOnlyExpr(e, paramName, readOnlyParams));
        case "ir_record":
        case "ir_enum_constructor":
            return expr.fields.every(f => checkReadOnlyExpr(f.value, paramName, readOnlyParams));
        case "ir_access":
            return checkReadOnlyExpr(expr.target, paramName, readOnlyParams);
        case "ir_string_interp":
            return expr.parts.every(p => checkReadOnlyExpr(p.expr, paramName, readOnlyParams));
    }
}

/** Return true if `paramName` appears anywhere inside `expr`. */
function exprReferences(expr: IRExpr, paramName: string): boolean {
    switch (expr.kind) {
        case "ir_literal":
            return false;
        case "ir_ident":
            return expr.name === paramName;
        case "ir_lambda_ref":
            return Boolean(expr.captures?.some(c => c.name === paramName));
        case "ir_binop":
            return exprReferences(expr.left, paramName) || exprReferences(expr.right, paramName);
        case "ir_unop":
            return exprReferences(expr.operand, paramName);
        case "ir_call":
            return exprReferences(expr.fn, paramName) || expr.args.some(a => exprReferences(a, paramName));
        case "ir_if":
            return exprReferences(expr.condition, paramName)
                || expr.then.some(e => exprReferences(e, paramName))
                || expr.else.some(e => exprReferences(e, paramName));
        case "ir_let":
            return exprReferences(expr.value, paramName);
        case "ir_block":
            return expr.body.some(e => exprReferences(e, paramName));
        case "ir_match":
            return exprReferences(expr.target, paramName)
                || expr.arms.some(arm => arm.body.some(e => exprReferences(e, paramName)));
        case "ir_array":
        case "ir_tuple":
            return expr.elements.some(e => exprReferences(e, paramName));
        case "ir_record":
        case "ir_enum_constructor":
            return expr.fields.some(f => exprReferences(f.value, paramName));
        case "ir_access":
            return exprReferences(expr.target, paramName);
        case "ir_string_interp":
            return expr.parts.some(p => exprReferences(p.expr, paramName));
    }
}

/** Return true if any variable name in `names` appears anywhere inside `expr`. */
function exprReferencesAny(expr: IRExpr, names: ReadonlySet<string>): boolean {
    if (names.size === 0) return false;
    for (const name of names) {
        if (exprReferences(expr, name)) return true;
    }
    return false;
}

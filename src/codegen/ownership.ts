// =============================================================================
// Static Uniqueness / Ownership Analysis for COW Array & String Reuse
// =============================================================================
// Identifies self-tail-recursive parameters (Array<T> or String) that are
// linearly threaded through a TCO loop without aliasing or escaping, enabling
// safe in-place copy-on-write mutation while preserving 100% immutable semantics
// for any caller-supplied value (owned starts at 0 on entry, flips to 1 after
// the first fresh COW allocation).

import type { IRFunction, IRExpr } from "../ir/types.js";
import type { TypeExpr } from "../ast/types.js";

/** Pure WASM read-only builtins that inspect a value without aliasing or caching it. */
const PURE_READ_ONLY_BUILTINS = new Set([
    "array_length",
    "array_get",
    "array_isEmpty",
    "array_contains",
    "string_length",
]);

/** Return true if a type supports COW linear reuse (Array or String). */
export function isCowReusableType(t: TypeExpr): boolean {
    return t.kind === "array" || (t.kind === "basic" && t.name === "String");
}

/**
 * Determine which parameter indices of a self-tail-recursive function `irFn`
 * can safely carry a runtime `__owned` flag across loop iterations.
 */
export function findUniqueTcoParams(irFn: IRFunction): Set<number> {
    const eligible = new Set<number>();

    for (let paramIdx = 0; paramIdx < irFn.params.length; paramIdx++) {
        const param = irFn.params[paramIdx]!;
        if (!isCowReusableType(param.resolvedType)) continue;
        if (isParamLinearlyThreaded(irFn.body, irFn.name, param.name, paramIdx)) {
            eligible.add(paramIdx);
        }
    }

    return eligible;
}

/**
 * Check whether `paramName` (at slot `paramIdx`) never aliases or escapes in
 * `body` except by returning in tail position or being linearly updated in
 * its own slot of a self-tail-call.
 */
function isParamLinearlyThreaded(
    body: IRExpr[],
    fnName: string,
    paramName: string,
    paramIdx: number,
): boolean {
    for (let i = 0; i < body.length; i++) {
        const expr = body[i]!;
        const isLast = i === body.length - 1;
        if (!checkExprLinear(expr, fnName, paramName, paramIdx, isLast)) {
            return false;
        }
    }
    return true;
}

function checkExprLinear(
    expr: IRExpr,
    fnName: string,
    paramName: string,
    paramIdx: number,
    inTail: boolean,
): boolean {
    switch (expr.kind) {
        case "ir_literal":
            return true;

        case "ir_ident":
            // Returning `paramName` in tail position exits the function — safe.
            // Any other bare use of `paramName` (e.g. stored or passed) is checked by parent.
            if (expr.name === paramName) return inTail;
            return true;

        case "ir_lambda_ref":
            return !(expr.captures?.some(c => c.name === paramName));

        case "ir_let":
            // Shadowing `paramName` or aliasing it into another local disqualifies
            if (expr.name === paramName) return false;
            return checkReadOnlyExpr(expr.value, paramName);

        case "ir_block":
            for (let i = 0; i < expr.body.length; i++) {
                const isLast = i === expr.body.length - 1;
                if (!checkExprLinear(expr.body[i]!, fnName, paramName, paramIdx, inTail && isLast)) {
                    return false;
                }
            }
            return true;

        case "ir_if":
            if (!checkReadOnlyExpr(expr.condition, paramName)) return false;
            if (expr.else.length === 0) {
                // if-without-else wraps then-value into Option (escapes!)
                return expr.then.every(e => checkReadOnlyExpr(e, paramName));
            }
            return isParamLinearlyThreaded(expr.then, fnName, paramName, paramIdx)
                && isParamLinearlyThreaded(expr.else, fnName, paramName, paramIdx);

        case "ir_match":
            if (!checkReadOnlyExpr(expr.target, paramName)) return false;
            return expr.arms.every(arm =>
                isParamLinearlyThreaded(arm.body, fnName, paramName, paramIdx),
            );

        case "ir_call": {
            // Self-tail-call check!
            if (
                inTail
                && expr.callKind === "direct"
                && expr.fn.kind === "ir_ident"
                && expr.fn.name === fnName
                && paramIdx < expr.args.length
            ) {
                // Check all arguments before paramIdx: read-only uses of paramName are OK
                for (let j = 0; j < paramIdx; j++) {
                    if (!checkReadOnlyExpr(expr.args[j]!, paramName)) return false;
                }
                // Check arguments AFTER paramIdx: must NOT reference paramName at all
                // (because paramIdx may mutate paramName in place before j > paramIdx runs!)
                for (let j = paramIdx + 1; j < expr.args.length; j++) {
                    if (exprReferences(expr.args[j]!, paramName)) return false;
                }
                // Check the paramIdx-th argument itself:
                // Must be either: (a) paramName unchanged, (b) a consuming COW op on paramName,
                // or (c) an expression that does not reference paramName (or only read-only).
                const slotArg = expr.args[paramIdx]!;
                if (slotArg.kind === "ir_ident" && slotArg.name === paramName) return true;
                if (isCowConsumingUpdate(slotArg, paramName)) return true;
                return checkReadOnlyExpr(slotArg, paramName);
            }

            return checkReadOnlyExpr(expr, paramName);
        }

        default:
            return checkReadOnlyExpr(expr, paramName);
    }
}

/**
 * Check if `expr` is a direct consuming COW update whose target is `paramName`
 * (e.g. `array_push(p, v)`, `array_set(p, i, v)`, `array_pop(p)`, `string_concat(p, rhs)`,
 * or string `p + rhs`), and none of the other operands reference `paramName`.
 */
export function isCowConsumingUpdate(expr: IRExpr, paramName: string): boolean {
    if (expr.kind === "ir_call" && expr.callKind === "builtin" && expr.fn.kind === "ir_ident") {
        const name = expr.fn.name;
        if (name === "array_push" && expr.args.length === 2) {
            return expr.args[0]!.kind === "ir_ident"
                && expr.args[0]!.name === paramName
                && !exprReferences(expr.args[1]!, paramName);
        }
        if (name === "array_set" && expr.args.length === 3) {
            return expr.args[0]!.kind === "ir_ident"
                && expr.args[0]!.name === paramName
                && !exprReferences(expr.args[1]!, paramName)
                && !exprReferences(expr.args[2]!, paramName);
        }
        if (name === "array_pop" && expr.args.length === 1) {
            return expr.args[0]!.kind === "ir_ident" && expr.args[0]!.name === paramName;
        }
        if (name === "string_concat" && expr.args.length === 2) {
            return expr.args[0]!.kind === "ir_ident"
                && expr.args[0]!.name === paramName
                && !exprReferences(expr.args[1]!, paramName);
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
            && !exprReferences(expr.right, paramName);
    }
    return false;
}

/**
 * Return true if `expr` produces a freshly allocated, unaliased growable Array or String.
 */
export function isFreshCowValue(expr: IRExpr): boolean {
    if (expr.kind === "ir_array") return true;
    if (expr.kind === "ir_call" && expr.callKind === "builtin" && expr.fn.kind === "ir_ident") {
        switch (expr.fn.name) {
            case "array_push":
            case "array_set":
            case "array_pop":
            case "array_concat":
            case "array_slice":
            case "array_reverse":
            case "array_map":
            case "array_filter":
            case "array_sort":
                return true;
            default:
                return false;
        }
    }
    if (
        expr.kind === "ir_binop"
        && expr.op === "+"
        && expr.resolvedOperandType.kind === "basic"
        && expr.resolvedOperandType.name === "String"
    ) {
        return true;
    }
    return false;
}

/**
 * Check that `expr` ONLY accesses `paramName` through pure read-only builtins
 * (never escapes, aliases, stores, or passes to host functions that might cache it).
 */
function checkReadOnlyExpr(expr: IRExpr, paramName: string): boolean {
    switch (expr.kind) {
        case "ir_literal":
            return true;
        case "ir_ident":
            return expr.name !== paramName;
        case "ir_lambda_ref":
            return !(expr.captures?.some(c => c.name === paramName));
        case "ir_binop":
            // String == / != uses WASM __string_eq (pure read-only, never caches)
            if (
                (expr.op === "==" || expr.op === "!=")
                && expr.resolvedOperandType.kind === "basic"
                && expr.resolvedOperandType.name === "String"
            ) {
                const lOk = expr.left.kind === "ir_ident" && expr.left.name === paramName
                    ? true
                    : checkReadOnlyExpr(expr.left, paramName);
                const rOk = expr.right.kind === "ir_ident" && expr.right.name === paramName
                    ? true
                    : checkReadOnlyExpr(expr.right, paramName);
                return lOk && rOk;
            }
            return checkReadOnlyExpr(expr.left, paramName) && checkReadOnlyExpr(expr.right, paramName);
        case "ir_unop":
            return checkReadOnlyExpr(expr.operand, paramName);
        case "ir_call":
            if (
                expr.callKind === "builtin"
                && expr.fn.kind === "ir_ident"
                && PURE_READ_ONLY_BUILTINS.has(expr.fn.name)
            ) {
                return expr.args.every(a =>
                    (a.kind === "ir_ident" && a.name === paramName) || checkReadOnlyExpr(a, paramName),
                );
            }
            return checkReadOnlyExpr(expr.fn, paramName)
                && expr.args.every(a => checkReadOnlyExpr(a, paramName));
        case "ir_if":
            return checkReadOnlyExpr(expr.condition, paramName)
                && expr.then.every(e => checkReadOnlyExpr(e, paramName))
                && expr.else.every(e => checkReadOnlyExpr(e, paramName));
        case "ir_let":
            if (expr.name === paramName) return false;
            return checkReadOnlyExpr(expr.value, paramName);
        case "ir_block":
            return expr.body.every(e => checkReadOnlyExpr(e, paramName));
        case "ir_match":
            return checkReadOnlyExpr(expr.target, paramName)
                && expr.arms.every(arm => arm.body.every(e => checkReadOnlyExpr(e, paramName)));
        case "ir_array":
        case "ir_tuple":
            return expr.elements.every(e => checkReadOnlyExpr(e, paramName));
        case "ir_record":
        case "ir_enum_constructor":
            return expr.fields.every(f => checkReadOnlyExpr(f.value, paramName));
        case "ir_access":
            return checkReadOnlyExpr(expr.target, paramName);
        case "ir_string_interp":
            return expr.parts.every(p => checkReadOnlyExpr(p.expr, paramName));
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

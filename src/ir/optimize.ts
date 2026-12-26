// =============================================================================
// IR Optimization Passes — Constant Folding, String Concat Fusion,
// Leaf Pure-Helper Inlining, and Dead Code Elimination
// =============================================================================
// Walks the IR and applies four optimization passes:
//
// Pass 1: Constant Folding + Algebraic/String Fusion (bottom-up)
//   - IRBinop: arithmetic, comparison, boolean, and string ops with literal operands
//   - IRUnop: negation and logical not with literal operands
//   - IRIf: literal condition → replace with taken branch
//   - Identity ops: x + 0 → x, x * 1 → x, x - 0 → x, x * 0 → 0
//   - Float exp fusion: float_pow(c, e) → float_exp(ln(c)*e), float_exp(a)*float_exp(b) → float_exp(a+b)
//   - N-ary string_concat / String `+` chain fusion (3+ parts → __string_concat_multi,
//     folding adjacent constant string literals and dropping empty literals)
//
// Pass 2: Dead Code Elimination (top-down per block/function)
//   - Unused let bindings: removed if the value expression is pure (no calls)
//   - Unreachable code: expressions after exit() calls in a block
//
// Pass 3: Bounded Leaf Pure-Helper Inlining (skipped when disableInlining is set)
//   - Inlines direct calls to non-recursive pure leaf functions (<= 15 IR nodes)
//     preserving exact left-to-right call-by-value evaluation and alpha-renaming
//     all introduced locals so multiple call sites never collide.
//   - Re-runs Pass 1 + Pass 2 on callers where inlining occurred.
//
// Invariants:
//   - Pure function — returns a new IRModule, no mutation
//   - Bottom-up — children folded before parent (enables cascading)
//   - Preserves sourceId — folded literals keep original node's sourceId
//   - Int arithmetic wraps to 32 bits (matches WASM i32)
//   - Division/modulo by zero is NOT folded (let WASM trap at runtime)

import type {
    IRModule,
    IRFunction,
    IRExpr,
    IRConstant,
    IRMatchArm,
    IRLet,
} from "./types.js";
import type { TypeExpr } from "../ast/types.js";
import type { BinaryOperator, UnaryOperator } from "../ast/nodes.js";

/** Options controlling IR optimization passes. */
export interface OptimizeOptions {
    /** Disable leaf pure-helper inlining (e.g., when debugMode needs full call stacks). */
    readonly disableInlining?: boolean;
}

/** Internal context threaded through per-function optimization passes. */
interface FoldContext {
    /** User function names and imported names that shadow builtins like string_concat. */
    readonly shadowedBuiltins: ReadonlySet<string>;
    /** Current function name (for preserving self-tail-call COW accumulator ops). */
    readonly currentFnName?: string;
    /** String-typed parameter names by positional slot for self-tail-call COW preservation. */
    readonly currentFnStringParams?: ReadonlyMap<number, string>;
}

/** Maximum IR expression node count for general leaf pure-helper inlining. */
const MAX_LEAF_INLINE_NODES = 15;

/**
 * Maximum IR expression node count for pure scalar-only leaf helpers
 * (Int/Int64/Float/Bool params & return, zero allocations, no heap/composite
 * types, and no calls to allocating builtins).
 */
const MAX_PURE_SCALAR_LEAF_INLINE_NODES = 32;

/** Pure zero-allocation scalar builtins permitted inside extended-cap scalar leaf helpers. */
const PURE_SCALAR_ZERO_ALLOC_BUILTINS = new Set<string>([
    "bit_and",
    "bit_or",
    "bit_xor",
    "bit_not",
    "bit_shl",
    "bit_shr",
    "bit_ushr",
    "intToFloat",
    "floatToInt",
    "sqrt",
    "abs",
    "min",
    "max",
    "float_abs",
    "float_floor",
    "float_ceil",
    "float_trunc",
    "int64_to_int",
    "int_to_int64",
]);

// =============================================================================
// Entry Point
// =============================================================================

/**
 * Run IR optimization passes (constant folding, N-ary string concat fusion,
 * DCE, and bounded tiny leaf pure-helper inlining) on an IR module.
 * Returns a new IRModule without mutating the input.
 */
export function optimize(ir: IRModule, options?: OptimizeOptions): IRModule {
    const shadowedBuiltins = new Set<string>();
    for (const fn of ir.functions) shadowedBuiltins.add(fn.name);
    for (const imp of ir.imports) shadowedBuiltins.add(imp.name);

    // Pass 1 + 2: per-function folding, concat fusion, and DCE
    let functions = ir.functions.map(fn => optimizeFunction(fn, shadowedBuiltins));
    const constants = ir.constants.map(c => optimizeConstant(c, shadowedBuiltins));

    // Pass 3: tiny non-recursive leaf pure-helper inlining (disabled in debugMode)
    if (!options?.disableInlining && functions.length > 0) {
        const inlined = inlineLeafPureHelpers(functions, shadowedBuiltins);
        if (inlined !== functions) {
            functions = inlined;
        }
    }

    return {
        ...ir,
        functions,
        constants,
    };
}

// =============================================================================
// Dead Code Elimination (DCE)
// =============================================================================

/**
 * Collect all variable names referenced in an expression tree.
 * Used to determine which let-bound names are actually used.
 */
function collectUsedNames(exprs: IRExpr[]): Set<string> {
    const names = new Set<string>();
    for (const expr of exprs) {
        collectUsedNamesExpr(expr, names);
    }
    return names;
}

function collectUsedNamesExpr(expr: IRExpr, names: Set<string>): void {
    switch (expr.kind) {
        case "ir_ident":
            names.add(expr.name);
            break;
        case "ir_literal":
            break;
        case "ir_lambda_ref":
            // Lambda refs capture variables from enclosing scope — these names are "used"
            if (expr.captures) {
                for (const cap of expr.captures) names.add(cap.name);
            }
            break;
        case "ir_binop":
            collectUsedNamesExpr(expr.left, names);
            collectUsedNamesExpr(expr.right, names);
            break;
        case "ir_unop":
            collectUsedNamesExpr(expr.operand, names);
            break;
        case "ir_call":
            collectUsedNamesExpr(expr.fn, names);
            for (const arg of expr.args) collectUsedNamesExpr(arg, names);
            break;
        case "ir_if":
            collectUsedNamesExpr(expr.condition, names);
            for (const e of expr.then) collectUsedNamesExpr(e, names);
            for (const e of expr.else) collectUsedNamesExpr(e, names);
            break;
        case "ir_let":
            // The let itself doesn't "use" a name — it defines one.
            // But its value expression may reference other names.
            collectUsedNamesExpr(expr.value, names);
            break;
        case "ir_block":
            for (const e of expr.body) collectUsedNamesExpr(e, names);
            break;
        case "ir_match":
            collectUsedNamesExpr(expr.target, names);
            for (const arm of expr.arms) {
                for (const e of arm.body) collectUsedNamesExpr(e, names);
            }
            break;
        case "ir_array":
        case "ir_tuple":
            for (const e of expr.elements) collectUsedNamesExpr(e, names);
            break;
        case "ir_record":
            for (const f of expr.fields) collectUsedNamesExpr(f.value, names);
            break;
        case "ir_enum_constructor":
            for (const f of expr.fields) collectUsedNamesExpr(f.value, names);
            break;
        case "ir_access":
            collectUsedNamesExpr(expr.target, names);
            break;
        case "ir_string_interp":
            for (const p of expr.parts) collectUsedNamesExpr(p.expr, names);
            break;
    }
}

/**
 * Check if an expression may have side effects.
 * Pure expressions can be safely removed if their result is unused.
 *
 * Conservative: returns true for anything that could possibly have effects.
 * Only removes let bindings with values that are guaranteed pure.
 */
function mayHaveSideEffects(expr: IRExpr): boolean {
    switch (expr.kind) {
        case "ir_literal":
        case "ir_ident":
            return false;
        case "ir_lambda_ref":
            // Lambda refs with captures allocate closure pairs on the heap
            return (expr.captures?.length ?? 0) > 0;
        case "ir_binop":
            if (
                (expr.op === "/" || expr.op === "%") &&
                !(expr.resolvedOperandType.kind === "basic" && expr.resolvedOperandType.name === "Float")
            ) {
                // Integer division/modulo can trap (division by zero or INT_MIN / -1)
                return true;
            }
            return mayHaveSideEffects(expr.left) || mayHaveSideEffects(expr.right);
        case "ir_unop":
            return mayHaveSideEffects(expr.operand);
        case "ir_call":
            // All calls may have side effects (even builtins can print, etc.)
            return true;
        case "ir_if":
            // Condition or branches may be effectful
            return mayHaveSideEffects(expr.condition) ||
                expr.then.some(mayHaveSideEffects) ||
                expr.else.some(mayHaveSideEffects);
        case "ir_let":
            return mayHaveSideEffects(expr.value);
        case "ir_block":
            return expr.body.some(mayHaveSideEffects);
        case "ir_match":
            return mayHaveSideEffects(expr.target) ||
                expr.arms.some(arm => arm.body.some(mayHaveSideEffects));
        case "ir_array":
        case "ir_tuple":
            return expr.elements.some(mayHaveSideEffects);
        case "ir_record":
            return expr.fields.some(f => mayHaveSideEffects(f.value));
        case "ir_enum_constructor":
            return expr.fields.some(f => mayHaveSideEffects(f.value));
        case "ir_access":
            return mayHaveSideEffects(expr.target);
        case "ir_string_interp":
            // String interp may call coercion builtins (intToString, etc.)
            // These are pure in practice, but treat as effectful to be safe
            return true;
    }
}

/**
 * Check if an expression is an exit() call — anything after it
 * in a block is unreachable.
 *
 * Only `exit` is recognized — it's the sole diverging builtin
 * in the Edict builtins registry (src/builtins/domains/io.ts).
 */
function isTerminatingCall(expr: IRExpr): boolean {
    if (expr.kind !== "ir_call") return false;
    if (expr.fn.kind !== "ir_ident") return false;
    return expr.fn.name === "exit";
}

/**
 * Remove unused let bindings from a body (list of expressions).
 *
 * A let binding `let x = e` is dead if:
 * 1. The name `x` is never referenced in any subsequent expression in the body
 * 2. The value `e` is pure (no side effects)
 *
 * We scan backwards: collect used names from all expressions after the current one,
 * then check if the let binding's name is in the set.
 */
function eliminateDeadLets(body: IRExpr[]): IRExpr[] {
    if (body.length === 0) return body;

    // Collect names used in ALL subsequent expressions for each position.
    // usedAfter[i] = names used in body[i+1..end]
    const usedAfter: Set<string>[] = new Array(body.length);
    usedAfter[body.length - 1] = new Set();
    for (let i = body.length - 2; i >= 0; i--) {
        const next = new Set(usedAfter[i + 1]!);
        const exprNames = collectUsedNames([body[i + 1]!]);
        for (const n of exprNames) next.add(n);
        usedAfter[i] = next;
    }

    const result: IRExpr[] = [];
    let changed = false;

    for (let i = 0; i < body.length; i++) {
        const expr = body[i]!;
        if (expr.kind === "ir_let") {
            // Never eliminate the last expression — it serves as the function's
            // implicit return value (codegen appends local.get to read it back)
            const isLast = i === body.length - 1;
            const nameUsed = usedAfter[i]!.has(expr.name);
            if (!isLast && !nameUsed && !mayHaveSideEffects(expr.value)) {
                // Dead let binding — skip it
                changed = true;
                continue;
            }
        }
        result.push(expr);
    }

    return changed ? result : body;
}

/**
 * Remove unreachable code after exit() calls.
 * In a block, any expressions after a terminating call are dead.
 */
function removeUnreachable(body: IRExpr[]): IRExpr[] {
    for (let i = 0; i < body.length; i++) {
        if (isTerminatingCall(body[i]!)) {
            // Everything after this is unreachable
            if (i + 1 < body.length) {
                return body.slice(0, i + 1);
            }
            break;
        }
    }
    return body;
}

// =============================================================================
// Function & Constant Optimization
// =============================================================================

function optimizeFunction(
    fn: IRFunction,
    shadowedBuiltins: ReadonlySet<string>,
): IRFunction {
    const stringParams = new Map<number, string>();
    for (let i = 0; i < fn.params.length; i++) {
        const p = fn.params[i]!;
        if (p.resolvedType.kind === "basic" && p.resolvedType.name === "String") {
            stringParams.set(i, p.name);
        }
    }
    const fctx: FoldContext = {
        shadowedBuiltins,
        currentFnName: fn.name,
        currentFnStringParams: stringParams,
    };
    // Pass 1: constant folding + algebraic/string concat fusion (bottom-up)
    let body = fn.body.map(e => foldExpr(e, fctx));
    // Pass 2: dead code elimination
    body = eliminateDeadLets(body);
    body = removeUnreachable(body);
    return { ...fn, body };
}

function optimizeConstant(
    c: IRConstant,
    shadowedBuiltins: ReadonlySet<string>,
): IRConstant {
    const fctx: FoldContext = { shadowedBuiltins };
    return {
        ...c,
        value: foldExpr(c.value, fctx),
    };
}

// =============================================================================
// Expression Folding — Bottom-Up Walk
// =============================================================================

function foldExpr(expr: IRExpr, fctx: FoldContext): IRExpr {
    switch (expr.kind) {
        case "ir_literal":
        case "ir_ident":
        case "ir_lambda_ref":
            return expr; // Leaf nodes — nothing to fold

        case "ir_binop": {
            const left = foldExpr(expr.left, fctx);
            const right = foldExpr(expr.right, fctx);

            // Try identity optimizations first (even with non-literal operands)
            const identity = tryIdentityFold(expr, left, right);
            if (identity) return identity;

            // Try algebraic float_exp product fusion: float_exp(a) * float_exp(b) -> float_exp(a + b)
            const fusedExp = tryFuseFloatExpProduct(expr, left, right);
            if (fusedExp) return fusedExp;

            // Try constant folding with two literals
            if (left.kind === "ir_literal" && right.kind === "ir_literal") {
                const folded = foldBinop(expr.sourceId, expr.op, left, right, expr.resolvedType, expr.resolvedOperandType);
                if (folded) return folded;
            }

            // Try N-ary string concatenation fusion for String `+` chains
            if (isStringPlusBinop(expr) && !fctx.shadowedBuiltins.has("string_concat")) {
                const fusedConcat = tryFuseStringConcat(expr.sourceId, left, right, fctx);
                if (fusedConcat) return fusedConcat;
            }

            return { ...expr, left, right };
        }

        case "ir_unop": {
            const operand = foldExpr(expr.operand, fctx);
            if (operand.kind === "ir_literal") {
                const folded = foldUnop(expr.sourceId, expr.op, operand, expr.resolvedType);
                if (folded) return folded;
            }
            return { ...expr, operand };
        }

        case "ir_call": {
            const fn = foldExpr(expr.fn, fctx);
            const isSelfCall =
                expr.callKind === "direct"
                && fn.kind === "ir_ident"
                && fn.name === fctx.currentFnName
                && fctx.currentFnStringParams !== undefined
                && fctx.currentFnStringParams.size > 0;

            const args = expr.args.map((arg, idx) => {
                // Preserve direct COW self-tail-call string accumulator pattern `acc + rhs`
                // or `string_concat(acc, rhs)` so ownership.ts keeps O(1) amortized COW appends,
                // while still fusing any 3+ concat chains inside `rhs`.
                if (isSelfCall) {
                    const paramName = fctx.currentFnStringParams!.get(idx);
                    if (paramName !== undefined) {
                        const preserved = foldPreservingSelfCowConcat(arg, paramName, fctx);
                        if (preserved) return preserved;
                    }
                }
                return foldExpr(arg, fctx);
            });

            const foldedCall = foldBuiltinCall(expr, fn, args, fctx);
            if (foldedCall) return foldedCall;
            return {
                ...expr,
                fn,
                args,
            };
        }

        case "ir_if": {
            const condition = foldExpr(expr.condition, fctx);
            let thenBody = expr.then.map(e => foldExpr(e, fctx));
            let elseBody = expr.else.map(e => foldExpr(e, fctx));

            // Apply DCE inside branches
            thenBody = removeUnreachable(eliminateDeadLets(thenBody));
            elseBody = removeUnreachable(eliminateDeadLets(elseBody));

            // If condition is a literal, replace with taken branch
            // But NOT for if-without-else: the codegen generates Option wrapping
            // (Some/None) which requires the ir_if structure to be preserved.
            if (condition.kind === "ir_literal" && typeof condition.value === "boolean"
                && elseBody.length > 0) {
                if (condition.value) {
                    // true → take then branch
                    return wrapAsBlock(expr.sourceId, expr.resolvedType, thenBody);
                } else {
                    // false → take else branch
                    return wrapAsBlock(expr.sourceId, expr.resolvedType, elseBody);
                }
            }

            return { ...expr, condition, then: thenBody, else: elseBody };
        }

        case "ir_let":
            return { ...expr, value: foldExpr(expr.value, fctx) };

        case "ir_block": {
            let body = expr.body.map(e => foldExpr(e, fctx));
            body = eliminateDeadLets(body);
            body = removeUnreachable(body);
            return { ...expr, body };
        }

        case "ir_match": {
            const target = foldExpr(expr.target, fctx);
            const arms: IRMatchArm[] = expr.arms.map(arm => {
                let body = arm.body.map(e => foldExpr(e, fctx));
                body = eliminateDeadLets(body);
                body = removeUnreachable(body);
                return { ...arm, body };
            });
            return { ...expr, target, arms };
        }

        case "ir_array":
            return { ...expr, elements: expr.elements.map(e => foldExpr(e, fctx)) };

        case "ir_tuple":
            return { ...expr, elements: expr.elements.map(e => foldExpr(e, fctx)) };

        case "ir_record":
            return {
                ...expr,
                fields: expr.fields.map(f => ({ ...f, value: foldExpr(f.value, fctx) })),
            };

        case "ir_enum_constructor":
            return {
                ...expr,
                fields: expr.fields.map(f => ({ ...f, value: foldExpr(f.value, fctx) })),
            };

        case "ir_access":
            return { ...expr, target: foldExpr(expr.target, fctx) };

        case "ir_string_interp":
            return {
                ...expr,
                parts: expr.parts.map(p => ({ ...p, expr: foldExpr(p.expr, fctx) })),
            };
    }
}

// =============================================================================
// N-ary String Concatenation Fusion
// =============================================================================

const STRING_TYPE: TypeExpr = { kind: "basic", name: "String" };
const STRING_CONCAT_MULTI_FN_TYPE: TypeExpr = {
    kind: "fn_type",
    params: [],
    effects: ["pure"],
    returnType: STRING_TYPE,
};

function isStringPlusBinop(expr: IRExpr): expr is IRExpr & { kind: "ir_binop" } {
    return (
        expr.kind === "ir_binop"
        && expr.op === "+"
        && expr.resolvedOperandType.kind === "basic"
        && expr.resolvedOperandType.name === "String"
    );
}

function isUnshadowedStringConcatCall(
    expr: IRExpr,
    fctx: FoldContext,
): boolean {
    return (
        expr.kind === "ir_call"
        && expr.callKind === "builtin"
        && expr.fn.kind === "ir_ident"
        && expr.fn.scope === "function"
        && expr.fn.name === "string_concat"
        && !fctx.shadowedBuiltins.has("string_concat")
        && expr.args.length === 2
        && Object.keys(expr.argCoercions).length === 0
    );
}

function isStringConcatMultiCall(expr: IRExpr): boolean {
    return (
        expr.kind === "ir_call"
        && expr.callKind === "builtin"
        && expr.fn.kind === "ir_ident"
        && expr.fn.scope === "function"
        && expr.fn.name === "__string_concat_multi"
        && Object.keys(expr.argCoercions).length === 0
    );
}

function collectConcatParts(expr: IRExpr, fctx: FoldContext, out: IRExpr[]): void {
    if (expr.kind === "ir_call" && isStringConcatMultiCall(expr)) {
        for (const arg of expr.args) collectConcatParts(arg, fctx, out);
        return;
    }
    if (isStringPlusBinop(expr) && !fctx.shadowedBuiltins.has("string_concat")) {
        collectConcatParts(expr.left, fctx, out);
        collectConcatParts(expr.right, fctx, out);
        return;
    }
    if (expr.kind === "ir_call" && isUnshadowedStringConcatCall(expr, fctx)) {
        collectConcatParts(expr.args[0]!, fctx, out);
        collectConcatParts(expr.args[1]!, fctx, out);
        return;
    }
    out.push(expr);
}

/**
 * Flatten a nested tree of string concatenations (`+` and/or `string_concat`)
 * preserving exact left-to-right evaluation order, folding adjacent constant
 * string literals and dropping empty literals.
 *
 * Returns a fused `__string_concat_multi` call when 3+ parts remain, a folded
 * literal/single expr/binary `+` when a 3+ tree shrinks, or `undefined` when
 * the input was already a minimal 2-part concat.
 */
function tryFuseStringConcat(
    sourceId: string,
    left: IRExpr,
    right: IRExpr,
    fctx: FoldContext,
): IRExpr | undefined {
    const rawParts: IRExpr[] = [];
    collectConcatParts(left, fctx, rawParts);
    collectConcatParts(right, fctx, rawParts);

    // Only fuse trees of 3+ raw parts (2-part concats stay as binop/string_concat
    // so TCO COW and minimal 2-way calls are untouched; 2-literal concats are
    // handled directly by foldBinop / foldBuiltinCall).
    if (rawParts.length < 3) {
        return undefined;
    }

    // Coalesce adjacent string literals and drop empty string literals `""`
    const coalesced: IRExpr[] = [];
    for (const part of rawParts) {
        if (part.kind === "ir_literal" && typeof part.value === "string") {
            if (part.value.length === 0) continue;
            const prev = coalesced[coalesced.length - 1];
            if (prev && prev.kind === "ir_literal" && typeof prev.value === "string") {
                coalesced[coalesced.length - 1] = mkLiteral(
                    prev.sourceId,
                    STRING_TYPE,
                    prev.value + part.value,
                );
                continue;
            }
        }
        coalesced.push(part);
    }

    if (coalesced.length === 0) {
        return mkLiteral(sourceId, STRING_TYPE, "");
    }
    if (coalesced.length === 1) {
        return coalesced[0]!;
    }
    if (coalesced.length === 2) {
        return {
            kind: "ir_binop",
            sourceId,
            resolvedType: STRING_TYPE,
            op: "+",
            left: coalesced[0]!,
            right: coalesced[1]!,
            resolvedOperandType: STRING_TYPE,
        };
    }

    return {
        kind: "ir_call",
        sourceId,
        resolvedType: STRING_TYPE,
        fn: {
            kind: "ir_ident",
            sourceId,
            resolvedType: STRING_CONCAT_MULTI_FN_TYPE,
            name: "__string_concat_multi",
            scope: "function",
        },
        args: coalesced,
        callKind: "builtin",
        stringParamIndices: [],
        argCoercions: {},
    };
}

/**
 * When a self-tail-call passes `acc + rhs` or `string_concat(acc, rhs)` in `acc`'s
 * parameter slot and `rhs` does not reference `acc`, fold `rhs` normally (fusing
 * any 3+ chains inside `rhs`) without absorbing `acc` into `__string_concat_multi`,
 * preserving O(1)-amortized `__string_concat_cow` reuse.
 */
function foldPreservingSelfCowConcat(
    arg: IRExpr,
    paramName: string,
    fctx: FoldContext,
): IRExpr | undefined {
    if (
        isStringPlusBinop(arg)
        && arg.left.kind === "ir_ident"
        && arg.left.name === paramName
        && !collectUsedNames([arg.right]).has(paramName)
    ) {
        return { ...arg, right: foldExpr(arg.right, fctx) };
    }
    if (
        arg.kind === "ir_call"
        && isUnshadowedStringConcatCall(arg, fctx)
        && arg.args[0]!.kind === "ir_ident"
        && arg.args[0]!.name === paramName
        && !collectUsedNames([arg.args[1]!]).has(paramName)
    ) {
        return { ...arg, args: [arg.args[0]!, foldExpr(arg.args[1]!, fctx)] };
    }
    return undefined;
}

// =============================================================================
// Builtin Call Folding
// =============================================================================

const FLOAT_TYPE: TypeExpr = { kind: "basic", name: "Float" };
const FLOAT_EXP_FN_TYPE: TypeExpr = {
    kind: "fn_type",
    params: [FLOAT_TYPE],
    effects: ["pure"],
    returnType: FLOAT_TYPE,
};

/**
 * Fold pure builtin calls when operands are statically known or fusible:
 *   - `string_concat(lit1, lit2)` → `ir_literal(lit1 + lit2)`
 *   - nested `string_concat(...)` chains (3+ parts) → `__string_concat_multi(...)`
 *   - `float_pow(c1, c2)` with finite Float literals and finite `Math.pow(c1, c2)` → `ir_literal`
 *   - `float_pow(c, exp)` with finite strictly-positive literal `c > 0` → `float_exp(Math.log(c) * exp)`
 */
function foldBuiltinCall(
    expr: IRExpr & { kind: "ir_call" },
    fn: IRExpr,
    args: IRExpr[],
    fctx: FoldContext,
): IRExpr | undefined {
    if (
        expr.callKind !== "builtin" ||
        fn.kind !== "ir_ident" ||
        fn.scope !== "function" ||
        Object.keys(expr.argCoercions).length > 0
    ) {
        return undefined;
    }

    // String concatenation folding & N-ary fusion
    if (
        fn.name === "string_concat"
        && !fctx.shadowedBuiltins.has("string_concat")
        && args.length === 2
    ) {
        const left = args[0]!;
        const right = args[1]!;
        if (
            left.kind === "ir_literal"
            && typeof left.value === "string"
            && right.kind === "ir_literal"
            && typeof right.value === "string"
        ) {
            return mkLiteral(expr.sourceId, expr.resolvedType, left.value + right.value);
        }
        return tryFuseStringConcat(expr.sourceId, left, right, fctx);
    }

    if (fn.name !== "float_pow" || args.length !== 2) {
        return undefined;
    }

    const base = args[0]!;
    const exp = args[1]!;

    if (
        base.kind === "ir_literal" &&
        typeof base.value === "number" &&
        Number.isFinite(base.value)
    ) {
        // Case 1: both operands are finite Float literals and the result is finite
        if (
            exp.kind === "ir_literal" &&
            typeof exp.value === "number" &&
            Number.isFinite(exp.value)
        ) {
            const val = Math.pow(base.value, exp.value);
            if (Number.isFinite(val)) {
                return mkLiteral(expr.sourceId, expr.resolvedType, val);
            }
        }

        // Case 2: strictly-positive finite constant base -> float_exp(ln(base) * exp)
        if (base.value > 0) {
            const lnBase = mkLiteral(base.sourceId, FLOAT_TYPE, Math.log(base.value));
            const scaledExp: IRExpr = {
                kind: "ir_binop",
                sourceId: expr.sourceId,
                resolvedType: FLOAT_TYPE,
                op: "*",
                left: lnBase,
                right: exp,
                resolvedOperandType: FLOAT_TYPE,
            };
            return {
                kind: "ir_call",
                sourceId: expr.sourceId,
                resolvedType: expr.resolvedType,
                fn: {
                    kind: "ir_ident",
                    sourceId: fn.sourceId,
                    resolvedType: FLOAT_EXP_FN_TYPE,
                    name: "float_exp",
                    scope: "function",
                },
                args: [scaledExp],
                callKind: "builtin",
                stringParamIndices: [],
                argCoercions: {},
            };
        }
    }

    return undefined;
}

function isUnshadowedFloatExpCall(expr: IRExpr): expr is IRExpr & { kind: "ir_call" } {
    return (
        expr.kind === "ir_call" &&
        expr.callKind === "builtin" &&
        expr.fn.kind === "ir_ident" &&
        expr.fn.scope === "function" &&
        expr.fn.name === "float_exp" &&
        expr.args.length === 1 &&
        Object.keys(expr.argCoercions).length === 0
    );
}

/**
 * Fuse products of pure builtin `float_exp` calls into a single call:
 *   `float_exp(a) * float_exp(b)` -> `float_exp(a + b)`
 *
 * Because `foldExpr` runs bottom-up, constant-base `float_pow(c, e)` calls have
 * already been lowered to `float_exp(ln(c) * e)`, and 3+ products cascade
 * automatically: `(float_exp(a) * float_exp(b)) * float_exp(c)` -> `float_exp((a + b) + c)`.
 */
function tryFuseFloatExpProduct(
    expr: IRExpr & { kind: "ir_binop" },
    left: IRExpr,
    right: IRExpr,
): IRExpr | undefined {
    if (
        expr.op !== "*" ||
        expr.resolvedOperandType.kind !== "basic" ||
        expr.resolvedOperandType.name !== "Float"
    ) {
        return undefined;
    }
    if (!isUnshadowedFloatExpCall(left) || !isUnshadowedFloatExpCall(right)) {
        return undefined;
    }
    const a = left.args[0]!;
    const b = right.args[0]!;
    const sumNode: IRExpr & { kind: "ir_binop" } = {
        kind: "ir_binop",
        sourceId: expr.sourceId,
        resolvedType: FLOAT_TYPE,
        op: "+",
        left: a,
        right: b,
        resolvedOperandType: FLOAT_TYPE,
    };
    const summedExp =
        tryIdentityFold(sumNode, a, b) ??
        (a.kind === "ir_literal" && b.kind === "ir_literal"
            ? foldBinop(expr.sourceId, "+", a, b, FLOAT_TYPE, FLOAT_TYPE)
            : undefined) ??
        sumNode;
    return {
        kind: "ir_call",
        sourceId: expr.sourceId,
        resolvedType: expr.resolvedType,
        fn: {
            kind: "ir_ident",
            sourceId: left.fn.sourceId,
            resolvedType: FLOAT_EXP_FN_TYPE,
            name: "float_exp",
            scope: "function",
        },
        args: [summedExp],
        callKind: "builtin",
        stringParamIndices: [],
        argCoercions: {},
    };
}

// =============================================================================
// Binary Operation Folding
// =============================================================================

function foldBinop(
    sourceId: string,
    op: BinaryOperator,
    left: IRExpr & { kind: "ir_literal" },
    right: IRExpr & { kind: "ir_literal" },
    resolvedType: TypeExpr,
    resolvedOperandType: TypeExpr,
): IRExpr | undefined {
    const lv = left.value;
    const rv = right.value;

    // ── Numeric arithmetic ──
    if (typeof lv === "number" && typeof rv === "number") {
        const isInt = resolvedOperandType.kind === "basic" && resolvedOperandType.name === "Int";
        const isFloat = resolvedOperandType.kind === "basic" && resolvedOperandType.name === "Float";
        // Do not fold Int64 or other numeric types with JS float64 arithmetic
        if (!isInt && !isFloat) return undefined;

        switch (op) {
            case "+": return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv + rv) : lv + rv);
            case "-": return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv - rv) : lv - rv);
            case "*": return mkLiteral(sourceId, resolvedType, isInt ? Math.imul(lv, rv) : lv * rv);
            case "/":
                // Don't fold division by zero or INT32_MIN / -1 — let WASM trap at runtime
                if (rv === 0) return undefined;
                if (isInt) {
                    const l32 = wrap32(lv);
                    const r32 = wrap32(rv);
                    if (r32 === 0 || (l32 === -2147483648 && r32 === -1)) return undefined;
                    return mkLiteral(sourceId, resolvedType, Math.trunc(l32 / r32) | 0);
                }
                return mkLiteral(sourceId, resolvedType, lv / rv);
            case "%":
                if (rv === 0) return undefined;
                // Don't fold float modulo — Edict doesn't support it, codegen must emit error
                if (!isInt) return undefined;
                return mkLiteral(sourceId, resolvedType, wrap32(wrap32(lv) % wrap32(rv)));

            // Comparisons
            case "==": return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv) === wrap32(rv) : lv === rv);
            case "!=": return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv) !== wrap32(rv) : lv !== rv);
            case "<":  return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv) < wrap32(rv) : lv < rv);
            case ">":  return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv) > wrap32(rv) : lv > rv);
            case "<=": return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv) <= wrap32(rv) : lv <= rv);
            case ">=": return mkLiteral(sourceId, resolvedType, isInt ? wrap32(lv) >= wrap32(rv) : lv >= rv);
        }
    }

    // ── String concatenation ──
    if (typeof lv === "string" && typeof rv === "string" && op === "+") {
        return mkLiteral(sourceId, resolvedType, lv + rv);
    }

    // ── Boolean operations ──
    if (typeof lv === "boolean" && typeof rv === "boolean") {
        switch (op) {
            case "and": return mkLiteral(sourceId, resolvedType, lv && rv);
            case "or":  return mkLiteral(sourceId, resolvedType, lv || rv);
            case "implies": return mkLiteral(sourceId, resolvedType, !lv || rv);
            case "==": return mkLiteral(sourceId, resolvedType, lv === rv);
            case "!=": return mkLiteral(sourceId, resolvedType, lv !== rv);
        }
    }

    // ── String comparison ──
    if (typeof lv === "string" && typeof rv === "string") {
        switch (op) {
            case "==": return mkLiteral(sourceId, resolvedType, lv === rv);
            case "!=": return mkLiteral(sourceId, resolvedType, lv !== rv);
        }
    }

    return undefined;
}

// =============================================================================
// Unary Operation Folding
// =============================================================================

function foldUnop(
    sourceId: string,
    op: UnaryOperator,
    operand: IRExpr & { kind: "ir_literal" },
    resolvedType: TypeExpr,
): IRExpr | undefined {
    const v = operand.value;

    if (op === "-" && typeof v === "number") {
        const isInt = resolvedType.kind === "basic" && resolvedType.name === "Int";
        const isFloat = resolvedType.kind === "basic" && resolvedType.name === "Float";
        if (!isInt && !isFloat) return undefined;
        return mkLiteral(sourceId, resolvedType, isInt ? wrap32(-v) : -v);
    }

    if (op === "not" && typeof v === "boolean") {
        return mkLiteral(sourceId, resolvedType, !v);
    }

    return undefined;
}

// =============================================================================
// Identity Optimizations
// =============================================================================

function tryIdentityFold(
    expr: IRExpr & { kind: "ir_binop" },
    left: IRExpr,
    right: IRExpr,
): IRExpr | undefined {
    // Short-circuit boolean identities:
    //   `false and expr` → `false` (never evaluates `expr`, even when impure/trapping)
    //   `true and expr`  → `expr`
    //   `true or expr`   → `true`  (never evaluates `expr`, even when impure/trapping)
    //   `false or expr`  → `expr`
    if (expr.op === "and") {
        if (left.kind === "ir_literal" && left.value === false) {
            return mkLiteral(expr.sourceId, expr.resolvedType, false);
        }
        if (left.kind === "ir_literal" && left.value === true) return right;
        if (right.kind === "ir_literal" && right.value === true) return left;
        if (right.kind === "ir_literal" && right.value === false && !mayHaveSideEffects(left)) {
            return mkLiteral(expr.sourceId, expr.resolvedType, false);
        }
        return undefined;
    }
    if (expr.op === "or") {
        if (left.kind === "ir_literal" && left.value === true) {
            return mkLiteral(expr.sourceId, expr.resolvedType, true);
        }
        if (left.kind === "ir_literal" && left.value === false) return right;
        if (right.kind === "ir_literal" && right.value === false) return left;
        if (right.kind === "ir_literal" && right.value === true && !mayHaveSideEffects(left)) {
            return mkLiteral(expr.sourceId, expr.resolvedType, true);
        }
        return undefined;
    }

    const isIntOp = expr.resolvedOperandType.kind === "basic" && expr.resolvedOperandType.name === "Int";
    const isFloatOp = expr.resolvedOperandType.kind === "basic" && expr.resolvedOperandType.name === "Float";

    if (!isIntOp && !isFloatOp) return undefined;

    // x + 0 → x, 0 + x → x
    if (expr.op === "+") {
        if (isLiteralZero(right)) return left;
        if (isLiteralZero(left)) return right;
    }

    // x - 0 → x
    if (expr.op === "-" && isLiteralZero(right)) {
        return left;
    }

    // x * 1 → x, 1 * x → x
    if (expr.op === "*") {
        if (isLiteralOne(right)) return left;
        if (isLiteralOne(left)) return right;
        // x * 0 → 0, 0 * x → 0 (Int only, and only when the dropped operand cannot trap or have side effects)
        if (isIntOp) {
            if (isLiteralZero(right) && !mayHaveSideEffects(left)) return right;
            if (isLiteralZero(left) && !mayHaveSideEffects(right)) return left;
        }
    }

    return undefined;
}

function isLiteralZero(expr: IRExpr): boolean {
    return expr.kind === "ir_literal" && expr.value === 0;
}

function isLiteralOne(expr: IRExpr): boolean {
    return expr.kind === "ir_literal" && expr.value === 1;
}

// =============================================================================
// Helpers
// =============================================================================

function mkLiteral(sourceId: string, resolvedType: TypeExpr, value: number | string | boolean): IRExpr {
    return {
        kind: "ir_literal",
        sourceId,
        resolvedType,
        value,
    };
}

/** Wrap a number to 32-bit signed integer range (matching WASM i32 semantics) */
function wrap32(n: number): number {
    return n | 0;
}

/** Wrap an expression list as a block (or return the single expression) */
function wrapAsBlock(sourceId: string, resolvedType: TypeExpr, body: IRExpr[]): IRExpr {
    if (body.length === 1 && body[0]!.kind !== "ir_let") return body[0]!;
    return {
        kind: "ir_block",
        sourceId,
        resolvedType,
        body,
    };
}

// =============================================================================
// Bounded Tiny Non-Recursive Leaf Pure-Helper Inlining
// =============================================================================

function typeExprWasmKind(t: TypeExpr): "i32" | "i64" | "f64" | "void" {
    if (t.kind === "basic") {
        if (t.name === "Float") return "f64";
        if (t.name === "Int64") return "i64";
        if (t.name === "Void") return "void";
        return "i32";
    }
    if (t.kind === "unit_type") return t.base === "Float" ? "f64" : "i32";
    if (t.kind === "refined" || t.kind === "confidence" || t.kind === "provenance" || t.kind === "fresh") {
        return typeExprWasmKind(t.base);
    }
    return "i32";
}

function isPureScalarType(t: TypeExpr): boolean {
    if (t.kind === "basic") {
        return t.name === "Int" || t.name === "Int64" || t.name === "Float" || t.name === "Bool";
    }
    if (t.kind === "unit_type") return true;
    if (t.kind === "refined" || t.kind === "confidence" || t.kind === "provenance" || t.kind === "fresh") {
        return isPureScalarType(t.base);
    }
    return false;
}

/**
 * Collect function names referenced as first-class values (closure / indirect targets)
 * anywhere outside the callee position of a direct call.
 */
function collectFirstClassFunctionRefs(functions: readonly IRFunction[]): Set<string> {
    const refs = new Set<string>();
    const visit = (expr: IRExpr): void => {
        switch (expr.kind) {
            case "ir_ident":
                if (expr.scope === "function") refs.add(expr.name);
                break;
            case "ir_lambda_ref":
                refs.add(expr.liftedName);
                break;
            case "ir_literal":
                break;
            case "ir_binop":
                visit(expr.left);
                visit(expr.right);
                break;
            case "ir_unop":
                visit(expr.operand);
                break;
            case "ir_call":
                // For direct/builtin calls with ident callee, fn is a call target, not a closure value
                if (!(expr.callKind !== "indirect" && expr.fn.kind === "ir_ident")) {
                    visit(expr.fn);
                }
                for (const arg of expr.args) visit(arg);
                break;
            case "ir_if":
                visit(expr.condition);
                for (const e of expr.then) visit(e);
                for (const e of expr.else) visit(e);
                break;
            case "ir_let":
                visit(expr.value);
                break;
            case "ir_block":
                for (const e of expr.body) visit(e);
                break;
            case "ir_match":
                visit(expr.target);
                for (const arm of expr.arms) {
                    for (const e of arm.body) visit(e);
                }
                break;
            case "ir_array":
            case "ir_tuple":
                for (const e of expr.elements) visit(e);
                break;
            case "ir_record":
            case "ir_enum_constructor":
                for (const f of expr.fields) visit(f.value);
                break;
            case "ir_access":
                visit(expr.target);
                break;
            case "ir_string_interp":
                for (const p of expr.parts) visit(p.expr);
                break;
        }
    };
    for (const fn of functions) {
        for (const e of fn.body) visit(e);
    }
    return refs;
}

/**
 * Inspect a function body to verify it is a true leaf eligible for inlining:
 * - General pure leaf helpers: <= MAX_LEAF_INLINE_NODES (15) IR nodes
 * - Pure scalar-only leaf helpers (Int/Int64/Float/Bool params & return,
 *   zero allocations, no heap/composite types or allocating builtin calls):
 *   <= MAX_PURE_SCALAR_LEAF_INLINE_NODES (32) IR nodes
 * Disallows direct/indirect user calls, exit(), closures/lambdas, and match bindings.
 */
function isEligibleLeafPureHelper(
    fn: IRFunction,
    firstClassRefs: ReadonlySet<string>,
): boolean {
    if (fn.isLambda || fn.closureEnv.length > 0) return false;
    if (fn.body.length === 0) return false;
    if (firstClassRefs.has(fn.name)) return false;

    // Must be strictly pure (empty or ["pure"])
    if (!fn.effects.every(e => e === "pure")) return false;

    // Must produce a concrete scalar/pointer value matching its tail expression
    const retKind = typeExprWasmKind(fn.resolvedReturnType);
    if (retKind === "void") return false;
    const tail = fn.body[fn.body.length - 1]!;
    const tailKind = tail.kind === "ir_let"
        ? typeExprWasmKind(tail.boundType)
        : typeExprWasmKind(tail.resolvedType);
    if (tailKind !== retKind) return false;

    // Disallow duplicate parameter names
    const paramNames = new Set<string>();
    for (const p of fn.params) {
        if (paramNames.has(p.name)) return false;
        paramNames.add(p.name);
    }

    let isPureScalarOnly =
        isPureScalarType(fn.resolvedReturnType)
        && fn.params.every(p => isPureScalarType(p.resolvedType));

    let nodeCount = 0;
    const inspect = (expr: IRExpr): boolean => {
        nodeCount++;
        if (nodeCount > MAX_PURE_SCALAR_LEAF_INLINE_NODES) return false;
        if (!isPureScalarOnly && nodeCount > MAX_LEAF_INLINE_NODES) return false;

        switch (expr.kind) {
            case "ir_literal":
                if (typeof expr.value === "string" || !isPureScalarType(expr.resolvedType)) {
                    isPureScalarOnly = false;
                }
                return isPureScalarOnly || nodeCount <= MAX_LEAF_INLINE_NODES;
            case "ir_ident":
                // Closure captures are disallowed
                if (expr.scope === "closure") return false;
                if (!isPureScalarType(expr.resolvedType)) {
                    isPureScalarOnly = false;
                }
                return isPureScalarOnly || nodeCount <= MAX_LEAF_INLINE_NODES;
            case "ir_lambda_ref":
            case "ir_match":
                return false;
            case "ir_binop":
                if (!isPureScalarType(expr.resolvedOperandType) || !isPureScalarType(expr.resolvedType)) {
                    isPureScalarOnly = false;
                    if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                }
                return inspect(expr.left) && inspect(expr.right);
            case "ir_unop":
                if (!isPureScalarType(expr.resolvedType)) {
                    isPureScalarOnly = false;
                    if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                }
                return inspect(expr.operand);
            case "ir_call": {
                // True leaf: only builtin calls allowed (never user direct/indirect calls or exit)
                if (expr.callKind !== "builtin") return false;
                if (expr.fn.kind === "ir_ident" && expr.fn.name === "exit") return false;
                if (
                    expr.fn.kind !== "ir_ident"
                    || !PURE_SCALAR_ZERO_ALLOC_BUILTINS.has(expr.fn.name)
                    || Object.keys(expr.argCoercions).length > 0
                    || !isPureScalarType(expr.resolvedType)
                ) {
                    isPureScalarOnly = false;
                    if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                }
                if (expr.fn.kind === "ir_ident") {
                    if (expr.fn.scope === "closure") return false;
                    nodeCount++;
                    if (nodeCount > MAX_PURE_SCALAR_LEAF_INLINE_NODES) return false;
                    if (!isPureScalarOnly && nodeCount > MAX_LEAF_INLINE_NODES) return false;
                } else if (!inspect(expr.fn)) {
                    return false;
                }
                return expr.args.every(inspect);
            }
            case "ir_if":
                // if-without-else allocates an Option on the heap
                if (expr.else.length === 0 || !isPureScalarType(expr.resolvedType)) {
                    isPureScalarOnly = false;
                    if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                }
                return inspect(expr.condition)
                    && expr.then.every(inspect)
                    && expr.else.every(inspect);
            case "ir_let":
                if (!isPureScalarType(expr.boundType)) {
                    isPureScalarOnly = false;
                    if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                }
                return inspect(expr.value);
            case "ir_block":
                if (!isPureScalarType(expr.resolvedType)) {
                    isPureScalarOnly = false;
                    if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                }
                return expr.body.every(inspect);
            case "ir_array":
            case "ir_tuple":
                isPureScalarOnly = false;
                if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                return expr.elements.every(inspect);
            case "ir_record":
            case "ir_enum_constructor":
                isPureScalarOnly = false;
                if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                return expr.fields.every(f => inspect(f.value));
            case "ir_access":
                isPureScalarOnly = false;
                if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                return inspect(expr.target);
            case "ir_string_interp":
                isPureScalarOnly = false;
                if (nodeCount > MAX_LEAF_INLINE_NODES) return false;
                return expr.parts.every(p => inspect(p.expr));
        }
    };

    if (!fn.body.every(inspect)) return false;
    return nodeCount <= (isPureScalarOnly ? MAX_PURE_SCALAR_LEAF_INLINE_NODES : MAX_LEAF_INLINE_NODES);
}

/**
 * Substitute parameters and alpha-rename every internal `ir_let` in a leaf
 * helper's body using a unique per-call-site prefix so multiple inlinings in
 * the same caller never collide on local variable names.
 */
function alphaRenameBody(
    exprs: readonly IRExpr[],
    substMap: ReadonlyMap<string, IRExpr>,
    siteId: number,
    letSeq: { value: number },
): IRExpr[] {
    const scopeMap = new Map<string, IRExpr>(substMap);
    const result: IRExpr[] = [];
    for (const expr of exprs) {
        if (expr.kind === "ir_let") {
            const renamedVal = alphaRenameExpr(expr.value, scopeMap, siteId, letSeq);
            const freshName = `__inl_${siteId}_l${letSeq.value++}_${expr.name}`;
            scopeMap.set(expr.name, {
                kind: "ir_ident",
                sourceId: expr.sourceId,
                resolvedType: expr.boundType,
                name: freshName,
                scope: "local",
            });
            result.push({ ...expr, name: freshName, value: renamedVal });
        } else {
            result.push(alphaRenameExpr(expr, scopeMap, siteId, letSeq));
        }
    }
    return result;
}

function alphaRenameExpr(
    expr: IRExpr,
    substMap: ReadonlyMap<string, IRExpr>,
    siteId: number,
    letSeq: { value: number },
): IRExpr {
    switch (expr.kind) {
        case "ir_literal":
        case "ir_lambda_ref":
            return expr;
        case "ir_ident": {
            if (expr.scope === "local") {
                const replacement = substMap.get(expr.name);
                if (replacement) return replacement;
            }
            return expr;
        }
        case "ir_binop":
            return {
                ...expr,
                left: alphaRenameExpr(expr.left, substMap, siteId, letSeq),
                right: alphaRenameExpr(expr.right, substMap, siteId, letSeq),
            };
        case "ir_unop":
            return {
                ...expr,
                operand: alphaRenameExpr(expr.operand, substMap, siteId, letSeq),
            };
        case "ir_call":
            return {
                ...expr,
                fn: alphaRenameExpr(expr.fn, substMap, siteId, letSeq),
                args: expr.args.map(a => alphaRenameExpr(a, substMap, siteId, letSeq)),
            };
        case "ir_if":
            return {
                ...expr,
                condition: alphaRenameExpr(expr.condition, substMap, siteId, letSeq),
                then: alphaRenameBody(expr.then, substMap, siteId, letSeq),
                else: alphaRenameBody(expr.else, substMap, siteId, letSeq),
            };
        case "ir_let": {
            const renamedVal = alphaRenameExpr(expr.value, substMap, siteId, letSeq);
            const freshName = `__inl_${siteId}_l${letSeq.value++}_${expr.name}`;
            return { ...expr, name: freshName, value: renamedVal };
        }
        case "ir_block":
            return {
                ...expr,
                body: alphaRenameBody(expr.body, substMap, siteId, letSeq),
            };
        case "ir_match":
            return {
                ...expr,
                target: alphaRenameExpr(expr.target, substMap, siteId, letSeq),
                arms: expr.arms.map(arm => ({
                    ...arm,
                    body: alphaRenameBody(arm.body, substMap, siteId, letSeq),
                })),
            };
        case "ir_array":
        case "ir_tuple":
            return {
                ...expr,
                elements: expr.elements.map(e => alphaRenameExpr(e, substMap, siteId, letSeq)),
            };
        case "ir_record":
        case "ir_enum_constructor":
            return {
                ...expr,
                fields: expr.fields.map(f => ({
                    ...f,
                    value: alphaRenameExpr(f.value, substMap, siteId, letSeq),
                })),
            };
        case "ir_access":
            return {
                ...expr,
                target: alphaRenameExpr(expr.target, substMap, siteId, letSeq),
            };
        case "ir_string_interp":
            return {
                ...expr,
                parts: expr.parts.map(p => ({
                    ...p,
                    expr: alphaRenameExpr(p.expr, substMap, siteId, letSeq),
                })),
            };
    }
}

/**
 * Inline direct calls to eligible tiny leaf pure helpers across all functions.
 * Preserves exact call-by-value semantics: non-trivial arguments are bound once
 * in left-to-right order via freshly alpha-renamed `ir_let` bindings.
 */
function inlineLeafPureHelpers(
    functions: IRFunction[],
    shadowedBuiltins: ReadonlySet<string>,
): IRFunction[] {
    const firstClassRefs = collectFirstClassFunctionRefs(functions);
    const eligible = new Map<string, IRFunction>();
    for (const fn of functions) {
        if (isEligibleLeafPureHelper(fn, firstClassRefs)) {
            eligible.set(fn.name, fn);
        }
    }
    if (eligible.size === 0) return functions;

    const siteCounter = { value: 0 };
    let anyFunctionChanged = false;

    const result = functions.map(fn => {
        let changed = false;

        const rewriteExpr = (expr: IRExpr): IRExpr => {
            switch (expr.kind) {
                case "ir_literal":
                case "ir_ident":
                case "ir_lambda_ref":
                    return expr;
                case "ir_binop": {
                    const left = rewriteExpr(expr.left);
                    const right = rewriteExpr(expr.right);
                    return left === expr.left && right === expr.right ? expr : { ...expr, left, right };
                }
                case "ir_unop": {
                    const operand = rewriteExpr(expr.operand);
                    return operand === expr.operand ? expr : { ...expr, operand };
                }
                case "ir_call": {
                    const fnExpr = rewriteExpr(expr.fn);
                    const args = expr.args.map(rewriteExpr);

                    if (
                        expr.callKind === "direct"
                        && fnExpr.kind === "ir_ident"
                        && fnExpr.scope === "function"
                        && fnExpr.name !== fn.name
                        && Object.keys(expr.argCoercions).length === 0
                    ) {
                        const callee = eligible.get(fnExpr.name);
                        if (
                            callee
                            && callee.params.length === args.length
                            && typeExprWasmKind(expr.resolvedType) === typeExprWasmKind(callee.resolvedReturnType)
                            && callee.params.every(
                                (p, i) => typeExprWasmKind(args[i]!.resolvedType) === typeExprWasmKind(p.resolvedType),
                            )
                        ) {
                            const siteId = siteCounter.value++;
                            const substMap = new Map<string, IRExpr>();
                            const paramLets: IRLet[] = [];

                            for (let i = 0; i < callee.params.length; i++) {
                                const param = callee.params[i]!;
                                const arg = args[i]!;
                                const isTrivial =
                                    arg.kind === "ir_literal"
                                    || (arg.kind === "ir_ident" && arg.scope === "local");
                                if (isTrivial) {
                                    substMap.set(param.name, arg);
                                } else {
                                    const freshParam = `__inl_${siteId}_p${i}_${param.name}`;
                                    paramLets.push({
                                        kind: "ir_let",
                                        sourceId: arg.sourceId,
                                        resolvedType: param.resolvedType,
                                        name: freshParam,
                                        boundType: param.resolvedType,
                                        value: arg,
                                    });
                                    substMap.set(param.name, {
                                        kind: "ir_ident",
                                        sourceId: param.sourceId,
                                        resolvedType: param.resolvedType,
                                        name: freshParam,
                                        scope: "local",
                                    });
                                }
                            }

                            const letSeq = { value: 0 };
                            const renamedBody = alphaRenameBody(callee.body, substMap, siteId, letSeq);
                            changed = true;

                            if (
                                paramLets.length === 0
                                && renamedBody.length === 1
                                && renamedBody[0]!.kind !== "ir_let"
                            ) {
                                return renamedBody[0]!;
                            }
                            return {
                                kind: "ir_block",
                                sourceId: expr.sourceId,
                                resolvedType: expr.resolvedType,
                                body: [...paramLets, ...renamedBody],
                            };
                        }
                    }

                    const argsChanged = args.some((a, i) => a !== expr.args[i]);
                    return fnExpr === expr.fn && !argsChanged ? expr : { ...expr, fn: fnExpr, args };
                }
                case "ir_if": {
                    const condition = rewriteExpr(expr.condition);
                    const thenBody = expr.then.map(rewriteExpr);
                    const elseBody = expr.else.map(rewriteExpr);
                    const bodyChanged =
                        condition !== expr.condition
                        || thenBody.some((e, i) => e !== expr.then[i])
                        || elseBody.some((e, i) => e !== expr.else[i]);
                    return bodyChanged ? { ...expr, condition, then: thenBody, else: elseBody } : expr;
                }
                case "ir_let": {
                    const value = rewriteExpr(expr.value);
                    return value === expr.value ? expr : { ...expr, value };
                }
                case "ir_block": {
                    const body = expr.body.map(rewriteExpr);
                    return body.some((e, i) => e !== expr.body[i]) ? { ...expr, body } : expr;
                }
                case "ir_match": {
                    const target = rewriteExpr(expr.target);
                    let matchChanged = target !== expr.target;
                    const arms = expr.arms.map(arm => {
                        const armBody = arm.body.map(rewriteExpr);
                        if (armBody.some((e, i) => e !== arm.body[i])) {
                            matchChanged = true;
                            return { ...arm, body: armBody };
                        }
                        return arm;
                    });
                    return matchChanged ? { ...expr, target, arms } : expr;
                }
                case "ir_array":
                case "ir_tuple": {
                    const elements = expr.elements.map(rewriteExpr);
                    return elements.some((e, i) => e !== expr.elements[i]) ? { ...expr, elements } : expr;
                }
                case "ir_record":
                case "ir_enum_constructor": {
                    let fieldsChanged = false;
                    const fields = expr.fields.map(f => {
                        const value = rewriteExpr(f.value);
                        if (value !== f.value) fieldsChanged = true;
                        return value === f.value ? f : { ...f, value };
                    });
                    return fieldsChanged ? { ...expr, fields } : expr;
                }
                case "ir_access": {
                    const target = rewriteExpr(expr.target);
                    return target === expr.target ? expr : { ...expr, target };
                }
                case "ir_string_interp": {
                    let partsChanged = false;
                    const parts = expr.parts.map(p => {
                        const inner = rewriteExpr(p.expr);
                        if (inner !== p.expr) partsChanged = true;
                        return inner === p.expr ? p : { ...p, expr: inner };
                    });
                    return partsChanged ? { ...expr, parts } : expr;
                }
            }
        };

        const body = fn.body.map(rewriteExpr);
        if (!changed) return fn;
        anyFunctionChanged = true;
        // Re-run folding, concat fusion, and DCE on functions with newly inlined expressions
        return optimizeFunction({ ...fn, body }, shadowedBuiltins);
    });

    return anyFunctionChanged ? result : functions;
}

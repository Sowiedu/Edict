// =============================================================================
// IR Match expression compiler — pattern matching
// =============================================================================
// The IR counterpart to compile-match.ts. Key difference:
//
// Uses expr.targetTypeName (pre-resolved from IR lowering) instead of the
// 12-line type inference chain that probes ident locals, AST type annotations,
// and type kinds to discover the matched enum name.

import * as binaryen from "./wasm-encoder.js";
import type { IRMatch, IRExpr } from "../ir/types.js";
import type { Pattern } from "../ast/nodes.js";
import type { TypeExpr } from "../ast/types.js";
import { wasmValidationError } from "../errors/structured-errors.js";
import {
    type CompilationContext,
    type TcoContext,
    FunctionContext,
    edictTypeToWasm,
    isVoidWasmExpr,
} from "./types.js";
import { compileIRExpr, irExprWasmType } from "./compile-ir-expr.js";

/** Resolve payload WASM type for built-in parameterized Option<T>/Result<T, E> constructor fields. */
function resolveConstructorFieldWasmType(
    targetType: TypeExpr,
    variantName: string,
    fieldIndex: number,
    fallback: binaryen.Type,
): binaryen.Type {
    if (fieldIndex !== 0) return fallback;
    let cur = targetType;
    while (
        cur.kind === "refined"
        || cur.kind === "confidence"
        || cur.kind === "fresh"
        || cur.kind === "provenance"
    ) {
        cur = cur.base;
    }
    if (cur.kind === "option" && variantName === "Some") {
        return edictTypeToWasm(cur.inner);
    }
    if (cur.kind === "result") {
        if (variantName === "Ok") return edictTypeToWasm(cur.ok);
        if (variantName === "Err") return edictTypeToWasm(cur.err);
    }
    return fallback;
}


export function compileIRMatch(
    expr: IRMatch,
    cc: CompilationContext,
    ctx: FunctionContext,
    tco?: TcoContext,
): binaryen.ExpressionRef {
    const { mod, strings, errors } = cc;

    // targetTypeName is pre-resolved from IR — eliminates AST probe chain
    const targetEdictTypeName = expr.targetTypeName;

    // Infer WASM types from IR nodes (eliminates inferExprWasmType)
    const targetType = irExprWasmType(expr.target);
    const matchResultType = irExprWasmType(expr);

    // Evaluate target once, store in temporary local
    const targetExpr = compileIRExpr(expr.target, cc, ctx);
    const tmpIndex = ctx.addLocal(`__match_${expr.sourceId}`, targetType);
    const setTarget = mod.local.set(tmpIndex, targetExpr);
    const getTarget = () => mod.local.get(tmpIndex, targetType);

    // Compile body of a match arm (list of IR expressions)
    function compileArmBody(body: IRExpr[]): binaryen.ExpressionRef {
        const compiled = body.map((e, i) => {
            const isLast = i === body.length - 1;
            const c = compileIRExpr(e, cc, ctx, isLast ? tco : undefined);
            if (!isLast && !isVoidWasmExpr(e, cc)) {
                return mod.drop(c);
            }
            return c;
        });
        if (compiled.length === 0) return mod.nop();
        if (compiled.length === 1) return compiled[0]!;
        const lastExpr = body[body.length - 1]!;
        const bodyType = lastExpr.kind !== "ir_let" && isVoidWasmExpr(lastExpr, cc)
            ? binaryen.none
            : irExprWasmType(lastExpr);
        return mod.block(null, compiled, bodyType);
    }

    // Build condition expression for a pattern
    function compilePatternCondition(pattern: Pattern): binaryen.ExpressionRef | null {
        switch (pattern.kind) {
            case "literal_pattern": {
                const val = pattern.value;
                // Int64 literal pattern
                if (targetType === binaryen.i64) {
                    const big = BigInt(val as string | number);
                    const low = Number(big & 0xFFFFFFFFn);
                    const high = Number((big >> 32n) & 0xFFFFFFFFn);
                    return mod.i64.eq(getTarget(), mod.i64.const(low, high));
                }
                if (typeof val === "number" && Number.isInteger(val)) {
                    return mod.i32.eq(getTarget(), mod.i32.const(val));
                }
                if (typeof val === "boolean") {
                    return mod.i32.eq(getTarget(), mod.i32.const(val ? 1 : 0));
                }
                if (typeof val === "number") {
                    errors.push(wasmValidationError(`float literal patterns not yet supported in match`));
                    return null;
                }
                if (typeof val === "string") {
                    const interned = strings.intern(val);
                    return mod.call("__string_eq", [getTarget(), mod.i32.const(interned.offset)], binaryen.i32);
                }
                return null;
            }
            case "wildcard":
                return null;
            case "binding":
                return null;
            case "constructor": {
                if (!targetEdictTypeName) {
                    errors.push(wasmValidationError(`cannot infer enum type for match target ${expr.sourceId}`));
                    return null;
                }
                const enumLayout = cc.enumLayouts.get(targetEdictTypeName);
                if (!enumLayout) {
                    errors.push(wasmValidationError(`unknown enum ${targetEdictTypeName}`));
                    return null;
                }
                const variantLayout = enumLayout.variants.find(v => v.name === pattern.name);
                if (!variantLayout) {
                    errors.push(wasmValidationError(`unknown variant ${pattern.name} for enum ${targetEdictTypeName}`));
                    return null;
                }
                const loadTag = mod.i32.load(0, 0, getTarget());
                return mod.i32.eq(loadTag, mod.i32.const(variantLayout.tag));
            }
        }
    }

    // Pre-register binding locals and constructor field bindings
    const bindingLocals = new Map<number, number>();
    const constructorFieldBindings = new Map<number, { localIndex: number; offset: number; wasmType: binaryen.Type }[]>();

    for (let i = 0; i < expr.arms.length; i++) {
        const pattern = expr.arms[i]!.pattern;
        if (pattern.kind === "binding") {
            const bindIndex = ctx.addLocal(pattern.name, targetType);
            bindingLocals.set(i, bindIndex);
        } else if (pattern.kind === "constructor") {
            if (targetEdictTypeName) {
                const enumLayout = cc.enumLayouts.get(targetEdictTypeName);
                if (enumLayout) {
                    const variantLayout = enumLayout.variants.find(v => v.name === pattern.name);
                    if (variantLayout) {
                        const fieldBindings: { localIndex: number; offset: number; wasmType: binaryen.Type }[] = [];
                        for (let j = 0; j < pattern.fields.length; j++) {
                            const subPattern = pattern.fields[j]!;
                            if (subPattern.kind === "binding") {
                                const fieldLayout = variantLayout.fields[j];
                                if (fieldLayout) {
                                    const fieldWasmType = resolveConstructorFieldWasmType(
                                        expr.target.resolvedType,
                                        pattern.name,
                                        j,
                                        fieldLayout.wasmType,
                                    );
                                    const bindIndex = ctx.addLocal(subPattern.name, fieldWasmType);
                                    fieldBindings.push({
                                        localIndex: bindIndex,
                                        offset: fieldLayout.offset,
                                        wasmType: fieldWasmType,
                                    });
                                }
                            } else if (subPattern.kind !== "wildcard") {
                                errors.push(wasmValidationError(`nested patterns inside constructor patterns not yet supported`));
                            }
                        }
                        constructorFieldBindings.set(i, fieldBindings);
                    }
                }
            }
        }
    }

    // Build nested if/else chain from arms (right to left)
    let result: binaryen.ExpressionRef = mod.unreachable();

    for (let i = expr.arms.length - 1; i >= 0; i--) {
        const arm = expr.arms[i]!;
        const bodyExpr = compileArmBody(arm.body);

        let armExpr = bodyExpr;
        const bindIndex = bindingLocals.get(i);
        if (bindIndex !== undefined) {
            const setBinding = mod.local.set(bindIndex, getTarget());
            armExpr = mod.block(null, [setBinding, bodyExpr], matchResultType);
        } else if (arm.pattern.kind === "constructor") {
            const fieldBindings = constructorFieldBindings.get(i);
            if (fieldBindings && fieldBindings.length > 0) {
                const sets: binaryen.ExpressionRef[] = [];
                for (const binding of fieldBindings) {
                    const loadField = binding.wasmType === binaryen.f64
                        ? mod.f64.load(binding.offset, 0, getTarget())
                        : binding.wasmType === binaryen.i64
                            ? mod.i64.load(binding.offset, 0, getTarget())
                            : mod.i32.load(binding.offset, 0, getTarget());
                    sets.push(mod.local.set(binding.localIndex, loadField));
                }
                armExpr = mod.block(null, [...sets, bodyExpr], matchResultType);
            }
        }

        const condition = compilePatternCondition(arm.pattern);

        if (condition === null) {
            result = armExpr;
        } else {
            result = mod.if(condition, armExpr, result);
        }
    }

    return mod.block(null, [setTarget, result], matchResultType);
}

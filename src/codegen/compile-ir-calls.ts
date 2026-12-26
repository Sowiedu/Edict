// =============================================================================
// IR Call and Lambda Reference compilers
// =============================================================================
// The IR counterpart to compile-calls.ts. Key differences:
//
// - compileIRCall: dispatches by IRCallKind (pre-classified during lowering),
//   eliminating the isDirectCall heuristic (ctx.getLocal + fnSigs + BUILTIN check).
//   Uses pre-resolved argCoercions from IR instead of runtime callArgCoercions Map.
//
// - compileIRLambdaRef: reads pre-computed captures from IRLambdaRef. The lifted
//   function was already registered in IRModule.functions by the lowering pass.
//   Eliminates collectFreeVariables() AST walk (73 lines) at codegen time.

import * as binaryen from "./wasm-encoder.js";
import type { IRCall, IRLambdaRef } from "../ir/types.js";
import {
    type CompilationContext,
    type TcoContext,
    FunctionContext,
    edictTypeToWasm,
} from "./types.js";
import { wasmValidationError } from "../errors/structured-errors.js";
import { allocClosurePair } from "./closures.js";
import { compileIRExpr, irExprWasmType } from "./compile-ir-expr.js";
import { isCowConsumingUpdate } from "./ownership.js";
import { i64Load, i64Store, resolveArrayBuiltinCall } from "./wasm-array64-builtins.js";
import { inlineArrayGet, inlineFloatToInt, inlineOwnedArraySet, leaveToAcquire } from "./loop-inlining.js";
import { REGEX_STATIC_NFA_MAP, precompileRegexNfaBytes } from "./wasm-regex-builtins.js";


// =============================================================================
// Call compilation
// =============================================================================

/**
 * Compile an IR function call to binaryen.
 *
 * Dispatches by `expr.callKind` (pre-classified during IR lowering):
 * - "direct"  → known user function, emit `mod.call()` with __env=0 prepended
 * - "builtin" → host import, emit `mod.call()` without __env
 * - "indirect" → closure pair, emit `mod.call_indirect()` via function table
 */
export function compileIRCall(
    expr: IRCall,
    cc: CompilationContext,
    ctx: FunctionContext,
    tco?: TcoContext,
): binaryen.ExpressionRef {
    const { mod, fnSigs } = cc;

    switch (expr.callKind) {
        case "direct":
        case "builtin": {
            // Resolve function name from the fn expression
            const fnName = expr.fn.kind === "ir_ident" ? expr.fn.name : undefined;
            if (!fnName) {
                // Should not happen for direct/builtin calls — fn must be an ident
                cc.errors.push(wasmValidationError(
                    `IR direct/builtin call has non-ident fn: ${expr.fn.kind}`,
                ));
                return mod.unreachable();
            }

            const isUserFn = expr.callKind === "direct" && cc.fnTableIndices.has(fnName);
            const sig = fnSigs.get(fnName);
            const arrCall = !isUserFn ? resolveArrayBuiltinCall(expr) : undefined;
            const callTargetName = arrCall ? arrCall.targetName : fnName;
            const returnType = arrCall
                ? arrCall.returnType
                : (sig ? sig.returnType : edictTypeToWasm(expr.resolvedType));

            const compileArg = (a: typeof expr.args[number], i: number): binaryen.ExpressionRef => {
                let compiled = compileIRExpr(a, cc, ctx);

                // Apply pre-resolved arg coercion (e.g., intToString for print)
                const coercionFn = expr.argCoercions[i];
                if (coercionFn) {
                    compiled = mod.call(coercionFn, [compiled], binaryen.i32);
                }

                // Coerce i32→f64 if function expects f64 (or 64-bit Float array builtin value arg)
                const paramIdx = isUserFn ? i + 1 : i;
                const expectsF64 = (sig?.paramTypes && sig.paramTypes[paramIdx] === binaryen.f64)
                    || arrCall?.f64ValueArgIndex === i;
                if (expectsF64) {
                    const argType = irExprWasmType(a);
                    if (argType === binaryen.i32) {
                        return mod.f64.convert_s.i32(compiled);
                    }
                }
                return compiled;
            };

            // Self-tail-call optimization: evaluate args into temp locals,
            // assign back to parameter locals, and branch to loop start.
            // A parameter passed on unchanged keeps its local and emits nothing.
            // For linearly-owned Array/String TCO params, lower consuming ops
            // (array_push, array_set, array_pop, string_concat / +) to COW
            // helpers that mutate in place once ownedLocalIdx == 1.
            if (
                tco
                && isUserFn
                && fnName === tco.fnName
                && expr.args.length === tco.paramLocalIndices.length
            ) {
                const stmts: binaryen.ExpressionRef[] = [];
                const ownedUpdates: binaryen.ExpressionRef[] = [];

                const isUnchanged = expr.args.map((arg, i) =>
                    arg.kind === "ir_ident"
                    && arg.scope === "local"
                    && ctx.getLocal(arg.name)?.index === tco.paramLocalIndices[i],
                );

                // Every ownership check runs before the first in-place write
                const inlineSets = new Map<number, "i32" | "f64">();
                if (tco.acquire) {
                    for (const [slot, { paramName, ownedLocalIdx }] of tco.ownedParams ?? []) {
                        const arg = expr.args[slot]!;
                        if (!isCowConsumingUpdate(arg, paramName)) continue;
                        if (arg.kind !== "ir_call" || arg.fn.kind !== "ir_ident" || arg.fn.name !== "array_set") continue;
                        const target = resolveArrayBuiltinCall(arg);
                        const elemKind = target?.elemKind ?? "i32";
                        if (elemKind === "i64") continue;
                        inlineSets.set(slot, elemKind);
                        tco.acquire.helpers.set(slot, { cowName: target?.cowName ?? "__array_set_cow", elemKind });
                        stmts.push(leaveToAcquire(mod, tco.acquire, slot, ownedLocalIdx));
                    }
                }

                for (let i = 0; i < expr.args.length; i++) {
                    if (isUnchanged[i]) continue;
                    const argExpr = expr.args[i]!;
                    const ownedInfo = tco.ownedParams?.get(i);
                    let compiledArg: binaryen.ExpressionRef;

                    if (ownedInfo && isCowConsumingUpdate(argExpr, ownedInfo.paramName)) {
                        const ownedFlag = mod.local.get(ownedInfo.ownedLocalIdx, binaryen.i32);
                        if (argExpr.kind === "ir_call" && argExpr.fn.kind === "ir_ident") {
                            const target = compileIRExpr(argExpr.args[0]!, cc, ctx);
                            const cowArrCall = resolveArrayBuiltinCall(argExpr);
                            if (argExpr.fn.name === "array_push") {
                                let valExpr = compileIRExpr(argExpr.args[1]!, cc, ctx);
                                if (cowArrCall?.f64ValueArgIndex === 1 && irExprWasmType(argExpr.args[1]!) === binaryen.i32) {
                                    valExpr = mod.f64.convert_s.i32(valExpr);
                                }
                                compiledArg = mod.call(cowArrCall?.cowName ?? "__array_push_cow", [
                                    target,
                                    valExpr,
                                    ownedFlag,
                                ], binaryen.i32);
                            } else if (argExpr.fn.name === "array_set") {
                                let valExpr = compileIRExpr(argExpr.args[2]!, cc, ctx);
                                if (cowArrCall?.f64ValueArgIndex === 2 && irExprWasmType(argExpr.args[2]!) === binaryen.i32) {
                                    valExpr = mod.f64.convert_s.i32(valExpr);
                                }
                                const index = compileIRExpr(argExpr.args[1]!, cc, ctx);
                                const elemKind = inlineSets.get(i);
                                compiledArg = elemKind
                                    ? inlineOwnedArraySet(mod, ctx, {
                                        arrayLocal: tco.paramLocalIndices[i]!,
                                        elemKind,
                                        index,
                                        value: valExpr,
                                        proven: cc.provenSafeNodes?.has(argExpr.sourceId) ?? false,
                                        key: `${expr.sourceId}_${i}`,
                                    })
                                    : mod.call(cowArrCall?.cowName ?? "__array_set_cow", [
                                        target,
                                        index,
                                        valExpr,
                                        ownedFlag,
                                    ], binaryen.i32);
                            } else if (argExpr.fn.name === "array_pop") {
                                compiledArg = mod.call(cowArrCall?.cowName ?? "__array_pop_cow", [
                                    target,
                                    ownedFlag,
                                ], binaryen.i32);
                            } else {
                                // string_concat
                                compiledArg = mod.call("__string_concat_cow", [
                                    target,
                                    compileIRExpr(argExpr.args[1]!, cc, ctx),
                                    ownedFlag,
                                ], binaryen.i32);
                            }
                        } else if (argExpr.kind === "ir_binop") {
                            // String +
                            compiledArg = mod.call("__string_concat_cow", [
                                compileIRExpr(argExpr.left, cc, ctx),
                                compileIRExpr(argExpr.right, cc, ctx),
                                ownedFlag,
                            ], binaryen.i32);
                        } else {
                            compiledArg = compileArg(argExpr, i);
                        }
                        if (!inlineSets.has(i)) {
                            ownedUpdates.push(mod.local.set(ownedInfo.ownedLocalIdx, mod.i32.const(1)));
                        }
                    } else {
                        compiledArg = compileArg(argExpr, i);
                        if (ownedInfo) {
                            if (argExpr.kind === "ir_ident" && argExpr.name === ownedInfo.paramName) {
                                // Unchanged param keeps current ownership flag
                            } else if (argExpr.kind === "ir_array") {
                                ownedUpdates.push(mod.local.set(ownedInfo.ownedLocalIdx, mod.i32.const(1)));
                            } else {
                                ownedUpdates.push(mod.local.set(ownedInfo.ownedLocalIdx, mod.i32.const(0)));
                            }
                        }
                    }

                    stmts.push(mod.local.set(tco.tempLocalIndices[i]!, compiledArg));
                }
                for (let i = 0; i < expr.args.length; i++) {
                    if (isUnchanged[i]) continue;
                    stmts.push(
                        mod.local.set(
                            tco.paramLocalIndices[i]!,
                            mod.local.get(tco.tempLocalIndices[i]!, tco.paramWasmTypes[i]!),
                        ),
                    );
                }
                stmts.push(...ownedUpdates);
                stmts.push(mod.br(tco.loopLabel));
                return mod.block(null, stmts, tco.returnType);
            }

            const staticRegexSpec = !isUserFn && expr.callKind === "builtin"
                ? REGEX_STATIC_NFA_MAP[fnName]
                : undefined;
            const staticRegexPatArg = staticRegexSpec ? expr.args[staticRegexSpec.patternArgIndex] : undefined;
            const isStaticRegexCall = staticRegexSpec !== undefined
                && staticRegexPatArg?.kind === "ir_literal"
                && typeof staticRegexPatArg.value === "string";

            if (isStaticRegexCall) {
                const staticArgs = expr.args.map((argExpr, idx) => {
                    if (idx === staticRegexSpec.patternArgIndex) {
                        const patStr = staticRegexPatArg.value as string;
                        const blob = precompileRegexNfaBytes(patStr);
                        const nfaOffset = blob !== null
                            ? cc.strings.internRawBytes(`\0nfa:${patStr}`, blob, 4)
                            : 0;
                        return mod.i32.const(nfaOffset);
                    }
                    return compileArg(argExpr, idx);
                });
                return mod.call(staticRegexSpec.nfaFn, staticArgs, binaryen.i32);
            }

            if (!isUserFn && fnName === "__string_concat_multi") {
                return compileStringConcatMulti(expr, cc, ctx);
            }

            const args = expr.args.map(compileArg);

            // Inline 32-bit bitwise builtins as single WASM instructions (zero host call)
            if (!isUserFn) {
                if (fnName === "bit_and" && args.length === 2) return mod.i32.and(args[0]!, args[1]!);
                if (fnName === "bit_or" && args.length === 2) return mod.i32.or(args[0]!, args[1]!);
                if (fnName === "bit_xor" && args.length === 2) return mod.i32.xor(args[0]!, args[1]!);
                if (fnName === "bit_not" && args.length === 1) return mod.i32.xor(args[0]!, mod.i32.const(-1));
                if (fnName === "bit_shl" && args.length === 2) return mod.i32.shl(args[0]!, args[1]!);
                if (fnName === "bit_shr" && args.length === 2) return mod.i32.shr_s(args[0]!, args[1]!);
                if (fnName === "bit_ushr" && args.length === 2) return mod.i32.shr_u(args[0]!, args[1]!);
                if (fnName === "intToFloat" && args.length === 1) return mod.f64.convert_s.i32(args[0]!);
                if (fnName === "sqrt" && args.length === 1) return mod.f64.sqrt(args[0]!);
                if (fnName === "array_length" && args.length === 1) return mod.i32.load(0, 0, args[0]!);
                if (ctx.isLoop && fnName === "floatToInt" && args.length === 1) {
                    return inlineFloatToInt(mod, ctx, args[0]!, expr.sourceId);
                }
                if (
                    ctx.isLoop
                    && fnName === "array_get"
                    && args.length === 2
                    && arrCall?.elemKind !== "i64"
                    && !cc.provenSafeNodes?.has(expr.sourceId)
                ) {
                    return inlineArrayGet(mod, ctx, args[0]!, args[1]!, arrCall?.elemKind ?? "i32", expr.sourceId);
                }
                // Proof-guided bounds-check elimination: inline proven-safe array_get
                // as a direct unchecked load (zero function call, zero bounds branch)
                if (
                    fnName === "array_get"
                    && args.length === 2
                    && cc.provenSafeNodes?.has(expr.sourceId)
                ) {
                    if (arrCall?.elemKind === "f64") {
                        return mod.f64.load(
                            4,
                            0,
                            mod.i32.add(args[0]!, mod.i32.shl(args[1]!, mod.i32.const(3))),
                        );
                    }
                    if (arrCall?.elemKind === "i64") {
                        return i64Load(
                            mod,
                            4,
                            0,
                            mod.i32.add(args[0]!, mod.i32.shl(args[1]!, mod.i32.const(3))),
                        );
                    }
                    return mod.i32.load(
                        4,
                        0,
                        mod.i32.add(args[0]!, mod.i32.shl(args[1]!, mod.i32.const(2))),
                    );
                }
                // Proof-guided bounds-check elimination: inline proven-safe Bytes
                // and String indexed readers as direct unchecked loads (zero function call, zero bounds branch)
                if (args.length === 2 && cc.provenSafeNodes?.has(expr.sourceId)) {
                    if (fnName === "bytes_byte_at" || fnName === "string_byte_at") {
                        return mod.i32.load8_u(
                            4,
                            0,
                            mod.i32.add(args[0]!, args[1]!),
                        );
                    }
                    if (fnName === "bytes_u16_le_at") {
                        return mod.i32.load16_u(
                            4,
                            0,
                            mod.i32.add(args[0]!, args[1]!),
                        );
                    }
                    if (fnName === "bytes_u32_le_at") {
                        return mod.i64.load32_u(
                            4,
                            0,
                            mod.i32.add(args[0]!, args[1]!),
                        );
                    }
                    if (fnName === "bytes_u16_be_at") {
                        const rawLocal = ctx.addLocal(`__bytes_u16be_${expr.sourceId}`, binaryen.i32);
                        return mod.block(null, [
                            mod.local.set(
                                rawLocal,
                                mod.i32.load16_u(4, 0, mod.i32.add(args[0]!, args[1]!)),
                            ),
                            mod.i32.or(
                                mod.i32.shl(
                                    mod.i32.and(mod.local.get(rawLocal, binaryen.i32), mod.i32.const(0xFF)),
                                    mod.i32.const(8),
                                ),
                                mod.i32.shr_u(mod.local.get(rawLocal, binaryen.i32), mod.i32.const(8)),
                            ),
                        ], binaryen.i32);
                    }
                    if (fnName === "bytes_u32_be_at") {
                        const rawLocal = ctx.addLocal(`__bytes_u32be_${expr.sourceId}`, binaryen.i32);
                        const getRaw = () => mod.local.get(rawLocal, binaryen.i32);
                        const swapped = mod.i32.or(
                            mod.i32.or(
                                mod.i32.shl(mod.i32.and(getRaw(), mod.i32.const(0xFF)), mod.i32.const(24)),
                                mod.i32.shl(mod.i32.and(getRaw(), mod.i32.const(0xFF00)), mod.i32.const(8)),
                            ),
                            mod.i32.or(
                                mod.i32.and(mod.i32.shr_u(getRaw(), mod.i32.const(8)), mod.i32.const(0xFF00)),
                                mod.i32.shr_u(getRaw(), mod.i32.const(24)),
                            ),
                        );
                        return mod.block(null, [
                            mod.local.set(
                                rawLocal,
                                mod.i32.load(4, 0, mod.i32.add(args[0]!, args[1]!)),
                            ),
                            mod.i64.extend_u.i32(swapped),
                        ], binaryen.i64);
                    }
                }
            }

            // Prepend dummy __env = 0 for user-defined functions (not builtins)
            const callArgs = isUserFn ? [mod.i32.const(0), ...args] : args;
            return mod.call(callTargetName, callArgs, returnType);
        }

        case "indirect": {
            // Indirect call through closure pair: [table_index, env_ptr]
            const closurePtr = compileIRExpr(expr.fn, cc, ctx);
            const closurePtrLocal = ctx.addLocal(`__call_closure_${expr.sourceId}`, binaryen.i32);

            // Compile arguments — use irExprWasmType instead of inferExprWasmType
            const wasmArgs: binaryen.ExpressionRef[] = [];
            const wasmArgTypes: binaryen.Type[] = [];
            for (const a of expr.args) {
                const argType = irExprWasmType(a);
                wasmArgs.push(compileIRExpr(a, cc, ctx));
                wasmArgTypes.push(argType);
            }

            // WASM type signature: __env (i32) + arg types
            const allParamTypes = [binaryen.i32, ...wasmArgTypes];
            const paramType = binaryen.createType(allParamTypes);
            const resultType = edictTypeToWasm(expr.resolvedType);

            // Load table_index and env_ptr from closure pair
            const tableIdx = mod.i32.load(0, 0, mod.local.get(closurePtrLocal, binaryen.i32));
            const envPtr = mod.i32.load(4, 0, mod.local.get(closurePtrLocal, binaryen.i32));

            return mod.block(null, [
                mod.local.set(closurePtrLocal, closurePtr),
                mod.call_indirect("__fn_table", tableIdx, [envPtr, ...wasmArgs], paramType, resultType),
            ], resultType);
        }
    }
}


// =============================================================================
// Fused N-ary String Concatenation (__string_concat_multi)
// =============================================================================

/**
 * Compile a fused N-ary string concatenation (`__string_concat_multi(p0, ..., pk-1)`)
 * inline with a single `__alloc(4 + totalLen)` call and linear `memory.copy` passes.
 *
 * Preserves exact left-to-right argument evaluation order: all dynamic parts are
 * evaluated into fresh locals before allocating or copying. Constant string literals
 * contribute compile-time lengths and offsets with zero runtime loads; empty string
 * literals skip copying altogether.
 */
function compileStringConcatMulti(
    expr: IRCall,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod, strings } = cc;
    const i32 = binaryen.i32;

    type CompiledPart =
        | { readonly kind: "const"; readonly offset: number; readonly length: number }
        | { readonly kind: "dyn"; readonly ptrLocal: number; readonly lenLocal: number };

    const parts: CompiledPart[] = [];
    const evalStmts: binaryen.ExpressionRef[] = [];
    let constLenSum = 0;

    for (let i = 0; i < expr.args.length; i++) {
        const arg = expr.args[i]!;
        if (arg.kind === "ir_literal" && typeof arg.value === "string") {
            const interned = strings.intern(arg.value);
            if (interned.length > 0) {
                parts.push({ kind: "const", offset: interned.offset, length: interned.length });
                constLenSum += interned.length;
            }
            continue;
        }
        const ptrLocal = ctx.addLocal(`__sc_p${i}_${expr.sourceId}`, i32);
        const lenLocal = ctx.addLocal(`__sc_l${i}_${expr.sourceId}`, i32);
        evalStmts.push(
            mod.local.set(ptrLocal, compileIRExpr(arg, cc, ctx)),
            mod.local.set(lenLocal, mod.i32.load(0, 0, mod.local.get(ptrLocal, i32))),
        );
        parts.push({ kind: "dyn", ptrLocal, lenLocal });
    }

    if (parts.length === 0) {
        const empty = strings.intern("");
        return mod.i32.const(empty.offset);
    }

    // Build totalLen = sum(dyn lengths) + constLenSum
    const dynParts = parts.filter((p): p is Extract<CompiledPart, { kind: "dyn" }> => p.kind === "dyn");
    let totalLenExpr: binaryen.ExpressionRef | undefined;
    for (const dp of dynParts) {
        const lenRef = mod.local.get(dp.lenLocal, i32);
        totalLenExpr = totalLenExpr ? mod.i32.add(totalLenExpr, lenRef) : lenRef;
    }
    if (constLenSum > 0) {
        totalLenExpr = totalLenExpr
            ? mod.i32.add(totalLenExpr, mod.i32.const(constLenSum))
            : mod.i32.const(constLenSum);
    }
    if (!totalLenExpr) {
        totalLenExpr = mod.i32.const(0);
    }

    const totalLenLocal = ctx.addLocal(`__sc_tot_${expr.sourceId}`, i32);
    const outLocal = ctx.addLocal(`__sc_out_${expr.sourceId}`, i32);
    const dstLocal = ctx.addLocal(`__sc_dst_${expr.sourceId}`, i32);

    const stmts: binaryen.ExpressionRef[] = [
        ...evalStmts,
        mod.local.set(totalLenLocal, totalLenExpr),
        mod.local.set(
            outLocal,
            mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(totalLenLocal, i32))], i32),
        ),
        mod.i32.store(0, 0, mod.local.get(outLocal, i32), mod.local.get(totalLenLocal, i32)),
        mod.local.set(dstLocal, mod.i32.add(mod.local.get(outLocal, i32), mod.i32.const(4))),
    ];

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        const isLast = i === parts.length - 1;
        if (part.kind === "const") {
            stmts.push(
                mod.mem.copy(
                    mod.local.get(dstLocal, i32),
                    mod.i32.const(part.offset + 4),
                    mod.i32.const(part.length),
                ),
            );
            if (!isLast) {
                stmts.push(
                    mod.local.set(dstLocal, mod.i32.add(mod.local.get(dstLocal, i32), mod.i32.const(part.length))),
                );
            }
        } else {
            stmts.push(
                mod.mem.copy(
                    mod.local.get(dstLocal, i32),
                    mod.i32.add(mod.local.get(part.ptrLocal, i32), mod.i32.const(4)),
                    mod.local.get(part.lenLocal, i32),
                ),
            );
            if (!isLast) {
                stmts.push(
                    mod.local.set(
                        dstLocal,
                        mod.i32.add(mod.local.get(dstLocal, i32), mod.local.get(part.lenLocal, i32)),
                    ),
                );
            }
        }
    }

    stmts.push(mod.local.get(outLocal, i32));
    return mod.block(null, stmts, i32);
}


// =============================================================================
// Lambda Reference compilation
// =============================================================================

/**
 * Compile an IR lambda reference to a closure pair allocation.
 *
 * The lifted function was already compiled and registered in the function table
 * by the top-level codegen loop (iterating IRModule.functions). This function
 * only needs to:
 * 1. Allocate a closure environment on the heap (if captures exist)
 * 2. Return a closure pair: [table_index, env_ptr]
 *
 * Eliminates `collectFreeVariables()` — captures are pre-computed in IR.
 */
export function compileIRLambdaRef(
    expr: IRLambdaRef,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod } = cc;
    const lambdaName = expr.liftedName;

    // Look up the table index for the lifted function
    const tableIndex = cc.fnTableIndices.get(lambdaName);
    if (tableIndex === undefined) {
        cc.errors.push(wasmValidationError(
            `IR lambda ref '${lambdaName}' not found in function table`,
        ));
        return mod.unreachable();
    }

    // Allocate environment record on the heap (if there are captures)
    let envPtrExpr: binaryen.ExpressionRef;
    if (expr.captures.length > 0) {
        const envSize = expr.captures.length * 8; // 8-byte slots (supports i32 and f64)
        const envPtrLocal = ctx.addLocal(`__env_ptr_${lambdaName}`, binaryen.i32);

        const envStores: binaryen.ExpressionRef[] = [
            // envPtr = __alloc(envSize)
            mod.local.set(envPtrLocal, mod.call("__alloc", [mod.i32.const(envSize)], binaryen.i32)),
        ];

        let offset = 0;
        for (const capture of expr.captures) {
            const wasmType = edictTypeToWasm(capture.resolvedType);
            // Load captured value from enclosing context
            const capturedValue = (() => {
                const local = ctx.getLocal(capture.name);
                if (local) return mod.local.get(local.index, local.type);
                const globalType = cc.constGlobals.get(capture.name);
                if (globalType !== undefined) return mod.global.get(capture.name, globalType);
                return mod.unreachable();
            })();

            if (wasmType === binaryen.f64) {
                envStores.push(
                    mod.f64.store(offset, 0,
                        mod.local.get(envPtrLocal, binaryen.i32),
                        capturedValue,
                    ),
                );
            } else if (wasmType === binaryen.i64) {
                envStores.push(
                    i64Store(mod, offset, 0,
                        mod.local.get(envPtrLocal, binaryen.i32),
                        capturedValue,
                    ),
                );
            } else {
                envStores.push(
                    mod.i32.store(offset, 0,
                        mod.local.get(envPtrLocal, binaryen.i32),
                        capturedValue,
                    ),
                );
            }
            offset += 8;
        }

        envPtrExpr = mod.block(null, [
            ...envStores,
            mod.local.get(envPtrLocal, binaryen.i32),
        ], binaryen.i32);
    } else {
        envPtrExpr = mod.i32.const(0);
    }

    return allocClosurePair(
        mod, ctx,
        mod.i32.const(tableIndex),
        envPtrExpr,
        `ir_${lambdaName}`,
    );
}

// =============================================================================
// Loop Inlining - runtime helpers expanded inside self-tail-call loops
// =============================================================================
// WASM engines choose which calls to inline from call counts seen before a
// function is optimized. A helper on a path that is cold at that moment (for
// example, a branch that the first inputs never take) stays a call for the
// lifetime of the instance. Even a call that never runs is expensive: it
// clobbers every register, so values that live across it spill on the hot path.
// Loop bodies therefore contain no calls to these helpers at all. Outside loops
// the shared helpers keep binaries small.

import * as binaryen from "./wasm-encoder.js";
import type { FunctionContext, TcoAcquire, TcoContext } from "./types.js";

type InlineElemKind = "i32" | "f64";

function elementAddress(
    mod: binaryen.Module,
    array: binaryen.ExpressionRef,
    index: binaryen.ExpressionRef,
    elemKind: InlineElemKind,
): binaryen.ExpressionRef {
    return mod.i32.add(array, mod.i32.shl(index, mod.i32.const(elemKind === "f64" ? 3 : 2)));
}

/**
 * Bounds-checked `array_get`, returning 0 out of bounds like the shared helper.
 */
export function inlineArrayGet(
    mod: binaryen.Module,
    ctx: FunctionContext,
    array: binaryen.ExpressionRef,
    index: binaryen.ExpressionRef,
    elemKind: InlineElemKind,
    key: string,
): binaryen.ExpressionRef {
    const { i32 } = binaryen;
    const type = elemKind === "f64" ? binaryen.f64 : i32;
    const arrayLocal = ctx.addLocal(`__get_arr_${key}`, i32);
    const indexLocal = ctx.addLocal(`__get_idx_${key}`, i32);
    const address = elementAddress(mod, mod.local.get(arrayLocal, i32), mod.local.get(indexLocal, i32), elemKind);
    return mod.block(null, [
        mod.local.set(arrayLocal, array),
        mod.local.set(indexLocal, index),
        mod.if(
            mod.i32.lt_u(mod.local.get(indexLocal, i32), mod.i32.load(0, 0, mod.local.get(arrayLocal, i32))),
            elemKind === "f64" ? mod.f64.load(4, 0, address) : mod.i32.load(4, 0, address),
            elemKind === "f64" ? mod.f64.const(0) : mod.i32.const(0),
        ),
    ], type);
}

/**
 * Store into an array that the loop already owns, bounds-checked unless `proven`. Leaves the array
 * pointer as its value. Callers must branch away first when the array is not owned.
 */
export function inlineOwnedArraySet(
    mod: binaryen.Module,
    ctx: FunctionContext,
    options: {
        arrayLocal: number;
        elemKind: InlineElemKind;
        index: binaryen.ExpressionRef;
        value: binaryen.ExpressionRef;
        proven: boolean;
        key: string;
    },
): binaryen.ExpressionRef {
    const { i32 } = binaryen;
    const { arrayLocal, elemKind, key } = options;
    const type = elemKind === "f64" ? binaryen.f64 : i32;
    const indexLocal = ctx.addLocal(`__set_idx_${key}`, i32);
    const valueLocal = ctx.addLocal(`__set_val_${key}`, type);
    const array = () => mod.local.get(arrayLocal, i32);
    const index = () => mod.local.get(indexLocal, i32);
    const value = () => mod.local.get(valueLocal, type);
    const address = elementAddress(mod, array(), index(), elemKind);
    const store = elemKind === "f64"
        ? mod.f64.store(4, 0, address, value())
        : mod.i32.store(4, 0, address, value());
    return mod.block(null, [
        mod.local.set(indexLocal, options.index),
        mod.local.set(valueLocal, options.value),
        options.proven ? store : mod.if(mod.i32.lt_u(index(), mod.i32.load(0, 0, array())), store),
        array(),
    ], i32);
}

/** Leave the loop to copy the array in `slot` when this iteration would write it without owning it. */
export function leaveToAcquire(
    mod: binaryen.Module,
    acquire: TcoAcquire,
    slot: number,
    ownedLocal: number,
): binaryen.ExpressionRef {
    return mod.if(
        mod.i32.eqz(mod.local.get(ownedLocal, binaryen.i32)),
        mod.block(null, [
            mod.local.set(acquire.slotLocal, mod.i32.const(slot + 1)),
            mod.br(acquire.label),
        ], binaryen.none),
    );
}

/**
 * Wrap a compiled loop so that `leaveToAcquire` lands outside it: copy the requested
 * array, mark it owned, and enter the loop again. The abandoned iteration had no
 * effects (the function is pure and has not written yet), so running it again is safe.
 */
export function wrapWithAcquire(
    mod: binaryen.Module,
    ctx: FunctionContext,
    tco: TcoContext,
    acquire: TcoAcquire,
    loop: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    const { i32 } = binaryen;
    const resultLocal = ctx.addLocal("__tco_result", tco.returnType);
    const copies = [...acquire.helpers].map(([slot, { cowName, elemKind }]) => {
        const paramLocal = tco.paramLocalIndices[slot]!;
        // Index -1 is out of bounds, so the helper copies the array and stores nothing
        const copy = mod.call(cowName, [
            mod.local.get(paramLocal, i32),
            mod.i32.const(-1),
            elemKind === "f64" ? mod.f64.const(0) : mod.i32.const(0),
            mod.i32.const(0),
        ], i32);
        return mod.if(
            mod.i32.eq(mod.local.get(acquire.slotLocal, i32), mod.i32.const(slot + 1)),
            mod.block(null, [
                mod.local.set(paramLocal, copy),
                mod.local.set(tco.ownedParams!.get(slot)!.ownedLocalIdx, mod.i32.const(1)),
            ], binaryen.none),
        );
    });
    return mod.block(null, [
        mod.block("__tco_done", [
            mod.loop("__tco_restart", mod.block(null, [
                mod.block(acquire.label, [
                    mod.local.set(resultLocal, loop),
                    mod.br("__tco_done"),
                ], binaryen.none),
                ...copies,
                mod.br("__tco_restart"),
            ], binaryen.none)),
        ], binaryen.none),
        mod.local.get(resultLocal, tco.returnType),
    ], tco.returnType);
}

/**
 * Exact `floatToInt` (JS `Math.trunc(x) | 0`). `i32.trunc_sat_f64_s` agrees with
 * it for every value that does not saturate, including NaN; only the two saturated
 * results take the exact path, which reduces modulo 2^32 first.
 */
export function inlineFloatToInt(
    mod: binaryen.Module,
    ctx: FunctionContext,
    value: binaryen.ExpressionRef,
    key: string,
): binaryen.ExpressionRef {
    const { i32, f64 } = binaryen;
    const valueLocal = ctx.addLocal(`__fti_val_${key}`, f64);
    const resultLocal = ctx.addLocal(`__fti_res_${key}`, i32);
    return mod.block(null, [
        mod.local.set(valueLocal, value),
        mod.local.set(resultLocal, mod.i32.trunc_s_sat.f64(mod.local.get(valueLocal, f64))),
        // INT_MAX and INT_MIN are adjacent modulo 2^32: result - INT_MAX is 0 or 1 only for them
        mod.if(
            mod.i32.lt_u(
                mod.i32.sub(mod.local.get(resultLocal, i32), mod.i32.const(0x7fffffff)),
                mod.i32.const(2),
            ),
            mod.block(null, [
                mod.local.set(valueLocal, mod.f64.trunc(mod.local.get(valueLocal, f64))),
                mod.local.set(resultLocal, mod.i32.wrap.i64(mod.i64.trunc_s_sat.f64(
                    mod.f64.sub(
                        mod.local.get(valueLocal, f64),
                        mod.f64.mul(
                            mod.f64.trunc(mod.f64.div(mod.local.get(valueLocal, f64), mod.f64.const(4294967296))),
                            mod.f64.const(4294967296),
                        ),
                    ),
                ))),
            ], binaryen.none),
        ),
        mod.local.get(resultLocal, i32),
    ], i32);
}

// =============================================================================
// WASM-Native 64-Bit Scalar Array Builtins (Array<Float> & Array<Int64>)
// =============================================================================
// Zero host imports, matching the growable header and COW reuse semantics of
// wasm-runtime-builtins.ts with 8-byte element slots:
//
//   ptr - 8 : ARRAY_MAGIC  (0x45444152 = "EDAR")
//   ptr - 4 : capacity     (i32, element count >= length)
//   ptr + 0 : length       (i32) <-- array pointer (same as 4-byte arrays!)
//   ptr + 4 : elem0..elem_{len-1} (8 bytes each: f64 or i64, stride = 8)
//
// Total allocation size = 12 + cap * 8. Because [ptr + 0] is identical to
// 4-byte arrays, array_length and array_isEmpty work unchanged.

import * as binaryen from "./wasm-encoder.js";
import type { IRCall, IRExpr } from "../ir/types.js";
import type { TypeExpr } from "../ast/types.js";
import { ARRAY_MAGIC } from "./wasm-runtime-builtins.js";
import { edictTypeToWasm } from "./types.js";

/** Scalar WASM element representation kind for array slots. */
export type ScalarKind = "i32" | "f64" | "i64";

/** Resolved array builtin dispatch metadata shared by codegen and tree-shaking. */
export interface ArrayBuiltinResolution {
    /** Concrete WASM function name to emit/call (e.g., "array_get_f64"). */
    readonly targetName: string;
    /** Optional COW helper name for TCO consuming updates (e.g., "__array_push_f64_cow"). */
    readonly cowName?: string;
    /** Primary element scalar kind of the array argument. */
    readonly elemKind: ScalarKind;
    /** WASM return type of the target function. */
    readonly returnType: binaryen.Type;
    /** Argument index that carries an f64 element value (for i32->f64 coercion if needed). */
    readonly f64ValueArgIndex?: number;
}

// =============================================================================
// i64 Memory Load / Store Helpers (compatible with current & extended encoder)
// =============================================================================

const OP_I64_LOAD = 0x29;
const OP_I64_STORE = 0x37;

interface ModuleWithI64Mem {
    i64: {
        load?: (offset: number, align: number, ptr: binaryen.ExpressionRef) => binaryen.ExpressionRef;
        store?: (
            offset: number,
            align: number,
            ptr: binaryen.ExpressionRef,
            value: binaryen.ExpressionRef,
        ) => binaryen.ExpressionRef;
    };
    addNode?: (node: {
        op: number;
        children: binaryen.ExpressionRef[];
        memOffset?: number;
        memAlign?: number;
    }) => binaryen.ExpressionRef;
}

/**
 * Emit a WASM `i64.load` expression on `mod`.
 * Delegates to `mod.i64.load` when available on the encoder, or emits the
 * `OP.I64_LOAD` (0x29) expression node directly.
 */
export function i64Load(
    mod: binaryen.Module,
    offset: number,
    align: number,
    ptr: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    const m = mod as unknown as ModuleWithI64Mem;
    if (typeof m.i64.load === "function") {
        return m.i64.load(offset, align, ptr);
    }
    return m.addNode!({ op: OP_I64_LOAD, children: [ptr], memOffset: offset, memAlign: align });
}

/**
 * Emit a WASM `i64.store` expression on `mod`.
 * Delegates to `mod.i64.store` when available on the encoder, or emits the
 * `OP.I64_STORE` (0x37) expression node directly.
 */
export function i64Store(
    mod: binaryen.Module,
    offset: number,
    align: number,
    ptr: binaryen.ExpressionRef,
    value: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    const m = mod as unknown as ModuleWithI64Mem;
    if (typeof m.i64.store === "function") {
        return m.i64.store(offset, align, ptr, value);
    }
    return m.addNode!({ op: OP_I64_STORE, children: [ptr, value], memOffset: offset, memAlign: align });
}

// =============================================================================
// Element Kind & Builtin Call Resolution (single source of truth)
// =============================================================================

function unwrapWrapperTypes(type: TypeExpr): TypeExpr {
    let cur = type;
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

/** Map a resolved Edict TypeExpr to its WASM scalar slot kind ("i32" | "f64" | "i64"). */
export function typeExprToScalarKind(type: TypeExpr | undefined): ScalarKind {
    if (!type) return "i32";
    const unwrapped = unwrapWrapperTypes(type);
    const wt = edictTypeToWasm(unwrapped);
    if (wt === binaryen.f64) return "f64";
    if (wt === binaryen.i64) return "i64";
    return "i32";
}

function scalarKindToWasm(kind: ScalarKind): binaryen.Type {
    if (kind === "f64") return binaryen.f64;
    if (kind === "i64") return binaryen.i64;
    return binaryen.i32;
}

function extractArrayElemKind(expr: IRExpr | undefined): ScalarKind | undefined {
    if (!expr) return undefined;
    const rt = unwrapWrapperTypes(expr.resolvedType);
    if (rt.kind !== "array") return undefined;
    const k = typeExprToScalarKind(rt.element);
    // An empty array literal whose element fell back to Int may not know its element type
    if (expr.kind === "ir_array" && expr.elements.length === 0 && k === "i32") {
        return undefined;
    }
    return k;
}

function extractResultArrayElemKind(type: TypeExpr): ScalarKind | undefined {
    const rt = unwrapWrapperTypes(type);
    if (rt.kind !== "array") return undefined;
    return typeExprToScalarKind(rt.element);
}

/**
 * Resolve an IR builtin call on an array to its concrete WASM function name,
 * optional COW helper, element scalar kind, and WASM return type.
 *
 * Returns `undefined` for non-array builtins or calls that do not specialize
 * by element width (such as `array_length` and `array_isEmpty`).
 */
export function resolveArrayBuiltinCall(expr: IRCall): ArrayBuiltinResolution | undefined {
    if (expr.callKind !== "builtin" || expr.fn.kind !== "ir_ident") return undefined;
    const name = expr.fn.name;
    const args = expr.args;

    switch (name) {
        case "array_get": {
            const elemKind = extractArrayElemKind(args[0]) ?? typeExprToScalarKind(expr.resolvedType);
            if (elemKind === "i32") {
                return { targetName: "array_get", elemKind: "i32", returnType: binaryen.i32 };
            }
            return {
                targetName: `array_get_${elemKind}`,
                elemKind,
                returnType: scalarKindToWasm(elemKind),
            };
        }

        case "array_push": {
            const elemKind = extractArrayElemKind(args[0])
                ?? (args[1] ? typeExprToScalarKind(args[1].resolvedType) : undefined)
                ?? extractResultArrayElemKind(expr.resolvedType)
                ?? "i32";
            if (elemKind === "i32") {
                return {
                    targetName: "array_push",
                    cowName: "__array_push_cow",
                    elemKind: "i32",
                    returnType: binaryen.i32,
                };
            }
            return {
                targetName: `array_push_${elemKind}`,
                cowName: `__array_push_${elemKind}_cow`,
                elemKind,
                returnType: binaryen.i32,
                ...(elemKind === "f64" ? { f64ValueArgIndex: 1 } : {}),
            };
        }

        case "array_set": {
            const elemKind = extractArrayElemKind(args[0])
                ?? (args[2] ? typeExprToScalarKind(args[2].resolvedType) : undefined)
                ?? extractResultArrayElemKind(expr.resolvedType)
                ?? "i32";
            if (elemKind === "i32") {
                return {
                    targetName: "array_set",
                    cowName: "__array_set_cow",
                    elemKind: "i32",
                    returnType: binaryen.i32,
                };
            }
            return {
                targetName: `array_set_${elemKind}`,
                cowName: `__array_set_${elemKind}_cow`,
                elemKind,
                returnType: binaryen.i32,
                ...(elemKind === "f64" ? { f64ValueArgIndex: 2 } : {}),
            };
        }

        case "array_pop": {
            const elemKind = extractArrayElemKind(args[0])
                ?? extractResultArrayElemKind(expr.resolvedType)
                ?? "i32";
            if (elemKind === "i32") {
                return {
                    targetName: "array_pop",
                    cowName: "__array_pop_cow",
                    elemKind: "i32",
                    returnType: binaryen.i32,
                };
            }
            return {
                targetName: `array_pop_${elemKind}`,
                cowName: `__array_pop_${elemKind}_cow`,
                elemKind,
                returnType: binaryen.i32,
            };
        }

        case "array_concat": {
            const elemKind = extractArrayElemKind(args[0])
                ?? extractArrayElemKind(args[1])
                ?? extractResultArrayElemKind(expr.resolvedType)
                ?? "i32";
            return {
                targetName: elemKind === "i32" ? "array_concat" : `array_concat_${elemKind}`,
                elemKind,
                returnType: binaryen.i32,
            };
        }

        case "array_slice":
        case "array_reverse":
        case "array_sort":
        case "array_sortBy":
        case "array_filter":
        case "array_find": {
            const elemKind = extractArrayElemKind(args[0])
                ?? extractResultArrayElemKind(expr.resolvedType)
                ?? "i32";
            return {
                targetName: elemKind === "i32" ? name : `${name}_${elemKind}`,
                elemKind,
                returnType: binaryen.i32,
            };
        }

        case "array_contains": {
            const elemKind = extractArrayElemKind(args[0])
                ?? (args[1] ? typeExprToScalarKind(args[1].resolvedType) : undefined)
                ?? "i32";
            return {
                targetName: elemKind === "i32" ? "array_contains" : `array_contains_${elemKind}`,
                elemKind,
                returnType: binaryen.i32,
                ...(elemKind === "f64" ? { f64ValueArgIndex: 1 } : {}),
            };
        }

        case "array_map": {
            const inKind = extractArrayElemKind(args[0]) ?? "i32";
            const cbType = args[1] ? unwrapWrapperTypes(args[1].resolvedType) : undefined;
            const outKind = extractResultArrayElemKind(expr.resolvedType)
                ?? (cbType?.kind === "fn_type" ? typeExprToScalarKind(cbType.returnType) : undefined)
                ?? "i32";
            const targetName = (inKind === "i32" && outKind === "i32")
                ? "array_map"
                : `array_map_${inKind}_${outKind}`;
            return { targetName, elemKind: inKind, returnType: binaryen.i32 };
        }

        case "array_reduce": {
            const elemKind = extractArrayElemKind(args[0]) ?? "i32";
            const accKind = args[1]
                ? typeExprToScalarKind(args[1].resolvedType)
                : typeExprToScalarKind(expr.resolvedType);
            const targetName = (elemKind === "i32" && accKind === "i32")
                ? "array_reduce"
                : `array_reduce_${elemKind}_${accKind}`;
            return {
                targetName,
                elemKind,
                returnType: scalarKindToWasm(accKind),
            };
        }

        default:
            return undefined;
    }
}

// =============================================================================
// Shared Internal 64-Bit Element Helpers
// =============================================================================

type Kind64 = "f64" | "i64";

function elemLoad(
    mod: binaryen.Module,
    kind: ScalarKind,
    offset: number,
    ptr: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    if (kind === "f64") return mod.f64.load(offset, 0, ptr);
    if (kind === "i64") return i64Load(mod, offset, 0, ptr);
    return mod.i32.load(offset, 0, ptr);
}

function elemStore(
    mod: binaryen.Module,
    kind: ScalarKind,
    offset: number,
    ptr: binaryen.ExpressionRef,
    value: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    if (kind === "f64") return mod.f64.store(offset, 0, ptr, value);
    if (kind === "i64") return i64Store(mod, offset, 0, ptr, value);
    return mod.i32.store(offset, 0, ptr, value);
}

function elemZero(mod: binaryen.Module, kind: Kind64): binaryen.ExpressionRef {
    return kind === "f64" ? mod.f64.const(0) : mod.i64.const(0, 0);
}

function elemEq(
    mod: binaryen.Module,
    kind: Kind64,
    a: binaryen.ExpressionRef,
    b: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    return kind === "f64" ? mod.f64.eq(a, b) : mod.i64.eq(a, b);
}

function elemShift(kind: ScalarKind): number {
    return kind === "i32" ? 2 : 3;
}

// =============================================================================
// Parameterized 64-Bit Generators
// =============================================================================

function generateArrayGet64(mod: binaryen.Module, funcName: string, kind: Kind64): void {
    const arrPtr = 0, idx = 1;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);
    const body = mod.if(
        mod.i32.ge_u(
            mod.local.get(idx, i32),
            mod.i32.load(0, 0, mod.local.get(arrPtr, i32)),
        ),
        elemZero(mod, kind),
        elemLoad(
            mod,
            kind,
            4,
            mod.i32.add(
                mod.local.get(arrPtr, i32),
                mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(3)),
            ),
        ),
    );
    mod.addFunction(funcName, binaryen.createType([i32, i32]), elemType, [], body);
}

function generateArrayPushCow64(mod: binaryen.Module, cowName: string, kind: Kind64): void {
    // Params: arrPtr=0 (i32), val=1 (f64|i64), owned=2 (i32)
    // Locals: len=3, cap=4, newCap=5, oldAligned=6, newAligned=7, newBase=8, newPtr=9 (all i32)
    const arrPtr = 0, val = 1, owned = 2;
    const len = 3, cap = 4, newCap = 5, oldAligned = 6, newAligned = 7, newBase = 8, newPtr = 9;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);

    const allocAndCopy = (capExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(newCap, capExpr),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(newCap, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(len, i32), mod.i32.const(3)),
            ),
        ),
        elemStore(
            mod,
            kind,
            4,
            mod.i32.add(mod.local.get(newPtr, i32), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(3))),
            mod.local.get(val, elemType),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    const ownedPath = mod.block(null, [
        mod.local.set(cap, mod.i32.load(0, 0, mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(4)))),
        mod.if(
            mod.i32.lt_s(mod.local.get(len, i32), mod.local.get(cap, i32)),
            // Fast path: len < cap - append in place (0 bytes allocated)
            mod.block(null, [
                elemStore(
                    mod,
                    kind,
                    4,
                    mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(3))),
                    mod.local.get(val, elemType),
                ),
                mod.i32.store(0, 0, mod.local.get(arrPtr, i32), mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))),
                mod.local.get(arrPtr, i32),
            ], i32),
            // Grow path: double capacity, extending in place if at top of __heap_ptr
            mod.block(null, [
                mod.local.set(
                    newCap,
                    mod.if(
                        mod.i32.lt_s(mod.local.get(cap, i32), mod.i32.const(8)),
                        mod.i32.const(8),
                        mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1)),
                    ),
                ),
                mod.local.set(
                    oldAligned,
                    mod.i32.and(
                        mod.i32.add(
                            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(3))),
                            mod.i32.const(7),
                        ),
                        mod.i32.const(-8),
                    ),
                ),
                mod.local.set(
                    newAligned,
                    mod.i32.and(
                        mod.i32.add(
                            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(3))),
                            mod.i32.const(7),
                        ),
                        mod.i32.const(-8),
                    ),
                ),
                mod.if(
                    mod.i32.eq(
                        mod.i32.add(mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(8)), mod.local.get(oldAligned, i32)),
                        mod.global.get("__heap_ptr", i32),
                    ),
                    // Top-of-heap extension: zero copy, zero garbage
                    mod.block(null, [
                        mod.if(
                            mod.i32.gt_s(mod.local.get(newAligned, i32), mod.local.get(oldAligned, i32)),
                            mod.drop(mod.call("__alloc", [
                                mod.i32.sub(mod.local.get(newAligned, i32), mod.local.get(oldAligned, i32)),
                            ], i32)),
                        ),
                        mod.i32.store(0, 0, mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(4)), mod.local.get(newCap, i32)),
                        elemStore(
                            mod,
                            kind,
                            4,
                            mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(3))),
                            mod.local.get(val, elemType),
                        ),
                        mod.i32.store(0, 0, mod.local.get(arrPtr, i32), mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))),
                        mod.local.get(arrPtr, i32),
                    ], i32),
                    allocAndCopy(mod.local.get(newCap, i32)),
                ),
            ], i32),
        ),
    ], i32);

    const sharedCapExpr = mod.if(
        mod.i32.lt_s(mod.i32.add(mod.local.get(len, i32), mod.i32.const(1)), mod.i32.const(8)),
        mod.i32.const(8),
        mod.i32.shl(mod.i32.add(mod.local.get(len, i32), mod.i32.const(1)), mod.i32.const(1)),
    );

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.if(
            mod.local.get(owned, i32),
            mod.if(
                mod.i32.ge_u(
                    mod.local.get(arrPtr, i32),
                    mod.i32.add(mod.global.get("__heap_start", i32), mod.i32.const(8)),
                ),
                mod.if(
                    mod.i32.eq(
                        mod.i32.load(0, 0, mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(8))),
                        mod.i32.const(ARRAY_MAGIC),
                    ),
                    ownedPath,
                    allocAndCopy(sharedCapExpr),
                ),
                allocAndCopy(sharedCapExpr),
            ),
            allocAndCopy(sharedCapExpr),
        ),
    ], i32);

    mod.addFunction(
        cowName,
        binaryen.createType([i32, elemType, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

function generateArrayPush64(mod: binaryen.Module, funcName: string, cowName: string, kind: Kind64): void {
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);
    mod.addFunction(
        funcName,
        binaryen.createType([i32, elemType]),
        i32,
        [],
        mod.call(cowName, [
            mod.local.get(0, i32),
            mod.local.get(1, elemType),
            mod.i32.const(0),
        ], i32),
    );
}

function generateArraySetCow64(mod: binaryen.Module, cowName: string, kind: Kind64): void {
    // Params: arrPtr=0 (i32), idx=1 (i32), val=2 (f64|i64), owned=3 (i32)
    // Locals: len=4, newBase=5, newPtr=6 (all i32)
    const arrPtr = 0, idx = 1, val = 2, owned = 3;
    const len = 4, newBase = 5, newPtr = 6;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);

    const copyAndSet = mod.block(null, [
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(len, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.local.get(len, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(len, i32), mod.i32.const(3)),
            ),
        ),
        mod.if(
            mod.i32.eqz(mod.i32.ge_u(mod.local.get(idx, i32), mod.local.get(len, i32))),
            elemStore(
                mod,
                kind,
                4,
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(3))),
                mod.local.get(val, elemType),
            ),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.if(
            mod.local.get(owned, i32),
            mod.if(
                mod.i32.ge_u(
                    mod.local.get(arrPtr, i32),
                    mod.i32.add(mod.global.get("__heap_start", i32), mod.i32.const(8)),
                ),
                mod.if(
                    mod.i32.eq(
                        mod.i32.load(0, 0, mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(8))),
                        mod.i32.const(ARRAY_MAGIC),
                    ),
                    mod.block(null, [
                        mod.if(
                            mod.i32.eqz(mod.i32.ge_u(mod.local.get(idx, i32), mod.local.get(len, i32))),
                            elemStore(
                                mod,
                                kind,
                                4,
                                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(3))),
                                mod.local.get(val, elemType),
                            ),
                        ),
                        mod.local.get(arrPtr, i32),
                    ], i32),
                    copyAndSet,
                ),
                copyAndSet,
            ),
            copyAndSet,
        ),
    ], i32);

    mod.addFunction(
        cowName,
        binaryen.createType([i32, i32, elemType, i32]),
        i32,
        [i32, i32, i32],
        body,
    );
}

function generateArraySet64(mod: binaryen.Module, funcName: string, cowName: string, kind: Kind64): void {
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);
    mod.addFunction(
        funcName,
        binaryen.createType([i32, i32, elemType]),
        i32,
        [],
        mod.call(cowName, [
            mod.local.get(0, i32),
            mod.local.get(1, i32),
            mod.local.get(2, elemType),
            mod.i32.const(0),
        ], i32),
    );
}

function generateArrayPopCow64(mod: binaryen.Module, cowName: string): void {
    // Params: arrPtr=0, owned=1; Locals: len=2, newLen=3, newBase=4, newPtr=5
    const arrPtr = 0, owned = 1, len = 2, newLen = 3, newBase = 4, newPtr = 5;
    const i32 = binaryen.i32;

    const copyPop = mod.block(null, [
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(newLen, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.local.get(newLen, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(newLen, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(3)),
            ),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(
            newLen,
            mod.if(
                mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
                mod.i32.sub(mod.local.get(len, i32), mod.i32.const(1)),
                mod.i32.const(0),
            ),
        ),
        mod.if(
            mod.local.get(owned, i32),
            mod.if(
                mod.i32.ge_u(
                    mod.local.get(arrPtr, i32),
                    mod.i32.add(mod.global.get("__heap_start", i32), mod.i32.const(8)),
                ),
                mod.if(
                    mod.i32.eq(
                        mod.i32.load(0, 0, mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(8))),
                        mod.i32.const(ARRAY_MAGIC),
                    ),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(arrPtr, i32), mod.local.get(newLen, i32)),
                        mod.local.get(arrPtr, i32),
                    ], i32),
                    copyPop,
                ),
                copyPop,
            ),
            copyPop,
        ),
    ], i32);

    mod.addFunction(cowName, binaryen.createType([i32, i32]), i32, [i32, i32, i32, i32], body);
}

function generateArrayPop64(mod: binaryen.Module, funcName: string, cowName: string): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        funcName,
        binaryen.createType([i32]),
        i32,
        [],
        mod.call(cowName, [mod.local.get(0, i32), mod.i32.const(0)], i32),
    );
}

function generateArrayConcat64(mod: binaryen.Module, funcName: string): void {
    // Params: aPtr=0, bPtr=1; Locals: aLen=2, bLen=3, total=4, newBase=5, newPtr=6
    const aPtr = 0, bPtr = 1, aLen = 2, bLen = 3, total = 4, newBase = 5, newPtr = 6;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(aLen, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
        mod.local.set(bLen, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(total, mod.i32.add(mod.local.get(aLen, i32), mod.local.get(bLen, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(total, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(total, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.local.get(total, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(aLen, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                mod.i32.add(mod.local.get(aPtr, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(aLen, i32), mod.i32.const(3)),
            ),
        ),
        mod.if(
            mod.i32.gt_s(mod.local.get(bLen, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(
                    mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                    mod.i32.shl(mod.local.get(aLen, i32), mod.i32.const(3)),
                ),
                mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(bLen, i32), mod.i32.const(3)),
            ),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    mod.addFunction(funcName, binaryen.createType([i32, i32]), i32, [i32, i32, i32, i32, i32], body);
}

function generateArraySlice64(mod: binaryen.Module, funcName: string): void {
    // Params: arrPtr=0, start=1, end=2; Locals: len=3, s=4, e=5, newLen=6, newBase=7, newPtr=8
    const arrPtr = 0, start = 1, end = 2, len = 3, s = 4, e = 5, newLen = 6, newBase = 7, newPtr = 8;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(
            s,
            mod.if(
                mod.i32.lt_s(mod.local.get(start, i32), mod.i32.const(0)),
                mod.i32.const(0),
                mod.if(
                    mod.i32.gt_s(mod.local.get(start, i32), mod.local.get(len, i32)),
                    mod.local.get(len, i32),
                    mod.local.get(start, i32),
                ),
            ),
        ),
        mod.local.set(
            e,
            mod.if(
                mod.i32.lt_s(mod.local.get(end, i32), mod.local.get(s, i32)),
                mod.local.get(s, i32),
                mod.if(
                    mod.i32.gt_s(mod.local.get(end, i32), mod.local.get(len, i32)),
                    mod.local.get(len, i32),
                    mod.local.get(end, i32),
                ),
            ),
        ),
        mod.local.set(newLen, mod.i32.sub(mod.local.get(e, i32), mod.local.get(s, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(newLen, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.local.get(newLen, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(newLen, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                mod.i32.add(
                    mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.const(4)),
                    mod.i32.shl(mod.local.get(s, i32), mod.i32.const(3)),
                ),
                mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(3)),
            ),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    mod.addFunction(funcName, binaryen.createType([i32, i32, i32]), i32, [i32, i32, i32, i32, i32, i32], body);
}

function generateArrayReverse64(mod: binaryen.Module, funcName: string, kind: Kind64): void {
    // Params: arrPtr=0; Locals: len=1, newBase=2, newPtr=3, i=4
    const arrPtr = 0, len = 1, newBase = 2, newPtr = 3, i = 4;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(len, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.local.get(len, i32)),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.loop("__ar64_loop", mod.block(null, [
                elemStore(
                    mod,
                    kind,
                    4,
                    mod.i32.add(mod.local.get(newPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(3))),
                    elemLoad(
                        mod,
                        kind,
                        4,
                        mod.i32.add(
                            mod.local.get(arrPtr, i32),
                            mod.i32.shl(
                                mod.i32.sub(
                                    mod.i32.sub(mod.local.get(len, i32), mod.i32.const(1)),
                                    mod.local.get(i, i32),
                                ),
                                mod.i32.const(3),
                            ),
                        ),
                    ),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__ar64_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
            ], binaryen.none)),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    mod.addFunction(funcName, binaryen.createType([i32]), i32, [i32, i32, i32, i32], body);
}

function generateArrayContains64(mod: binaryen.Module, funcName: string, kind: Kind64): void {
    // Params: arrPtr=0 (i32), val=1 (f64|i64); Locals: len=2, i=3, found=4 (all i32)
    const arrPtr = 0, val = 1, len = 2, i = 3, found = 4;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);

    const search = mod.block("__ac64_done", [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(found, mod.i32.const(0)),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.loop("__ac64_loop", mod.block(null, [
                mod.if(
                    elemEq(
                        mod,
                        kind,
                        elemLoad(
                            mod,
                            kind,
                            4,
                            mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(3))),
                        ),
                        mod.local.get(val, elemType),
                    ),
                    mod.block(null, [
                        mod.local.set(found, mod.i32.const(1)),
                        mod.br("__ac64_done"),
                    ], binaryen.none),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__ac64_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
            ], binaryen.none)),
        ),
    ], binaryen.none);

    mod.addFunction(
        funcName,
        binaryen.createType([i32, elemType]),
        i32,
        [i32, i32, i32],
        mod.block(null, [search, mod.local.get(found, i32)], i32),
    );
}

function generateArraySortImpl64(mod: binaryen.Module, funcName: string, kind: Kind64): void {
    // Params: arrPtr=0 (i32), closurePtr=1 (i32)
    // Locals: length=2, tableIdx=3, envPtr=4, newBase=5, resultPtr=6, i=7, j=8 (all i32), key=9 (f64|i64)
    const arrPtr = 0, closurePtr = 1, length = 2, tableIdx = 3, envPtr = 4,
        newBase = 5, resultPtr = 6, i = 7, j = 8, key = 9;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);
    const callbackParamType = binaryen.createType([i32, elemType, elemType]);

    const loadResult = (idxLocal: number): binaryen.ExpressionRef =>
        elemLoad(
            mod,
            kind,
            4,
            mod.i32.add(
                mod.local.get(resultPtr, i32),
                mod.i32.shl(mod.local.get(idxLocal, i32), mod.i32.const(3)),
            ),
        );

    const storeResultExpr = (idxExpr: binaryen.ExpressionRef, value: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        elemStore(
            mod,
            kind,
            4,
            mod.i32.add(mod.local.get(resultPtr, i32), mod.i32.shl(idxExpr, mod.i32.const(3))),
            value,
        );

    const body = mod.block(null, [
        mod.local.set(length, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(tableIdx, mod.i32.load(0, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(envPtr, mod.i32.load(4, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(length, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(length, i32)),
        mod.local.set(resultPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(resultPtr, i32), mod.local.get(length, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(length, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(resultPtr, i32), mod.i32.const(4)),
                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(length, i32), mod.i32.const(3)),
            ),
        ),
        // Stable insertion sort: for i = 1 to length - 1
        mod.if(
            mod.i32.gt_s(mod.local.get(length, i32), mod.i32.const(1)),
            mod.block(null, [
                mod.local.set(i, mod.i32.const(1)),
                mod.loop("sort64_outer", mod.block(null, [
                    mod.local.set(key, loadResult(i)),
                    mod.local.set(j, mod.i32.sub(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.block("shift64_break", [
                        mod.loop("shift64_loop", mod.block(null, [
                            mod.br("shift64_break", mod.i32.lt_s(mod.local.get(j, i32), mod.i32.const(0))),
                            mod.br("shift64_break", mod.i32.le_s(
                                mod.call_indirect(
                                    "__fn_table",
                                    mod.local.get(tableIdx, i32),
                                    [
                                        mod.local.get(envPtr, i32),
                                        loadResult(j),
                                        mod.local.get(key, elemType),
                                    ],
                                    callbackParamType,
                                    i32,
                                ),
                                mod.i32.const(0),
                            )),
                            storeResultExpr(
                                mod.i32.add(mod.local.get(j, i32), mod.i32.const(1)),
                                loadResult(j),
                            ),
                            mod.local.set(j, mod.i32.sub(mod.local.get(j, i32), mod.i32.const(1))),
                            mod.br("shift64_loop"),
                        ], binaryen.none)),
                    ], binaryen.none),
                    storeResultExpr(
                        mod.i32.add(mod.local.get(j, i32), mod.i32.const(1)),
                        mod.local.get(key, elemType),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("sort64_outer", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(length, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ),
        mod.local.get(resultPtr, i32),
    ], i32);

    mod.addFunction(
        funcName,
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, elemType],
        body,
    );
}

function generateArrayFilter64(mod: binaryen.Module, funcName: string, kind: Kind64): void {
    // Params: arrPtr=0, closurePtr=1
    // Locals: length=2, tableIdx=3, envPtr=4, newBase=5, resultPtr=6, idx=7, count=8 (i32), elem=9 (f64|i64)
    const arrPtr = 0, closurePtr = 1, length = 2, tableIdx = 3, envPtr = 4,
        newBase = 5, resultPtr = 6, idx = 7, count = 8, elem = 9;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);
    const callbackParamType = binaryen.createType([i32, elemType]);

    const body = mod.block(null, [
        mod.local.set(length, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(tableIdx, mod.i32.load(0, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(envPtr, mod.i32.load(4, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(length, i32), mod.i32.const(3))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(length, i32)),
        mod.local.set(resultPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.local.set(count, mod.i32.const(0)),
        mod.local.set(idx, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(length, i32), mod.i32.const(0)),
            mod.loop("filter64_loop", mod.block(null, [
                mod.local.set(
                    elem,
                    elemLoad(
                        mod,
                        kind,
                        4,
                        mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(3))),
                    ),
                ),
                mod.if(
                    mod.call_indirect(
                        "__fn_table",
                        mod.local.get(tableIdx, i32),
                        [mod.local.get(envPtr, i32), mod.local.get(elem, elemType)],
                        callbackParamType,
                        i32,
                    ),
                    mod.block(null, [
                        elemStore(
                            mod,
                            kind,
                            4,
                            mod.i32.add(mod.local.get(resultPtr, i32), mod.i32.shl(mod.local.get(count, i32), mod.i32.const(3))),
                            mod.local.get(elem, elemType),
                        ),
                        mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                    ], binaryen.none),
                ),
                mod.local.set(idx, mod.i32.add(mod.local.get(idx, i32), mod.i32.const(1))),
                mod.br("filter64_loop", mod.i32.lt_s(mod.local.get(idx, i32), mod.local.get(length, i32))),
            ], binaryen.none)),
        ),
        mod.i32.store(0, 0, mod.local.get(resultPtr, i32), mod.local.get(count, i32)),
        mod.local.get(resultPtr, i32),
    ], i32);

    mod.addFunction(
        funcName,
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, elemType],
        body,
    );
}

function generateArrayFind64(mod: binaryen.Module, funcName: string, kind: Kind64): void {
    // Params: arrPtr=0, closurePtr=1
    // Locals: length=2, tableIdx=3, envPtr=4, idx=5, resultPtr=6 (i32), elem=7 (f64|i64)
    const arrPtr = 0, closurePtr = 1, length = 2, tableIdx = 3, envPtr = 4, idx = 5, resultPtr = 6, elem = 7;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(kind);
    const callbackParamType = binaryen.createType([i32, elemType]);

    const body = mod.block(null, [
        mod.local.set(length, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(tableIdx, mod.i32.load(0, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(envPtr, mod.i32.load(4, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(idx, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(length, i32), mod.i32.const(0)),
            mod.block("find64_block", [
                mod.loop("find64_loop", mod.block(null, [
                    mod.local.set(
                        elem,
                        elemLoad(
                            mod,
                            kind,
                            4,
                            mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(3))),
                        ),
                    ),
                    mod.if(
                        mod.call_indirect(
                            "__fn_table",
                            mod.local.get(tableIdx, i32),
                            [mod.local.get(envPtr, i32), mod.local.get(elem, elemType)],
                            callbackParamType,
                            i32,
                        ),
                        mod.block(null, [
                            mod.local.set(resultPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                            mod.i32.store(0, 0, mod.local.get(resultPtr, i32), mod.i32.const(1)),
                            elemStore(mod, kind, 8, mod.local.get(resultPtr, i32), mod.local.get(elem, elemType)),
                            mod.br("find64_block"),
                        ], binaryen.none),
                    ),
                    mod.local.set(idx, mod.i32.add(mod.local.get(idx, i32), mod.i32.const(1))),
                    mod.br("find64_loop", mod.i32.lt_s(mod.local.get(idx, i32), mod.local.get(length, i32))),
                ], binaryen.none)),
                mod.local.set(resultPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resultPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resultPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resultPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resultPtr, i32),
    ], i32);

    mod.addFunction(
        funcName,
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, elemType],
        body,
    );
}

/**
 * Generate a typed `array_map_<in>_<out>(arrPtr: i32, closurePtr: i32) -> i32`
 * supporting arbitrary combinations of `i32`, `f64`, and `i64` input/output elements.
 */
export function generateArrayMapTyped(
    mod: binaryen.Module,
    funcName: string,
    inKind: ScalarKind,
    outKind: ScalarKind,
): void {
    // Params: arrPtr=0, closurePtr=1
    // Locals: length=2, tableIdx=3, envPtr=4, newBase=5, resultPtr=6, idx=7
    const arrPtr = 0, closurePtr = 1, length = 2, tableIdx = 3, envPtr = 4, newBase = 5, resultPtr = 6, idx = 7;
    const i32 = binaryen.i32;
    const inType = scalarKindToWasm(inKind);
    const outType = scalarKindToWasm(outKind);
    const inShift = elemShift(inKind);
    const outShift = elemShift(outKind);
    const callbackParamType = binaryen.createType([i32, inType]);

    const body = mod.block(null, [
        mod.local.set(length, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(tableIdx, mod.i32.load(0, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(envPtr, mod.i32.load(4, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(length, i32), mod.i32.const(outShift))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(length, i32)),
        mod.local.set(resultPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(resultPtr, i32), mod.local.get(length, i32)),
        mod.local.set(idx, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(length, i32), mod.i32.const(0)),
            mod.loop("map_typed_loop", mod.block(null, [
                elemStore(
                    mod,
                    outKind,
                    4,
                    mod.i32.add(mod.local.get(resultPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(outShift))),
                    mod.call_indirect(
                        "__fn_table",
                        mod.local.get(tableIdx, i32),
                        [
                            mod.local.get(envPtr, i32),
                            elemLoad(
                                mod,
                                inKind,
                                4,
                                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(inShift))),
                            ),
                        ],
                        callbackParamType,
                        outType,
                    ),
                ),
                mod.local.set(idx, mod.i32.add(mod.local.get(idx, i32), mod.i32.const(1))),
                mod.br("map_typed_loop", mod.i32.lt_s(mod.local.get(idx, i32), mod.local.get(length, i32))),
            ], binaryen.none)),
        ),
        mod.local.get(resultPtr, i32),
    ], i32);

    mod.addFunction(
        funcName,
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * Generate a typed `array_reduce_<elem>_<acc>(arrPtr: i32, init: accType, closurePtr: i32) -> accType`
 * supporting arbitrary combinations of `i32`, `f64`, and `i64` elements and accumulators.
 */
export function generateArrayReduceTyped(
    mod: binaryen.Module,
    funcName: string,
    elemKind: ScalarKind,
    accKind: ScalarKind,
): void {
    // Params: arrPtr=0 (i32), init=1 (accType), closurePtr=2 (i32)
    // Locals: length=3, tableIdx=4, envPtr=5, idx=6 (i32), acc=7 (accType)
    const arrPtr = 0, init = 1, closurePtr = 2, length = 3, tableIdx = 4, envPtr = 5, idx = 6, acc = 7;
    const i32 = binaryen.i32;
    const elemType = scalarKindToWasm(elemKind);
    const accType = scalarKindToWasm(accKind);
    const shift = elemShift(elemKind);
    const callbackParamType = binaryen.createType([i32, accType, elemType]);

    const body = mod.block(null, [
        mod.local.set(length, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(tableIdx, mod.i32.load(0, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(envPtr, mod.i32.load(4, 0, mod.local.get(closurePtr, i32))),
        mod.local.set(acc, mod.local.get(init, accType)),
        mod.local.set(idx, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(length, i32), mod.i32.const(0)),
            mod.loop("reduce_typed_loop", mod.block(null, [
                mod.local.set(acc, mod.call_indirect(
                    "__fn_table",
                    mod.local.get(tableIdx, i32),
                    [
                        mod.local.get(envPtr, i32),
                        mod.local.get(acc, accType),
                        elemLoad(
                            mod,
                            elemKind,
                            4,
                            mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(shift))),
                        ),
                    ],
                    callbackParamType,
                    accType,
                )),
                mod.local.set(idx, mod.i32.add(mod.local.get(idx, i32), mod.i32.const(1))),
                mod.br("reduce_typed_loop", mod.i32.lt_s(mod.local.get(idx, i32), mod.local.get(length, i32))),
            ], binaryen.none)),
        ),
        mod.local.get(acc, accType),
    ], accType);

    mod.addFunction(
        funcName,
        binaryen.createType([i32, accType, i32]),
        accType,
        [i32, i32, i32, i32, accType],
        body,
    );
}

// =============================================================================
// Public Float (f64) Array Builtin Generators
// =============================================================================

/** Generate `array_get_f64(arrPtr: i32, idx: i32) -> f64`. Returns 0.0 on out-of-bounds. */
export function generateArrayGetF64(mod: binaryen.Module): void {
    generateArrayGet64(mod, "array_get_f64", "f64");
}

/** Generate `__array_push_f64_cow(arrPtr: i32, val: f64, owned: i32) -> i32`. */
export function generateArrayPushF64Cow(mod: binaryen.Module): void {
    generateArrayPushCow64(mod, "__array_push_f64_cow", "f64");
}

/** Generate `array_push_f64(arrPtr: i32, val: f64) -> i32`. */
export function generateArrayPushF64(mod: binaryen.Module): void {
    generateArrayPush64(mod, "array_push_f64", "__array_push_f64_cow", "f64");
}

/** Generate `__array_set_f64_cow(arrPtr: i32, idx: i32, val: f64, owned: i32) -> i32`. */
export function generateArraySetF64Cow(mod: binaryen.Module): void {
    generateArraySetCow64(mod, "__array_set_f64_cow", "f64");
}

/** Generate `array_set_f64(arrPtr: i32, idx: i32, val: f64) -> i32`. */
export function generateArraySetF64(mod: binaryen.Module): void {
    generateArraySet64(mod, "array_set_f64", "__array_set_f64_cow", "f64");
}

/** Generate `__array_pop_f64_cow(arrPtr: i32, owned: i32) -> i32`. */
export function generateArrayPopF64Cow(mod: binaryen.Module): void {
    generateArrayPopCow64(mod, "__array_pop_f64_cow");
}

/** Generate `array_pop_f64(arrPtr: i32) -> i32`. */
export function generateArrayPopF64(mod: binaryen.Module): void {
    generateArrayPop64(mod, "array_pop_f64", "__array_pop_f64_cow");
}

/** Generate `array_concat_f64(aPtr: i32, bPtr: i32) -> i32`. */
export function generateArrayConcatF64(mod: binaryen.Module): void {
    generateArrayConcat64(mod, "array_concat_f64");
}

/** Generate `array_slice_f64(arrPtr: i32, start: i32, end: i32) -> i32`. */
export function generateArraySliceF64(mod: binaryen.Module): void {
    generateArraySlice64(mod, "array_slice_f64");
}

/** Generate `array_reverse_f64(arrPtr: i32) -> i32`. */
export function generateArrayReverseF64(mod: binaryen.Module): void {
    generateArrayReverse64(mod, "array_reverse_f64", "f64");
}

/** Generate `array_contains_f64(arrPtr: i32, val: f64) -> i32`. */
export function generateArrayContainsF64(mod: binaryen.Module): void {
    generateArrayContains64(mod, "array_contains_f64", "f64");
}

/** Generate `array_sort_f64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArraySortF64(mod: binaryen.Module): void {
    generateArraySortImpl64(mod, "array_sort_f64", "f64");
}

/** Generate `array_sortBy_f64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArraySortByF64(mod: binaryen.Module): void {
    generateArraySortImpl64(mod, "array_sortBy_f64", "f64");
}

/** Generate `array_filter_f64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArrayFilterF64(mod: binaryen.Module): void {
    generateArrayFilter64(mod, "array_filter_f64", "f64");
}

/** Generate `array_find_f64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArrayFindF64(mod: binaryen.Module): void {
    generateArrayFind64(mod, "array_find_f64", "f64");
}

// =============================================================================
// Public Int64 (i64) Array Builtin Generators
// =============================================================================

/** Generate `array_get_i64(arrPtr: i32, idx: i32) -> i64`. Returns 0n on out-of-bounds. */
export function generateArrayGetI64(mod: binaryen.Module): void {
    generateArrayGet64(mod, "array_get_i64", "i64");
}

/** Generate `__array_push_i64_cow(arrPtr: i32, val: i64, owned: i32) -> i32`. */
export function generateArrayPushI64Cow(mod: binaryen.Module): void {
    generateArrayPushCow64(mod, "__array_push_i64_cow", "i64");
}

/** Generate `array_push_i64(arrPtr: i32, val: i64) -> i32`. */
export function generateArrayPushI64(mod: binaryen.Module): void {
    generateArrayPush64(mod, "array_push_i64", "__array_push_i64_cow", "i64");
}

/** Generate `__array_set_i64_cow(arrPtr: i32, idx: i32, val: i64, owned: i32) -> i32`. */
export function generateArraySetI64Cow(mod: binaryen.Module): void {
    generateArraySetCow64(mod, "__array_set_i64_cow", "i64");
}

/** Generate `array_set_i64(arrPtr: i32, idx: i32, val: i64) -> i32`. */
export function generateArraySetI64(mod: binaryen.Module): void {
    generateArraySet64(mod, "array_set_i64", "__array_set_i64_cow", "i64");
}

/** Generate `__array_pop_i64_cow(arrPtr: i32, owned: i32) -> i32`. */
export function generateArrayPopI64Cow(mod: binaryen.Module): void {
    generateArrayPopCow64(mod, "__array_pop_i64_cow");
}

/** Generate `array_pop_i64(arrPtr: i32) -> i32`. */
export function generateArrayPopI64(mod: binaryen.Module): void {
    generateArrayPop64(mod, "array_pop_i64", "__array_pop_i64_cow");
}

/** Generate `array_concat_i64(aPtr: i32, bPtr: i32) -> i32`. */
export function generateArrayConcatI64(mod: binaryen.Module): void {
    generateArrayConcat64(mod, "array_concat_i64");
}

/** Generate `array_slice_i64(arrPtr: i32, start: i32, end: i32) -> i32`. */
export function generateArraySliceI64(mod: binaryen.Module): void {
    generateArraySlice64(mod, "array_slice_i64");
}

/** Generate `array_reverse_i64(arrPtr: i32) -> i32`. */
export function generateArrayReverseI64(mod: binaryen.Module): void {
    generateArrayReverse64(mod, "array_reverse_i64", "i64");
}

/** Generate `array_contains_i64(arrPtr: i32, val: i64) -> i32`. */
export function generateArrayContainsI64(mod: binaryen.Module): void {
    generateArrayContains64(mod, "array_contains_i64", "i64");
}

/** Generate `array_sort_i64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArraySortI64(mod: binaryen.Module): void {
    generateArraySortImpl64(mod, "array_sort_i64", "i64");
}

/** Generate `array_sortBy_i64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArraySortByI64(mod: binaryen.Module): void {
    generateArraySortImpl64(mod, "array_sortBy_i64", "i64");
}

/** Generate `array_filter_i64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArrayFilterI64(mod: binaryen.Module): void {
    generateArrayFilter64(mod, "array_filter_i64", "i64");
}

/** Generate `array_find_i64(arrPtr: i32, closurePtr: i32) -> i32`. */
export function generateArrayFindI64(mod: binaryen.Module): void {
    generateArrayFind64(mod, "array_find_i64", "i64");
}

// =============================================================================
// Tree-Shaken Emission Entry Point
// =============================================================================

const STATIC_ARRAY64_GENERATORS: ReadonlyArray<readonly [string, (mod: binaryen.Module) => void]> = [
    ["array_get_f64", generateArrayGetF64],
    ["array_push_f64", generateArrayPushF64],
    ["array_set_f64", generateArraySetF64],
    ["array_pop_f64", generateArrayPopF64],
    ["array_concat_f64", generateArrayConcatF64],
    ["array_slice_f64", generateArraySliceF64],
    ["array_reverse_f64", generateArrayReverseF64],
    ["array_contains_f64", generateArrayContainsF64],
    ["array_sort_f64", generateArraySortF64],
    ["array_sortBy_f64", generateArraySortByF64],
    ["array_filter_f64", generateArrayFilterF64],
    ["array_find_f64", generateArrayFindF64],
    ["array_get_i64", generateArrayGetI64],
    ["array_push_i64", generateArrayPushI64],
    ["array_set_i64", generateArraySetI64],
    ["array_pop_i64", generateArrayPopI64],
    ["array_concat_i64", generateArrayConcatI64],
    ["array_slice_i64", generateArraySliceI64],
    ["array_reverse_i64", generateArrayReverseI64],
    ["array_contains_i64", generateArrayContainsI64],
    ["array_sort_i64", generateArraySortI64],
    ["array_sortBy_i64", generateArraySortByI64],
    ["array_filter_i64", generateArrayFilterI64],
    ["array_find_i64", generateArrayFindI64],
];

const SCALAR_KINDS: readonly ScalarKind[] = ["i32", "f64", "i64"];

/**
 * Emit all referenced 64-bit array WASM-native builtins (and their COW helpers)
 * into `mod`. Unused helpers are omitted so compiled WASM binaries stay minimal.
 */
export function generateWasmArray64Builtins(
    mod: binaryen.Module,
    usedBuiltins: ReadonlySet<string>,
): void {
    const need = (name: string): boolean => usedBuiltins.has(name);

    // COW helpers (emitted whenever either the public wrapper or COW helper is used)
    if (need("array_push_f64") || need("__array_push_f64_cow")) generateArrayPushF64Cow(mod);
    if (need("array_set_f64") || need("__array_set_f64_cow")) generateArraySetF64Cow(mod);
    if (need("array_pop_f64") || need("__array_pop_f64_cow")) generateArrayPopF64Cow(mod);

    if (need("array_push_i64") || need("__array_push_i64_cow")) generateArrayPushI64Cow(mod);
    if (need("array_set_i64") || need("__array_set_i64_cow")) generateArraySetI64Cow(mod);
    if (need("array_pop_i64") || need("__array_pop_i64_cow")) generateArrayPopI64Cow(mod);

    // Core & HOF 64-bit array builtins
    for (const [name, gen] of STATIC_ARRAY64_GENERATORS) {
        if (need(name)) gen(mod);
    }

    // Typed array_map_<in>_<out> and array_reduce_<elem>_<acc> variants (non-(i32,i32))
    for (const k1 of SCALAR_KINDS) {
        for (const k2 of SCALAR_KINDS) {
            if (k1 === "i32" && k2 === "i32") continue;
            const mapName = `array_map_${k1}_${k2}`;
            if (need(mapName)) generateArrayMapTyped(mod, mapName, k1, k2);
            const reduceName = `array_reduce_${k1}_${k2}`;
            if (need(reduceName)) generateArrayReduceTyped(mod, reduceName, k1, k2);
        }
    }
}

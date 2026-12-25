// =============================================================================
// IR Data structure expression compilers — record, tuple, enum, access, array,
// string interpolation
// =============================================================================
// The IR counterpart to compile-data.ts. Key differences:
//
// - compileIRAccess: uses expr.targetTypeName (pre-resolved from IR) instead
//   of the 20-line edictTypeName probe chain.
//
// - compileIRTuple: uses irExprWasmType instead of inferExprWasmType for
//   element store dispatch.
//
// - compileIRStringInterp: reads coercionBuiltin from IRStringInterpPart
//   instead of looking up stringInterpCoercions Map at runtime.

import * as binaryen from "./wasm-encoder.js";
import type {
    IRRecordExpr,
    IRTuple,
    IREnumConstructor,
    IRAccess,
    IRArray,
    IRStringInterp,
} from "../ir/types.js";
import { wasmValidationError } from "../errors/structured-errors.js";
import {
    type CompilationContext,
    FunctionContext,
    edictTypeToWasm,
} from "./types.js";
import { compileIRExpr, irExprWasmType } from "./compile-ir-expr.js";
import { ARRAY_MAGIC } from "./wasm-runtime-builtins.js";
import { i64Load, i64Store, typeExprToScalarKind } from "./wasm-array64-builtins.js";


// =============================================================================
// Record construction
// =============================================================================

export function compileIRRecord(
    expr: IRRecordExpr,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod, errors } = cc;
    const layout = cc.recordLayouts.get(expr.name);
    if (!layout) {
        errors.push(wasmValidationError(`unknown record type: ${expr.name}`));
        return mod.unreachable();
    }

    // Allocate heap space via __alloc (8-byte aligned, grows memory as needed)
    const ptrIndex = ctx.addLocal(`__record_ptr_${expr.sourceId}`, binaryen.i32);

    const setPtr = mod.local.set(
        ptrIndex,
        mod.call("__alloc", [mod.i32.const(layout.totalSize)], binaryen.i32),
    );

    // Store each field at its layout offset
    const stores: binaryen.ExpressionRef[] = [];
    for (const fieldInit of expr.fields) {
        const fieldLayout = layout.fields.find(f => f.name === fieldInit.name);
        if (!fieldLayout) {
            errors.push(wasmValidationError(`unknown field '${fieldInit.name}' on record '${expr.name}'`));
            continue;
        }

        const valueExpr = compileIRExpr(fieldInit.value, cc, ctx);
        if (fieldLayout.wasmType === binaryen.f64) {
            stores.push(mod.f64.store(fieldLayout.offset, 0,
                mod.local.get(ptrIndex, binaryen.i32), valueExpr));
        } else if (fieldLayout.wasmType === binaryen.i64) {
            stores.push(i64Store(mod, fieldLayout.offset, 0,
                mod.local.get(ptrIndex, binaryen.i32), valueExpr));
        } else {
            stores.push(mod.i32.store(fieldLayout.offset, 0,
                mod.local.get(ptrIndex, binaryen.i32), valueExpr));
        }
    }

    return mod.block(null, [
        setPtr, ...stores,
        mod.local.get(ptrIndex, binaryen.i32),
    ], binaryen.i32);
}


// =============================================================================
// Tuple construction
// =============================================================================

export function compileIRTuple(
    expr: IRTuple,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod } = cc;
    const totalSize = expr.elements.length * 8; // uniform 8-byte slots

    const ptrIndex = ctx.addLocal(`__tuple_ptr_${expr.sourceId}`, binaryen.i32);

    const setPtr = mod.local.set(
        ptrIndex,
        mod.call("__alloc", [mod.i32.const(totalSize)], binaryen.i32),
    );

    const stores: binaryen.ExpressionRef[] = [];
    for (let i = 0; i < expr.elements.length; i++) {
        const el = expr.elements[i]!;
        const offset = i * 8;
        const ptrExpr = mod.local.get(ptrIndex, binaryen.i32);
        const valWasm = compileIRExpr(el, cc, ctx);
        // Use irExprWasmType instead of inferExprWasmType
        const valType = irExprWasmType(el);
        if (valType === binaryen.f64) {
            stores.push(mod.f64.store(offset, 0, ptrExpr, valWasm));
        } else if (valType === binaryen.i64) {
            stores.push(i64Store(mod, offset, 0, ptrExpr, valWasm));
        } else {
            stores.push(mod.i32.store(offset, 0, ptrExpr, valWasm));
        }
    }

    return mod.block(null, [
        setPtr, ...stores,
        mod.local.get(ptrIndex, binaryen.i32),
    ], binaryen.i32);
}


// =============================================================================
// Enum variant construction
// =============================================================================

export function compileIREnumConstructor(
    expr: IREnumConstructor,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod, errors } = cc;
    const enumLayout = cc.enumLayouts.get(expr.enumName);
    if (!enumLayout) {
        errors.push(wasmValidationError(`Enum layout not found for ${expr.enumName}`));
        return mod.unreachable();
    }

    const variantLayout = enumLayout.variants.find(v => v.name === expr.variant);
    if (!variantLayout) {
        errors.push(wasmValidationError(`Variant layout not found for ${expr.enumName}.${expr.variant}`));
        return mod.unreachable();
    }

    const ptrIndex = ctx.addLocal(`__enum_ptr_${expr.sourceId}`, binaryen.i32);

    const setPtr = mod.local.set(
        ptrIndex,
        mod.call("__alloc", [mod.i32.const(variantLayout.totalSize)], binaryen.i32),
    );

    const stores: binaryen.ExpressionRef[] = [];

    // Store tag at offset 0
    stores.push(mod.i32.store(0, 0,
        mod.local.get(ptrIndex, binaryen.i32),
        mod.i32.const(variantLayout.tag)));

    // Store fields
    for (const fieldInit of expr.fields) {
        const fieldLayout = variantLayout.fields.find(f => f.name === fieldInit.name);
        if (!fieldLayout) continue;

        const valueExpr = compileIRExpr(fieldInit.value, cc, ctx);
        if (fieldLayout.wasmType === binaryen.f64) {
            stores.push(mod.f64.store(fieldLayout.offset, 0,
                mod.local.get(ptrIndex, binaryen.i32), valueExpr));
        } else if (fieldLayout.wasmType === binaryen.i64) {
            stores.push(i64Store(mod, fieldLayout.offset, 0,
                mod.local.get(ptrIndex, binaryen.i32), valueExpr));
        } else {
            stores.push(mod.i32.store(fieldLayout.offset, 0,
                mod.local.get(ptrIndex, binaryen.i32), valueExpr));
        }
    }

    return mod.block(null, [
        setPtr, ...stores,
        mod.local.get(ptrIndex, binaryen.i32),
    ], binaryen.i32);
}


// =============================================================================
// Field access — record and tuple
// =============================================================================

/**
 * Compile an IR field access expression.
 *
 * Uses expr.targetTypeName (pre-resolved from IR) instead of the 20-line
 * edictTypeName probe chain in the AST path. Dispatches tuple vs record access.
 */
export function compileIRAccess(
    expr: IRAccess,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod, errors } = cc;
    const targetTypeName = expr.targetTypeName;

    // Tuple access — targetTypeName is "__tuple", field is numeric index
    if (targetTypeName === "__tuple" && expr.resolvedType) {
        const index = parseInt(expr.field, 10);
        if (isNaN(index) || index < 0) {
            errors.push(wasmValidationError(`invalid tuple index: ${expr.field}`));
            return mod.unreachable();
        }

        const wasmType = edictTypeToWasm(expr.resolvedType);
        const offset = index * 8;
        const ptrExpr = compileIRExpr(expr.target, cc, ctx);

        if (wasmType === binaryen.f64) {
            return mod.f64.load(offset, 0, ptrExpr);
        } else if (wasmType === binaryen.i64) {
            return i64Load(mod, offset, 0, ptrExpr);
        } else {
            return mod.i32.load(offset, 0, ptrExpr);
        }
    }

    // Record access
    if (!targetTypeName || targetTypeName === "__tuple") {
        errors.push(wasmValidationError(`cannot resolve record type for field access '${expr.field}'`));
        return mod.unreachable();
    }

    const layout = cc.recordLayouts.get(targetTypeName);
    if (!layout) {
        errors.push(wasmValidationError(`unknown record type: ${targetTypeName}`));
        return mod.unreachable();
    }

    const fieldLayout = layout.fields.find(f => f.name === expr.field);
    if (!fieldLayout) {
        errors.push(wasmValidationError(`unknown field '${expr.field}' on record '${targetTypeName}'`));
        return mod.unreachable();
    }

    const ptrExpr = compileIRExpr(expr.target, cc, ctx);

    if (fieldLayout.wasmType === binaryen.f64) {
        return mod.f64.load(fieldLayout.offset, 0, ptrExpr);
    } else if (fieldLayout.wasmType === binaryen.i64) {
        return i64Load(mod, fieldLayout.offset, 0, ptrExpr);
    } else {
        return mod.i32.load(fieldLayout.offset, 0, ptrExpr);
    }
}


// =============================================================================
// Array construction
// =============================================================================

export function compileIRArray(
    expr: IRArray,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod } = cc;
    const elements = expr.elements;
    // Growable array layout:
    //   base + 0 : ARRAY_MAGIC
    //   base + 4 : capacity (= elements.length)
    //   ptr  + 0 : length   (= base + 8)
    //   ptr  + 4 : elem0, elem1, ... (4-byte slots for i32, 8-byte slots for f64/i64)
    const elemType = expr.resolvedType.kind === "array" ? expr.resolvedType.element : undefined;
    const elemKind = elemType
        ? typeExprToScalarKind(elemType)
        : (elements.length > 0 ? typeExprToScalarKind(elements[0]!.resolvedType) : "i32");
    const isF64 = elemKind === "f64";
    const isI64 = elemKind === "i64";
    const headerSize = 4;
    const elemSize = (isF64 || isI64) ? 8 : 4;
    const totalSize = 12 + elements.length * elemSize;

    const baseIndex = ctx.addLocal(`__array_base_${expr.sourceId}`, binaryen.i32);
    const ptrIndex = ctx.addLocal(`__array_ptr_${expr.sourceId}`, binaryen.i32);

    const setBase = mod.local.set(
        baseIndex,
        mod.call("__alloc", [mod.i32.const(totalSize)], binaryen.i32),
    );
    const storeMagic = mod.i32.store(
        0, 0,
        mod.local.get(baseIndex, binaryen.i32),
        mod.i32.const(ARRAY_MAGIC),
    );
    const storeCap = mod.i32.store(
        4, 0,
        mod.local.get(baseIndex, binaryen.i32),
        mod.i32.const(elements.length),
    );
    const setPtr = mod.local.set(
        ptrIndex,
        mod.i32.add(mod.local.get(baseIndex, binaryen.i32), mod.i32.const(8)),
    );

    const storeLength = mod.i32.store(
        0, 0,
        mod.local.get(ptrIndex, binaryen.i32),
        mod.i32.const(elements.length),
    );

    const stores: binaryen.ExpressionRef[] = [];
    for (let i = 0; i < elements.length; i++) {
        const el = elements[i]!;
        let valueExpr = compileIRExpr(el, cc, ctx);
        if (isF64 && irExprWasmType(el) === binaryen.i32) {
            valueExpr = mod.f64.convert_s.i32(valueExpr);
        }
        const offset = headerSize + i * elemSize;
        if (isF64) {
            stores.push(
                mod.f64.store(
                    offset,
                    0,
                    mod.local.get(ptrIndex, binaryen.i32),
                    valueExpr,
                ),
            );
        } else if (isI64) {
            stores.push(
                i64Store(
                    mod,
                    offset,
                    0,
                    mod.local.get(ptrIndex, binaryen.i32),
                    valueExpr,
                ),
            );
        } else {
            stores.push(
                mod.i32.store(
                    offset,
                    0,
                    mod.local.get(ptrIndex, binaryen.i32),
                    valueExpr,
                ),
            );
        }
    }

    return mod.block(null, [
        setBase,
        storeMagic,
        storeCap,
        setPtr,
        storeLength,
        ...stores,
        mod.local.get(ptrIndex, binaryen.i32),
    ], binaryen.i32);
}


// =============================================================================
// String interpolation
// =============================================================================

/**
 * Compile an IR string interpolation to a chain of string_concat calls.
 *
 * Uses IRStringInterpPart.coercionBuiltin (pre-resolved during lowering)
 * instead of looking up stringInterpCoercions Map at runtime.
 */
export function compileIRStringInterp(
    expr: IRStringInterp,
    cc: CompilationContext,
    ctx: FunctionContext,
): binaryen.ExpressionRef {
    const { mod, strings } = cc;
    const parts = expr.parts;

    // Edge case: no parts → empty string
    if (parts.length === 0) {
        const empty = strings.intern("");
        return mod.i32.const(empty.offset);
    }

    // Compile a single part, wrapping with coercion if needed
    const compilePart = (part: typeof parts[number]): binaryen.ExpressionRef => {
        const compiled = compileIRExpr(part.expr, cc, ctx);
        if (!part.coercionBuiltin) return compiled;
        return mod.call(part.coercionBuiltin, [compiled], binaryen.i32);
    };

    // Single part → no concat needed
    if (parts.length === 1) {
        return compilePart(parts[0]!);
    }

    // Left-fold using COW string concatenation:
    // Step 1 allocates a fresh growable buffer (owned=0); steps 2..N append in place (owned=1).
    const stmts: binaryen.ExpressionRef[] = [];
    const accPtrIdx = ctx.addLocal(`__interp_ptr_${expr.sourceId}`, binaryen.i32);
    stmts.push(mod.local.set(accPtrIdx, compilePart(parts[0]!)));

    for (let i = 1; i < parts.length; i++) {
        const partExpr = compilePart(parts[i]!);
        const tmpPartPtrIdx = ctx.addLocal(`__interp_p${i}_ptr_${expr.sourceId}`, binaryen.i32);
        stmts.push(mod.local.set(tmpPartPtrIdx, partExpr));

        const concatResult = mod.call("__string_concat_cow", [
            mod.local.get(accPtrIdx, binaryen.i32),
            mod.local.get(tmpPartPtrIdx, binaryen.i32),
            mod.i32.const(i === 1 ? 0 : 1),
        ], binaryen.i32);

        stmts.push(mod.local.set(accPtrIdx, concatResult));
    }

    stmts.push(mod.local.get(accPtrIdx, binaryen.i32));
    return mod.block(null, stmts, binaryen.i32);
}

// =============================================================================
// Closure Helpers — closure pair allocation
// =============================================================================
// Extracted from codegen.ts for modularity.

import * as binaryen from "./wasm-encoder.js";
import { FunctionContext } from "./types.js";

// =============================================================================
// Closure pair allocation
// =============================================================================

/**
 * Allocate a closure pair on the heap: [table_index: i32, env_ptr: i32].
 * Returns a block expression that evaluates to the pair's heap pointer.
 */
export function allocClosurePair(
    mod: binaryen.Module,
    ctx: FunctionContext,
    tableIndexExpr: binaryen.ExpressionRef,
    envPtrExpr: binaryen.ExpressionRef,
    uniqueId: string,
): binaryen.ExpressionRef {
    const ptrIndex = ctx.addLocal(`__closure_ptr_${uniqueId}`, binaryen.i32);

    return mod.block(null, [
        // ptr = __alloc(8)
        mod.local.set(ptrIndex, mod.call("__alloc", [mod.i32.const(8)], binaryen.i32)),
        // store table_index at offset 0
        mod.i32.store(0, 0,
            mod.local.get(ptrIndex, binaryen.i32),
            tableIndexExpr,
        ),
        // store env_ptr at offset 4
        mod.i32.store(4, 0,
            mod.local.get(ptrIndex, binaryen.i32),
            envPtrExpr,
        ),
        // return the pair pointer
        mod.local.get(ptrIndex, binaryen.i32),
    ], binaryen.i32);
}

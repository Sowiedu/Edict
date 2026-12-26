// =============================================================================
// WASM-Native Array & String Runtime Builtins (Zero JS Host Calls + COW Reuse)
// =============================================================================
// Memory layout (100% backward-compatible with [len:i32][data...] at ptr):
//
// Growable Array:
//   ptr - 8 : ARRAY_MAGIC  (0x45444152 = "EDAR")
//   ptr - 4 : capacity     (i32, element count >= length)
//   ptr + 0 : length       (i32) <-- array pointer
//   ptr + 4 : elem0..elem_{len-1} (i32 each)
//
// Growable String:
//   ptr - 8 : STRING_MAGIC (0x45445354 = "EDST")
//   ptr - 4 : capacity     (i32, byte count >= byteLength)
//   ptr + 0 : byteLength   (i32) <-- string pointer
//   ptr + 4 : UTF-8 bytes
//
// Copy-on-Write / Uniqueness Reuse:
//   When called with owned=1 (proven statically unique by ownership analysis),
//   __array_push_cow, __array_set_cow, __array_pop_cow, and __string_concat_cow
//   mutate in place and extend at the top of __heap_ptr with zero copies and
//   zero garbage. When owned=0 (shared), they allocate a fresh growable buffer
//   preserving 100% pure immutable semantics.

import * as binaryen from "./wasm-encoder.js";

/** Magic header tag marking a growable heap array at [ptr - 8]. */
export const ARRAY_MAGIC = 0x45444152; // "EDAR"

/** Magic header tag marking a growable heap string at [ptr - 8]. */
export const STRING_MAGIC = 0x45445354; // "EDST"

// =============================================================================
// Array WASM Builtins
// =============================================================================

/**
 * array_length(arrPtr: i32) -> i32
 */
export function generateArrayLength(mod: binaryen.Module): void {
    mod.addFunction(
        "array_length",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        mod.i32.load(0, 0, mod.local.get(0, binaryen.i32)),
    );
}

/**
 * array_isEmpty(arrPtr: i32) -> i32 (Bool)
 */
export function generateArrayIsEmpty(mod: binaryen.Module): void {
    mod.addFunction(
        "array_isEmpty",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        mod.i32.eqz(mod.i32.load(0, 0, mod.local.get(0, binaryen.i32))),
    );
}

/**
 * array_get(arrPtr: i32, index: i32) -> i32
 * Returns 0 on out-of-bounds index (matching host semantics).
 */
export function generateArrayGet(mod: binaryen.Module): void {
    const arrPtr = 0, idx = 1;
    const body = mod.if(
        mod.i32.ge_u(
            mod.local.get(idx, binaryen.i32),
            mod.i32.load(0, 0, mod.local.get(arrPtr, binaryen.i32)),
        ),
        mod.i32.const(0),
        mod.i32.load(
            4, 0,
            mod.i32.add(
                mod.local.get(arrPtr, binaryen.i32),
                mod.i32.shl(mod.local.get(idx, binaryen.i32), mod.i32.const(2)),
            ),
        ),
    );
    mod.addFunction(
        "array_get",
        binaryen.createType([binaryen.i32, binaryen.i32]),
        binaryen.i32,
        [],
        body,
    );
}

/**
 * Internal helper: __array_push_cow(arrPtr: i32, value: i32, owned: i32) -> i32
 * Always returns a freshly owned growable array pointer when owned==0,
 * or reuses/extends arrPtr in place when owned==1 and arrPtr has ARRAY_MAGIC.
 */
export function generateArrayPushCowHelper(mod: binaryen.Module): void {
    // Params: arrPtr=0, val=1, owned=2
    // Locals: len=3, cap=4, newCap=5, oldAligned=6, newAligned=7, newBase=8, newPtr=9
    const arrPtr = 0, val = 1, owned = 2;
    const len = 3, cap = 4, newCap = 5, oldAligned = 6, newAligned = 7, newBase = 8, newPtr = 9;
    const i32 = binaryen.i32;

    const allocAndCopy = (capExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(newCap, capExpr),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(2))),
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
                mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2)),
            ),
        ),
        mod.i32.store(
            4, 0,
            mod.i32.add(mod.local.get(newPtr, i32), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2))),
            mod.local.get(val, i32),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    const ownedPath = mod.block(null, [
        mod.local.set(cap, mod.i32.load(0, 0, mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(4)))),
        mod.if(
            mod.i32.lt_s(mod.local.get(len, i32), mod.local.get(cap, i32)),
            // Fast path: len < cap — append in place (0 bytes allocated)
            mod.block(null, [
                mod.i32.store(
                    4, 0,
                    mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2))),
                    mod.local.get(val, i32),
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
                            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(2))),
                            mod.i32.const(7),
                        ),
                        mod.i32.const(-8),
                    ),
                ),
                mod.local.set(
                    newAligned,
                    mod.i32.and(
                        mod.i32.add(
                            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(2))),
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
                    // Top-of-heap extension: ZERO copy, ZERO garbage!
                    mod.block(null, [
                        mod.if(
                            mod.i32.gt_s(mod.local.get(newAligned, i32), mod.local.get(oldAligned, i32)),
                            mod.drop(mod.call("__alloc", [
                                mod.i32.sub(mod.local.get(newAligned, i32), mod.local.get(oldAligned, i32)),
                            ], i32)),
                        ),
                        mod.i32.store(0, 0, mod.i32.sub(mod.local.get(arrPtr, i32), mod.i32.const(4)), mod.local.get(newCap, i32)),
                        mod.i32.store(
                            4, 0,
                            mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2))),
                            mod.local.get(val, i32),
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
        "__array_push_cow",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * array_push(arrPtr: i32, value: i32) -> i32
 */
export function generateArrayPush(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "array_push",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.call("__array_push_cow", [
            mod.local.get(0, i32),
            mod.local.get(1, i32),
            mod.i32.const(0),
        ], i32),
    );
}

/**
 * Internal helper: __array_set_cow(arrPtr: i32, index: i32, value: i32, owned: i32) -> i32
 */
export function generateArraySetCowHelper(mod: binaryen.Module): void {
    // Params: arrPtr=0, idx=1, val=2, owned=3
    // Locals: len=4, newBase=5, newPtr=6
    const arrPtr = 0, idx = 1, val = 2, owned = 3;
    const len = 4, newBase = 5, newPtr = 6;
    const i32 = binaryen.i32;

    const copyAndSet = mod.block(null, [
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2))),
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
                mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2)),
            ),
        ),
        mod.if(
            mod.i32.eqz(mod.i32.ge_u(mod.local.get(idx, i32), mod.local.get(len, i32))),
            mod.i32.store(
                4, 0,
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(2))),
                mod.local.get(val, i32),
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
                            mod.i32.store(
                                4, 0,
                                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(2))),
                                mod.local.get(val, i32),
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
        "__array_set_cow",
        binaryen.createType([i32, i32, i32, i32]),
        i32,
        [i32, i32, i32],
        body,
    );
}

/**
 * array_set(arrPtr: i32, index: i32, value: i32) -> i32
 */
export function generateArraySet(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "array_set",
        binaryen.createType([i32, i32, i32]),
        i32,
        [],
        mod.call("__array_set_cow", [
            mod.local.get(0, i32),
            mod.local.get(1, i32),
            mod.local.get(2, i32),
            mod.i32.const(0),
        ], i32),
    );
}

/**
 * Internal helper: __array_pop_cow(arrPtr: i32, owned: i32) -> i32
 */
export function generateArrayPopCowHelper(mod: binaryen.Module): void {
    // Params: arrPtr=0, owned=1
    // Locals: len=2, newLen=3, newBase=4, newPtr=5
    const arrPtr = 0, owned = 1, len = 2, newLen = 3, newBase = 4, newPtr = 5;
    const i32 = binaryen.i32;

    const copyPop = mod.block(null, [
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(2))),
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
                mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(2)),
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

    mod.addFunction(
        "__array_pop_cow",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

/**
 * array_pop(arrPtr: i32) -> i32
 */
export function generateArrayPop(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "array_pop",
        binaryen.createType([i32]),
        i32,
        [],
        mod.call("__array_pop_cow", [mod.local.get(0, i32), mod.i32.const(0)], i32),
    );
}

/**
 * array_concat(aPtr: i32, bPtr: i32) -> i32
 */
export function generateArrayConcat(mod: binaryen.Module): void {
    // Params: aPtr=0, bPtr=1
    // Locals: aLen=2, bLen=3, total=4, newBase=5, newPtr=6
    const aPtr = 0, bPtr = 1, aLen = 2, bLen = 3, total = 4, newBase = 5, newPtr = 6;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(aLen, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
        mod.local.set(bLen, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(total, mod.i32.add(mod.local.get(aLen, i32), mod.local.get(bLen, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(total, i32), mod.i32.const(2))),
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
                mod.i32.shl(mod.local.get(aLen, i32), mod.i32.const(2)),
            ),
        ),
        mod.if(
            mod.i32.gt_s(mod.local.get(bLen, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(
                    mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                    mod.i32.shl(mod.local.get(aLen, i32), mod.i32.const(2)),
                ),
                mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(bLen, i32), mod.i32.const(2)),
            ),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    mod.addFunction(
        "array_concat",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * array_slice(arrPtr: i32, start: i32, end: i32) -> i32
 */
export function generateArraySlice(mod: binaryen.Module): void {
    // Params: arrPtr=0, start=1, end=2
    // Locals: len=3, s=4, e=5, newLen=6, newBase=7, newPtr=8
    const arrPtr = 0, start = 1, end = 2, len = 3, s = 4, e = 5, newLen = 6, newBase = 7, newPtr = 8;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        // s = max(0, min(start, len))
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
        // e = max(s, min(end, len))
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
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(2))),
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
                    mod.i32.shl(mod.local.get(s, i32), mod.i32.const(2)),
                ),
                mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(2)),
            ),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    mod.addFunction(
        "array_slice",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * array_contains(arrPtr: i32, value: i32) -> i32 (Bool)
 */
export function generateArrayContains(mod: binaryen.Module): void {
    // Params: arrPtr=0, val=1
    // Locals: len=2, i=3, found=4
    const arrPtr = 0, val = 1, len = 2, i = 3, found = 4;
    const i32 = binaryen.i32;

    const search = mod.block("__ac_done", [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(found, mod.i32.const(0)),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.loop("__ac_loop", mod.block(null, [
                mod.if(
                    mod.i32.eq(
                        mod.i32.load(
                            4, 0,
                            mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                        ),
                        mod.local.get(val, i32),
                    ),
                    mod.block(null, [
                        mod.local.set(found, mod.i32.const(1)),
                        mod.br("__ac_done"),
                    ], binaryen.none),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__ac_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
            ], binaryen.none)),
        ),
    ], binaryen.none);

    mod.addFunction(
        "array_contains",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32],
        mod.block(null, [search, mod.local.get(found, i32)], i32),
    );
}

/**
 * array_reverse(arrPtr: i32) -> i32
 */
export function generateArrayReverse(mod: binaryen.Module): void {
    // Params: arrPtr=0
    // Locals: len=1, newBase=2, newPtr=3, i=4
    const arrPtr = 0, len = 1, newBase = 2, newPtr = 3, i = 4;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(len, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.local.get(len, i32)),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.loop("__ar_loop", mod.block(null, [
                mod.i32.store(
                    4, 0,
                    mod.i32.add(mod.local.get(newPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                    mod.i32.load(
                        4, 0,
                        mod.i32.add(
                            mod.local.get(arrPtr, i32),
                            mod.i32.shl(
                                mod.i32.sub(mod.i32.sub(mod.local.get(len, i32), mod.i32.const(1)), mod.local.get(i, i32)),
                                mod.i32.const(2),
                            ),
                        ),
                    ),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__ar_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
            ], binaryen.none)),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    mod.addFunction(
        "array_reverse",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

// =============================================================================
// String WASM Builtins
// =============================================================================

/**
 * Internal helper: __string_concat_cow(aPtr: i32, bPtr: i32, owned: i32) -> i32
 * Always returns a freshly owned growable string pointer when owned==0,
 * or appends in place / extends at top of __heap_ptr when owned==1 and aPtr has STRING_MAGIC.
 */
export function generateStringConcatCowHelper(mod: binaryen.Module): void {
    // Params: aPtr=0, bPtr=1, owned=2
    // Locals: lenA=3, lenB=4, newLen=5, cap=6, newCap=7, oldAligned=8, newAligned=9, newBase=10, newPtr=11
    const aPtr = 0, bPtr = 1, owned = 2;
    const lenA = 3, lenB = 4, newLen = 5, cap = 6, newCap = 7, oldAligned = 8, newAligned = 9, newBase = 10, newPtr = 11;
    const i32 = binaryen.i32;

    const allocAndCopy = (capExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(newCap, capExpr),
        mod.local.set(newBase, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.local.get(newCap, i32)),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(newBase, i32), mod.i32.const(STRING_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(newBase, i32), mod.local.get(newCap, i32)),
        mod.local.set(newPtr, mod.i32.add(mod.local.get(newBase, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(newPtr, i32), mod.local.get(newLen, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(lenA, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)),
                mod.i32.add(mod.local.get(aPtr, i32), mod.i32.const(4)),
                mod.local.get(lenA, i32),
            ),
        ),
        mod.if(
            mod.i32.gt_s(mod.local.get(lenB, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.i32.add(mod.local.get(newPtr, i32), mod.i32.const(4)), mod.local.get(lenA, i32)),
                mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4)),
                mod.local.get(lenB, i32),
            ),
        ),
        mod.local.get(newPtr, i32),
    ], i32);

    const sharedCapExpr = mod.if(
        mod.i32.lt_s(mod.local.get(newLen, i32), mod.i32.const(16)),
        mod.i32.const(16),
        mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(1)),
    );

    const ownedPath = mod.block(null, [
        mod.local.set(cap, mod.i32.load(0, 0, mod.i32.sub(mod.local.get(aPtr, i32), mod.i32.const(4)))),
        mod.if(
            mod.i32.le_s(mod.local.get(newLen, i32), mod.local.get(cap, i32)),
            // Fast path: fits in existing capacity (0 bytes allocated)
            mod.block(null, [
                mod.if(
                    mod.i32.gt_s(mod.local.get(lenB, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.i32.add(mod.i32.add(mod.local.get(aPtr, i32), mod.i32.const(4)), mod.local.get(lenA, i32)),
                        mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4)),
                        mod.local.get(lenB, i32),
                    ),
                ),
                mod.i32.store(0, 0, mod.local.get(aPtr, i32), mod.local.get(newLen, i32)),
                mod.local.get(aPtr, i32),
            ], i32),
            // Grow path: max(cap * 2, newLen * 2, 16)
            mod.block(null, [
                mod.local.set(
                    newCap,
                    mod.if(
                        mod.i32.lt_s(mod.local.get(cap, i32), mod.i32.const(16)),
                        mod.i32.const(32),
                        mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1)),
                    ),
                ),
                mod.if(
                    mod.i32.lt_s(mod.local.get(newCap, i32), mod.local.get(newLen, i32)),
                    mod.local.set(newCap, mod.i32.shl(mod.local.get(newLen, i32), mod.i32.const(1))),
                ),
                mod.local.set(
                    oldAligned,
                    mod.i32.and(
                        mod.i32.add(mod.i32.add(mod.i32.const(12), mod.local.get(cap, i32)), mod.i32.const(7)),
                        mod.i32.const(-8),
                    ),
                ),
                mod.local.set(
                    newAligned,
                    mod.i32.and(
                        mod.i32.add(mod.i32.add(mod.i32.const(12), mod.local.get(newCap, i32)), mod.i32.const(7)),
                        mod.i32.const(-8),
                    ),
                ),
                mod.if(
                    mod.i32.eq(
                        mod.i32.add(mod.i32.sub(mod.local.get(aPtr, i32), mod.i32.const(8)), mod.local.get(oldAligned, i32)),
                        mod.global.get("__heap_ptr", i32),
                    ),
                    // Top-of-heap extension: ZERO copy, ZERO garbage!
                    mod.block(null, [
                        mod.if(
                            mod.i32.gt_s(mod.local.get(newAligned, i32), mod.local.get(oldAligned, i32)),
                            mod.drop(mod.call("__alloc", [
                                mod.i32.sub(mod.local.get(newAligned, i32), mod.local.get(oldAligned, i32)),
                            ], i32)),
                        ),
                        mod.i32.store(0, 0, mod.i32.sub(mod.local.get(aPtr, i32), mod.i32.const(4)), mod.local.get(newCap, i32)),
                        mod.if(
                            mod.i32.gt_s(mod.local.get(lenB, i32), mod.i32.const(0)),
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(aPtr, i32), mod.i32.const(4)), mod.local.get(lenA, i32)),
                                mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4)),
                                mod.local.get(lenB, i32),
                            ),
                        ),
                        mod.i32.store(0, 0, mod.local.get(aPtr, i32), mod.local.get(newLen, i32)),
                        mod.local.get(aPtr, i32),
                    ], i32),
                    allocAndCopy(mod.local.get(newCap, i32)),
                ),
            ], i32),
        ),
    ], i32);

    const body = mod.block(null, [
        mod.local.set(lenA, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
        mod.local.set(lenB, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(newLen, mod.i32.add(mod.local.get(lenA, i32), mod.local.get(lenB, i32))),
        mod.if(
            mod.local.get(owned, i32),
            mod.if(
                mod.i32.ge_u(
                    mod.local.get(aPtr, i32),
                    mod.i32.add(mod.global.get("__heap_start", i32), mod.i32.const(8)),
                ),
                mod.if(
                    mod.i32.eq(
                        mod.i32.load(0, 0, mod.i32.sub(mod.local.get(aPtr, i32), mod.i32.const(8))),
                        mod.i32.const(STRING_MAGIC),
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
        "__string_concat_cow",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * string_concat(aPtr: i32, bPtr: i32) -> i32
 * Shared/immutable concat: allocates exact [len][bytes...] with zero over-allocation
 * (growable 2x capacity is reserved for __string_concat_cow in TCO/interp chains).
 */
export function generateStringConcat(mod: binaryen.Module): void {
    // Params: aPtr=0, bPtr=1; Locals: lenA=2, lenB=3, newLen=4, res=5
    const aPtr = 0, bPtr = 1, lenA = 2, lenB = 3, newLen = 4, res = 5;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(lenA, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
        mod.local.set(lenB, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            mod.i32.eqz(mod.local.get(lenB, i32)),
            mod.local.get(aPtr, i32),
            mod.if(
                mod.i32.eqz(mod.local.get(lenA, i32)),
                mod.local.get(bPtr, i32),
                mod.block(null, [
                    mod.local.set(newLen, mod.i32.add(mod.local.get(lenA, i32), mod.local.get(lenB, i32))),
                    mod.local.set(res, mod.call("__alloc", [
                        mod.i32.add(mod.i32.const(4), mod.local.get(newLen, i32)),
                    ], i32)),
                    mod.i32.store(0, 0, mod.local.get(res, i32), mod.local.get(newLen, i32)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(res, i32), mod.i32.const(4)),
                        mod.i32.add(mod.local.get(aPtr, i32), mod.i32.const(4)),
                        mod.local.get(lenA, i32),
                    ),
                    mod.mem.copy(
                        mod.i32.add(mod.i32.add(mod.local.get(res, i32), mod.i32.const(4)), mod.local.get(lenA, i32)),
                        mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4)),
                        mod.local.get(lenB, i32),
                    ),
                    mod.local.get(res, i32),
                ], i32),
            ),
        ),
    ], i32);

    mod.addFunction(
        "string_concat",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

/**
 * Internal helper: __string_cmp(aPtr: i32, bPtr: i32) -> i32
 * Compares two length-prefixed UTF-8 strings ([len:i32][bytes...]) lexicographically
 * in unsigned byte order (which equals Unicode code point order for all UTF-8 strings
 * and matches JS '<'/'>' for all ASCII/Latin/BMP strings).
 * Returns -1 if a < b, 0 if a == b, 1 if a > b.
 * Zero host imports and zero calls to __alloc.
 *
 * @param mod - WASM module builder receiving the internal `__string_cmp` function
 */
export function generateStringCmp(mod: binaryen.Module): void {
    // Params: aPtr=0, bPtr=1
    // Locals: lenA=2, lenB=3, minLen=4, i=5, byteA=6, byteB=7, res=8
    const aPtr = 0, bPtr = 1;
    const lenA = 2, lenB = 3, minLen = 4, i = 5, byteA = 6, byteB = 7, res = 8;
    const i32 = binaryen.i32;

    const cmp = mod.block("__strcmp_done", [
        // Fast path: identical pointer -> 0
        mod.if(
            mod.i32.eq(mod.local.get(aPtr, i32), mod.local.get(bPtr, i32)),
            mod.block(null, [
                mod.local.set(res, mod.i32.const(0)),
                mod.br("__strcmp_done"),
            ], binaryen.none),
        ),
        mod.local.set(lenA, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
        mod.local.set(lenB, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(
            minLen,
            mod.if(
                mod.i32.lt_s(mod.local.get(lenA, i32), mod.local.get(lenB, i32)),
                mod.local.get(lenA, i32),
                mod.local.get(lenB, i32),
            ),
        ),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(minLen, i32), mod.i32.const(0)),
            mod.loop("__strcmp_loop", mod.block(null, [
                mod.local.set(byteA, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(aPtr, i32), mod.local.get(i, i32)))),
                mod.local.set(byteB, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32)))),
                mod.if(
                    mod.i32.ne(mod.local.get(byteA, i32), mod.local.get(byteB, i32)),
                    mod.block(null, [
                        mod.local.set(
                            res,
                            mod.if(
                                mod.i32.lt_u(mod.local.get(byteA, i32), mod.local.get(byteB, i32)),
                                mod.i32.const(-1),
                                mod.i32.const(1),
                            ),
                        ),
                        mod.br("__strcmp_done"),
                    ], binaryen.none),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__strcmp_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(minLen, i32))),
            ], binaryen.none)),
        ),
        // All prefix bytes matched: compare lengths
        mod.local.set(
            res,
            mod.if(
                mod.i32.lt_s(mod.local.get(lenA, i32), mod.local.get(lenB, i32)),
                mod.i32.const(-1),
                mod.if(
                    mod.i32.gt_s(mod.local.get(lenA, i32), mod.local.get(lenB, i32)),
                    mod.i32.const(1),
                    mod.i32.const(0),
                ),
            ),
        ),
    ], binaryen.none);

    const body = mod.block(null, [cmp, mod.local.get(res, i32)], i32);
    mod.addFunction(
        "__string_cmp",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * string_length(sPtr: i32) -> i32
 * Computes exact UTF-16 code-unit length (identical to JS String.prototype.length)
 * using a 4-byte SWAR ASCII fast path with exact UTF-8 fallback.
 */
export function generateStringLength(mod: binaryen.Module): void {
    // Params: sPtr=0
    // Locals: byteLen=1, i=2, chars=3, b=4
    const sPtr = 0, byteLen = 1, i = 2, chars = 3, b = 4;
    const i32 = binaryen.i32;
    const ASCII_MASK = -2139062144; // 0x80808080 as signed i32

    const asciiFastLoop = mod.block("__sl_ascii_done", [
        mod.loop("__sl_ascii_loop", mod.block(null, [
            mod.br(
                "__sl_ascii_done",
                mod.i32.gt_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(4)), mod.local.get(byteLen, i32)),
            ),
            mod.br(
                "__sl_ascii_done",
                mod.i32.and(
                    mod.i32.load(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32))),
                    mod.i32.const(ASCII_MASK),
                ),
            ),
            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
            mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(4))),
            mod.br("__sl_ascii_loop"),
        ], binaryen.none)),
    ], binaryen.none);

    const utf8ByteLoop = mod.if(
        mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32)),
        mod.loop("__sl_byte_loop", mod.block(null, [
            mod.local.set(b, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32)))),
            mod.if(
                mod.i32.lt_s(mod.local.get(b, i32), mod.i32.const(0x80)),
                mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                mod.if(
                    mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(0xF0)),
                    mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(2))),
                    mod.if(
                        mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(0xC0)),
                        mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                    ),
                ),
            ),
            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
            mod.br("__sl_byte_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32))),
        ], binaryen.none)),
    );

    const body = mod.block(null, [
        mod.local.set(byteLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(i, mod.i32.const(0)),
        mod.local.set(chars, mod.i32.const(0)),
        asciiFastLoop,
        utf8ByteLoop,
        mod.local.get(chars, i32),
    ], i32);

    mod.addFunction(
        "string_length",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

/**
 * string_byte_length(sPtr: i32) -> i32
 * O(1) UTF-8 byte length: reads the leading 32-bit byte-length header stored at `sPtr`
 * (0 allocations, 0 host imports, 0 calls).
 */
export function generateStringByteLength(mod: binaryen.Module): void {
    mod.addFunction(
        "string_byte_length",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [],
        mod.i32.load(0, 0, mod.local.get(0, binaryen.i32)),
    );
}

/**
 * string_byte_at(sPtr: i32, idx: i32) -> i32
 * O(1) unsigned UTF-8 byte access at byte index `idx` (`0..255`), returning `-1`
 * if `idx < 0 || idx >= byteLength` (0 allocations, 0 host imports, 0 calls).
 */
export function generateStringByteAt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const sPtr = 0, idx = 1;
    const body = mod.if(
        mod.i32.lt_u(mod.local.get(idx, i32), mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(idx, i32))),
        mod.i32.const(-1),
    );
    mod.addFunction("string_byte_at", binaryen.createType([i32, i32]), i32, [], body);
}

/**
 * intToString(n: i32) -> i32
 * Converts a signed 32-bit integer to its decimal ASCII string [len:i32][bytes...].
 * Uses negative-domain division/remainder so INT32_MIN (-2147483648) never overflows.
 */
export function generateIntToString(mod: binaryen.Module): void {
    // Params: n=0
    // Locals: isNeg=1, v=2, resPtr=3, pos=4, len=5
    const n = 0, isNeg = 1, v = 2, resPtr = 3, pos = 4, len = 5;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(isNeg, mod.i32.lt_s(mod.local.get(n, i32), mod.i32.const(0))),
        // Convert to non-positive domain: all i32 values (including INT32_MIN) fit without overflow
        mod.local.set(
            v,
            mod.if(
                mod.i32.gt_s(mod.local.get(n, i32), mod.i32.const(0)),
                mod.i32.sub(mod.i32.const(0), mod.local.get(n, i32)),
                mod.local.get(n, i32),
            ),
        ),
        // Max output is 4-byte length + 11 bytes ("-2147483648") = 15 bytes <= 16 bytes
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
        mod.local.set(pos, mod.i32.const(16)),
        mod.loop("__its_loop", mod.block(null, [
            mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.i32.const(1))),
            mod.i32.store8(
                0, 0,
                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
                mod.i32.sub(
                    mod.i32.const(48),
                    mod.i32.rem_s(mod.local.get(v, i32), mod.i32.const(10)),
                ),
            ),
            mod.local.set(v, mod.i32.div_s(mod.local.get(v, i32), mod.i32.const(10))),
            mod.br("__its_loop", mod.i32.ne(mod.local.get(v, i32), mod.i32.const(0))),
        ], binaryen.none)),
        mod.if(
            mod.local.get(isNeg, i32),
            mod.block(null, [
                mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.i32.const(1))),
                mod.i32.store8(
                    0, 0,
                    mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
                    mod.i32.const(45), // '-'
                ),
            ], binaryen.none),
        ),
        mod.local.set(len, mod.i32.sub(mod.i32.const(16), mod.local.get(pos, i32))),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(len, i32)),
        mod.mem.copy(
            mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
            mod.local.get(len, i32),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "intToString",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * string_charCodeAt(sPtr: i32, idx: i32) -> i32
 * Returns the UTF-16 code unit at index `idx` (matching JS String.prototype.charCodeAt),
 * or -1 if `idx < 0` or `idx >= str.length`. Uses 4-byte SWAR ASCII fast-skip
 * with exact UTF-8 decoding (including surrogate pairs for 4-byte codepoints).
 */
export function generateStringCharCodeAt(mod: binaryen.Module): void {
    // Params: sPtr=0, idx=1
    // Locals: byteLen=2, i=3, chars=4, b0=5, cp=6, res=7
    const sPtr = 0, idx = 1, byteLen = 2, i = 3, chars = 4, b0 = 5, cp = 6, res = 7;
    const i32 = binaryen.i32;
    const ASCII_MASK = -2139062144; // 0x80808080 as signed i32

    const addrAtI = () => mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32));

    const asciiFastSkip = mod.block("__cca_ascii_done", [
        mod.loop("__cca_ascii_loop", mod.block(null, [
            mod.br(
                "__cca_ascii_done",
                mod.i32.gt_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(4)), mod.local.get(byteLen, i32)),
            ),
            mod.br(
                "__cca_ascii_done",
                mod.i32.gt_s(mod.i32.add(mod.local.get(chars, i32), mod.i32.const(4)), mod.local.get(idx, i32)),
            ),
            mod.br(
                "__cca_ascii_done",
                mod.i32.and(mod.i32.load(4, 0, addrAtI()), mod.i32.const(ASCII_MASK)),
            ),
            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
            mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(4))),
            mod.br("__cca_ascii_loop"),
        ], binaryen.none)),
    ], binaryen.none);

    const utf8Loop = mod.if(
        mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32)),
        mod.loop("__cca_loop", mod.block(null, [
            mod.local.set(b0, mod.i32.load8_u(4, 0, addrAtI())),
            mod.if(
                mod.i32.lt_s(mod.local.get(b0, i32), mod.i32.const(0x80)),
                // 1-byte ASCII
                mod.block(null, [
                    mod.if(
                        mod.i32.eq(mod.local.get(chars, i32), mod.local.get(idx, i32)),
                        mod.block(null, [
                            mod.local.set(res, mod.local.get(b0, i32)),
                            mod.br("__cca_done"),
                        ], binaryen.none),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                ], binaryen.none),
                mod.if(
                    mod.i32.lt_s(mod.local.get(b0, i32), mod.i32.const(0xC0)),
                    // Unexpected continuation byte: skip safely
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.if(
                        mod.i32.lt_s(mod.local.get(b0, i32), mod.i32.const(0xE0)),
                        // 2-byte UTF-8 (BMP: 1 UTF-16 code unit)
                        mod.block(null, [
                            mod.if(
                                mod.i32.and(
                                    mod.i32.eq(mod.local.get(chars, i32), mod.local.get(idx, i32)),
                                    mod.i32.lt_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(1)), mod.local.get(byteLen, i32)),
                                ),
                                mod.block(null, [
                                    mod.local.set(
                                        res,
                                        mod.i32.or(
                                            mod.i32.shl(mod.i32.and(mod.local.get(b0, i32), mod.i32.const(0x1F)), mod.i32.const(6)),
                                            mod.i32.and(mod.i32.load8_u(5, 0, addrAtI()), mod.i32.const(0x3F)),
                                        ),
                                    ),
                                    mod.br("__cca_done"),
                                ], binaryen.none),
                            ),
                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(2))),
                            mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(b0, i32), mod.i32.const(0xF0)),
                            // 3-byte UTF-8 (BMP: 1 UTF-16 code unit)
                            mod.block(null, [
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.eq(mod.local.get(chars, i32), mod.local.get(idx, i32)),
                                        mod.i32.lt_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(2)), mod.local.get(byteLen, i32)),
                                    ),
                                    mod.block(null, [
                                        mod.local.set(
                                            res,
                                            mod.i32.or(
                                                mod.i32.or(
                                                    mod.i32.shl(mod.i32.and(mod.local.get(b0, i32), mod.i32.const(0x0F)), mod.i32.const(12)),
                                                    mod.i32.shl(mod.i32.and(mod.i32.load8_u(5, 0, addrAtI()), mod.i32.const(0x3F)), mod.i32.const(6)),
                                                ),
                                                mod.i32.and(mod.i32.load8_u(6, 0, addrAtI()), mod.i32.const(0x3F)),
                                            ),
                                        ),
                                        mod.br("__cca_done"),
                                    ], binaryen.none),
                                ),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(3))),
                                mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                            ], binaryen.none),
                            // 4-byte UTF-8 (Supplementary plane: 2 UTF-16 surrogate code units)
                            mod.block(null, [
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.le_s(mod.local.get(idx, i32), mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                                        mod.i32.lt_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(3)), mod.local.get(byteLen, i32)),
                                    ),
                                    mod.block(null, [
                                        mod.local.set(
                                            cp,
                                            mod.i32.sub(
                                                mod.i32.or(
                                                    mod.i32.or(
                                                        mod.i32.shl(mod.i32.and(mod.local.get(b0, i32), mod.i32.const(0x07)), mod.i32.const(18)),
                                                        mod.i32.shl(mod.i32.and(mod.i32.load8_u(5, 0, addrAtI()), mod.i32.const(0x3F)), mod.i32.const(12)),
                                                    ),
                                                    mod.i32.or(
                                                        mod.i32.shl(mod.i32.and(mod.i32.load8_u(6, 0, addrAtI()), mod.i32.const(0x3F)), mod.i32.const(6)),
                                                        mod.i32.and(mod.i32.load8_u(7, 0, addrAtI()), mod.i32.const(0x3F)),
                                                    ),
                                                ),
                                                mod.i32.const(0x10000),
                                            ),
                                        ),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(chars, i32), mod.local.get(idx, i32)),
                                            mod.local.set(
                                                res,
                                                mod.i32.or(mod.i32.const(0xD800), mod.i32.shr_u(mod.local.get(cp, i32), mod.i32.const(10))),
                                            ),
                                            mod.local.set(
                                                res,
                                                mod.i32.or(mod.i32.const(0xDC00), mod.i32.and(mod.local.get(cp, i32), mod.i32.const(0x3FF))),
                                            ),
                                        ),
                                        mod.br("__cca_done"),
                                    ], binaryen.none),
                                ),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
                                mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(2))),
                            ], binaryen.none),
                        ),
                    ),
                ),
            ),
            mod.br("__cca_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32))),
        ], binaryen.none)),
    );

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(-1)),
        mod.block("__cca_done", [
            mod.br("__cca_done", mod.i32.lt_s(mod.local.get(idx, i32), mod.i32.const(0))),
            mod.local.set(byteLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
            mod.local.set(i, mod.i32.const(0)),
            mod.local.set(chars, mod.i32.const(0)),
            asciiFastSkip,
            utf8Loop,
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "string_charCodeAt",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * substring(sPtr: i32, start: i32, end: i32) -> i32
 * Exact JS String.prototype.substring(start, end) semantics on UTF-8 strings:
 * - Negative indices clamped to 0, > length clamped to length
 * - Swaps start/end when start > end (matching JS str.substring)
 * - Operates in UTF-16 code units (ASCII SWAR fast path + exact UTF-8 decode,
 *   replacing lone surrogates from split 4-byte codepoints with U+FFFD to match TextEncoder)
 * - Always allocates result via __alloc as [len:i32][utf8 bytes...]
 */
export function generateSubstring(mod: binaryen.Module): void {
    // Params: sPtr=0, start=1, end=2
    // Locals:
    //   from=3, to=4, tmp=5, byteLen=6, i=7, chars=8, b=9,
    //   stepBytes=10, stepChars=11, startByte=12, endByte=13,
    //   leadFFFD=14, trailFFFD=15, copyLen=16, outLen=17, resPtr=18, dst=19
    const sPtr = 0, start = 1, end = 2;
    const from = 3, to = 4, tmp = 5, byteLen = 6, i = 7, chars = 8, b = 9;
    const stepBytes = 10, stepChars = 11, startByte = 12, endByte = 13;
    const leadFFFD = 14, trailFFFD = 15, copyLen = 16, outLen = 17, resPtr = 18, dst = 19;
    const i32 = binaryen.i32;
    const ASCII_MASK = -2139062144; // 0x80808080 as signed i32

    const addrAtI = () => mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32));

    const returnEmpty = (): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
        mod.br("__sub_done"),
    ], binaryen.none);

    const decodeUtf8Step = (): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(b, mod.i32.load8_u(4, 0, addrAtI())),
        mod.if(
            mod.i32.lt_s(mod.local.get(b, i32), mod.i32.const(0x80)),
            mod.block(null, [
                mod.local.set(stepBytes, mod.i32.const(1)),
                mod.local.set(stepChars, mod.i32.const(1)),
            ], binaryen.none),
            mod.if(
                mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(0xF0)),
                mod.block(null, [
                    mod.local.set(stepBytes, mod.i32.const(4)),
                    mod.local.set(stepChars, mod.i32.const(2)),
                ], binaryen.none),
                mod.if(
                    mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(0xE0)),
                    mod.block(null, [
                        mod.local.set(stepBytes, mod.i32.const(3)),
                        mod.local.set(stepChars, mod.i32.const(1)),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(0xC0)),
                        mod.block(null, [
                            mod.local.set(stepBytes, mod.i32.const(2)),
                            mod.local.set(stepChars, mod.i32.const(1)),
                        ], binaryen.none),
                        mod.block(null, [
                            mod.local.set(stepBytes, mod.i32.const(1)),
                            mod.local.set(stepChars, mod.i32.const(0)),
                        ], binaryen.none),
                    ),
                ),
            ),
        ),
    ], binaryen.none);

    const advanceI = (): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.local.get(stepBytes, i32))),
        mod.if(
            mod.i32.gt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32)),
            mod.local.set(i, mod.local.get(byteLen, i32)),
        ),
    ], binaryen.none);

    const makeAsciiSkip = (doneLabel: string, loopLabel: string, targetLocal: number): binaryen.ExpressionRef =>
        mod.block(doneLabel, [
            mod.loop(loopLabel, mod.block(null, [
                mod.br(
                    doneLabel,
                    mod.i32.gt_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(4)), mod.local.get(byteLen, i32)),
                ),
                mod.br(
                    doneLabel,
                    mod.i32.gt_s(mod.i32.add(mod.local.get(chars, i32), mod.i32.const(4)), mod.local.get(targetLocal, i32)),
                ),
                mod.br(
                    doneLabel,
                    mod.i32.and(mod.i32.load(4, 0, addrAtI()), mod.i32.const(ASCII_MASK)),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
                mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(4))),
                mod.br(loopLabel),
            ], binaryen.none)),
        ], binaryen.none);

    const findStart = mod.if(
        mod.i32.eqz(mod.local.get(from, i32)),
        mod.local.set(startByte, mod.i32.const(0)),
        mod.block(null, [
            makeAsciiSkip("__sub_s_ascii_done", "__sub_s_ascii_loop", from),
            mod.block("__sub_s_done", [
                mod.if(
                    mod.i32.and(
                        mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32)),
                        mod.i32.lt_s(mod.local.get(chars, i32), mod.local.get(from, i32)),
                    ),
                    mod.loop("__sub_s_loop", mod.block(null, [
                        decodeUtf8Step(),
                        mod.if(
                            mod.i32.gt_s(
                                mod.i32.add(mod.local.get(chars, i32), mod.local.get(stepChars, i32)),
                                mod.local.get(from, i32),
                            ),
                            mod.block(null, [
                                mod.local.set(leadFFFD, mod.i32.const(1)),
                                advanceI(),
                                mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.local.get(stepChars, i32))),
                                mod.local.set(startByte, mod.local.get(i, i32)),
                                mod.br("__sub_s_done"),
                            ], binaryen.none),
                        ),
                        advanceI(),
                        mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.local.get(stepChars, i32))),
                        mod.br(
                            "__sub_s_loop",
                            mod.i32.and(
                                mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32)),
                                mod.i32.lt_s(mod.local.get(chars, i32), mod.local.get(from, i32)),
                            ),
                        ),
                    ], binaryen.none)),
                ),
            ], binaryen.none),
            mod.if(
                mod.i32.eq(mod.local.get(startByte, i32), mod.i32.const(-1)),
                mod.if(
                    mod.i32.eq(mod.local.get(chars, i32), mod.local.get(from, i32)),
                    mod.local.set(startByte, mod.local.get(i, i32)),
                    returnEmpty(),
                ),
            ),
        ], binaryen.none),
    );

    const findEnd = mod.if(
        mod.i32.ge_s(mod.local.get(chars, i32), mod.local.get(to, i32)),
        mod.local.set(endByte, mod.local.get(startByte, i32)),
        mod.block(null, [
            makeAsciiSkip("__sub_e_ascii_done", "__sub_e_ascii_loop", to),
            mod.block("__sub_e_done", [
                mod.if(
                    mod.i32.and(
                        mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32)),
                        mod.i32.lt_s(mod.local.get(chars, i32), mod.local.get(to, i32)),
                    ),
                    mod.loop("__sub_e_loop", mod.block(null, [
                        decodeUtf8Step(),
                        mod.if(
                            mod.i32.gt_s(
                                mod.i32.add(mod.local.get(chars, i32), mod.local.get(stepChars, i32)),
                                mod.local.get(to, i32),
                            ),
                            mod.block(null, [
                                mod.local.set(trailFFFD, mod.i32.const(1)),
                                mod.local.set(endByte, mod.local.get(i, i32)),
                                mod.br("__sub_e_done"),
                            ], binaryen.none),
                        ),
                        advanceI(),
                        mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.local.get(stepChars, i32))),
                        mod.br(
                            "__sub_e_loop",
                            mod.i32.and(
                                mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32)),
                                mod.i32.lt_s(mod.local.get(chars, i32), mod.local.get(to, i32)),
                            ),
                        ),
                    ], binaryen.none)),
                ),
            ], binaryen.none),
            mod.if(
                mod.i32.eqz(mod.local.get(trailFFFD, i32)),
                mod.local.set(endByte, mod.local.get(i, i32)),
            ),
        ], binaryen.none),
    );

    const body = mod.block(null, [
        mod.block("__sub_done", [
            // Clamp negative start/end to 0
            mod.local.set(
                from,
                mod.if(
                    mod.i32.lt_s(mod.local.get(start, i32), mod.i32.const(0)),
                    mod.i32.const(0),
                    mod.local.get(start, i32),
                ),
            ),
            mod.local.set(
                to,
                mod.if(
                    mod.i32.lt_s(mod.local.get(end, i32), mod.i32.const(0)),
                    mod.i32.const(0),
                    mod.local.get(end, i32),
                ),
            ),
            // Swap if from > to (matching JS String.prototype.substring)
            mod.if(
                mod.i32.gt_s(mod.local.get(from, i32), mod.local.get(to, i32)),
                mod.block(null, [
                    mod.local.set(tmp, mod.local.get(from, i32)),
                    mod.local.set(from, mod.local.get(to, i32)),
                    mod.local.set(to, mod.local.get(tmp, i32)),
                ], binaryen.none),
            ),
            mod.local.set(byteLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
            mod.if(
                mod.i32.or(
                    mod.i32.eq(mod.local.get(from, i32), mod.local.get(to, i32)),
                    mod.i32.le_s(mod.local.get(byteLen, i32), mod.i32.const(0)),
                ),
                returnEmpty(),
            ),
            mod.local.set(i, mod.i32.const(0)),
            mod.local.set(chars, mod.i32.const(0)),
            mod.local.set(startByte, mod.i32.const(-1)),
            mod.local.set(leadFFFD, mod.i32.const(0)),
            mod.local.set(trailFFFD, mod.i32.const(0)),
            findStart,
            mod.if(
                mod.i32.and(
                    mod.i32.ge_s(mod.local.get(startByte, i32), mod.local.get(byteLen, i32)),
                    mod.i32.eqz(mod.local.get(leadFFFD, i32)),
                ),
                returnEmpty(),
            ),
            findEnd,
            mod.local.set(copyLen, mod.i32.sub(mod.local.get(endByte, i32), mod.local.get(startByte, i32))),
            mod.if(
                mod.i32.lt_s(mod.local.get(copyLen, i32), mod.i32.const(0)),
                mod.local.set(copyLen, mod.i32.const(0)),
            ),
            mod.local.set(
                outLen,
                mod.i32.add(
                    mod.local.get(copyLen, i32),
                    mod.i32.mul(
                        mod.i32.add(mod.local.get(leadFFFD, i32), mod.local.get(trailFFFD, i32)),
                        mod.i32.const(3),
                    ),
                ),
            ),
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outLen, i32))], i32)),
            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outLen, i32)),
            mod.local.set(dst, mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4))),
            mod.if(
                mod.local.get(leadFFFD, i32),
                mod.block(null, [
                    mod.i32.store8(0, 0, mod.local.get(dst, i32), mod.i32.const(0xEF)),
                    mod.i32.store8(1, 0, mod.local.get(dst, i32), mod.i32.const(0xBF)),
                    mod.i32.store8(2, 0, mod.local.get(dst, i32), mod.i32.const(0xBD)),
                    mod.local.set(dst, mod.i32.add(mod.local.get(dst, i32), mod.i32.const(3))),
                ], binaryen.none),
            ),
            mod.if(
                mod.i32.gt_s(mod.local.get(copyLen, i32), mod.i32.const(0)),
                mod.block(null, [
                    mod.mem.copy(
                        mod.local.get(dst, i32),
                        mod.i32.add(mod.i32.add(mod.local.get(sPtr, i32), mod.i32.const(4)), mod.local.get(startByte, i32)),
                        mod.local.get(copyLen, i32),
                    ),
                    mod.local.set(dst, mod.i32.add(mod.local.get(dst, i32), mod.local.get(copyLen, i32))),
                ], binaryen.none),
            ),
            mod.if(
                mod.local.get(trailFFFD, i32),
                mod.block(null, [
                    mod.i32.store8(0, 0, mod.local.get(dst, i32), mod.i32.const(0xEF)),
                    mod.i32.store8(1, 0, mod.local.get(dst, i32), mod.i32.const(0xBF)),
                    mod.i32.store8(2, 0, mod.local.get(dst, i32), mod.i32.const(0xBD)),
                ], binaryen.none),
            ),
        ], binaryen.none),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "substring",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

// =============================================================================
// Round 2 WASM-Native String Builtins
// =============================================================================

/** Fold an ASCII uppercase byte local (A-Z, 65..90) to lowercase (a-z, 97..122). */
function foldAsciiLowerLocal(mod: binaryen.Module, localIdx: number): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.if(
        mod.i32.and(
            mod.i32.ge_s(mod.local.get(localIdx, i32), mod.i32.const(65)),
            mod.i32.le_s(mod.local.get(localIdx, i32), mod.i32.const(90)),
        ),
        mod.i32.add(mod.local.get(localIdx, i32), mod.i32.const(32)),
        mod.local.get(localIdx, i32),
    );
}

/** Check whether byte local is ASCII whitespace (0x20, 0x09..0x0D). */
function isAsciiWhitespaceLocal(mod: binaryen.Module, localIdx: number): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.i32.or(
        mod.i32.eq(mod.local.get(localIdx, i32), mod.i32.const(0x20)),
        mod.i32.and(
            mod.i32.ge_s(mod.local.get(localIdx, i32), mod.i32.const(0x09)),
            mod.i32.le_s(mod.local.get(localIdx, i32), mod.i32.const(0x0D)),
        ),
    );
}

/**
 * Check whether 3 UTF-8 byte locals form a JS whitespace / BOM sequence:
 * - U+FEFF (BOM):              EF BB BF
 * - U+3000 (Ideographic):      E3 80 80
 * - U+1680 (Ogham):            E1 9A 80
 * - U+2000..U+200A, 2028/2029/202F: E2 80 [80..8A, A8, A9, AF]
 * - U+205F (MMSP):             E2 81 9F
 */
function isUtf8ThreeByteWhitespace(
    mod: binaryen.Module,
    b0Local: number,
    b1Local: number,
    b2Local: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const eq = (loc: number, val: number) => mod.i32.eq(mod.local.get(loc, i32), mod.i32.const(val));
    const isBom = mod.i32.and(eq(b0Local, 0xEF), mod.i32.and(eq(b1Local, 0xBB), eq(b2Local, 0xBF)));
    const isIdeo = mod.i32.and(eq(b0Local, 0xE3), mod.i32.and(eq(b1Local, 0x80), eq(b2Local, 0x80)));
    const isOgham = mod.i32.and(eq(b0Local, 0xE1), mod.i32.and(eq(b1Local, 0x9A), eq(b2Local, 0x80)));
    const isE280 = mod.i32.and(
        eq(b0Local, 0xE2),
        mod.i32.and(
            eq(b1Local, 0x80),
            mod.i32.or(
                mod.i32.and(
                    mod.i32.ge_s(mod.local.get(b2Local, i32), mod.i32.const(0x80)),
                    mod.i32.le_s(mod.local.get(b2Local, i32), mod.i32.const(0x8A)),
                ),
                mod.i32.or(eq(b2Local, 0xA8), mod.i32.or(eq(b2Local, 0xA9), eq(b2Local, 0xAF))),
            ),
        ),
    );
    const isMmsp = mod.i32.and(eq(b0Local, 0xE2), mod.i32.and(eq(b1Local, 0x81), eq(b2Local, 0x9F)));
    return mod.i32.or(isBom, mod.i32.or(isIdeo, mod.i32.or(isOgham, mod.i32.or(isE280, isMmsp))));
}

/**
 * string_trim(sPtr: i32) -> i32
 * Trims leading and trailing ASCII and Unicode whitespace (matching JS String.prototype.trim).
 * Handles both static strings and growable COW strings ([len:i32][bytes...]).
 */
export function generateStringTrim(mod: binaryen.Module): void {
    // Params: sPtr=0
    // Locals: byteLen=1, start=2, end=3, b0=4, b1=5, b2=6, outLen=7, resPtr=8
    const sPtr = 0, byteLen = 1, start = 2, end = 3, b0 = 4, b1 = 5, b2 = 6, outLen = 7, resPtr = 8;
    const i32 = binaryen.i32;

    const leadLoop = mod.block("__st_lead_done", [
        mod.loop("__st_lead_loop", mod.block(null, [
            mod.br("__st_lead_done", mod.i32.ge_s(mod.local.get(start, i32), mod.local.get(byteLen, i32))),
            mod.local.set(b0, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(start, i32)))),
            mod.if(
                isAsciiWhitespaceLocal(mod, b0),
                mod.block(null, [
                    mod.local.set(start, mod.i32.add(mod.local.get(start, i32), mod.i32.const(1))),
                    mod.br("__st_lead_loop"),
                ], binaryen.none),
            ),
            mod.if(
                mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(0xC2)),
                mod.if(
                    mod.i32.lt_s(mod.i32.add(mod.local.get(start, i32), mod.i32.const(1)), mod.local.get(byteLen, i32)),
                    mod.if(
                        mod.i32.eq(
                            mod.i32.load8_u(5, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(start, i32))),
                            mod.i32.const(0xA0),
                        ),
                        mod.block(null, [
                            mod.local.set(start, mod.i32.add(mod.local.get(start, i32), mod.i32.const(2))),
                            mod.br("__st_lead_loop"),
                        ], binaryen.none),
                    ),
                ),
            ),
            mod.if(
                mod.i32.lt_s(mod.i32.add(mod.local.get(start, i32), mod.i32.const(2)), mod.local.get(byteLen, i32)),
                mod.block(null, [
                    mod.local.set(b1, mod.i32.load8_u(5, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(start, i32)))),
                    mod.local.set(b2, mod.i32.load8_u(6, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(start, i32)))),
                    mod.if(
                        isUtf8ThreeByteWhitespace(mod, b0, b1, b2),
                        mod.block(null, [
                            mod.local.set(start, mod.i32.add(mod.local.get(start, i32), mod.i32.const(3))),
                            mod.br("__st_lead_loop"),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),
        ], binaryen.none)),
    ], binaryen.none);

    const trailLoop = mod.block("__st_trail_done", [
        mod.loop("__st_trail_loop", mod.block(null, [
            mod.br("__st_trail_done", mod.i32.le_s(mod.local.get(end, i32), mod.local.get(start, i32))),
            mod.local.set(
                b2,
                mod.i32.load8_u(
                    4, 0,
                    mod.i32.add(mod.local.get(sPtr, i32), mod.i32.sub(mod.local.get(end, i32), mod.i32.const(1))),
                ),
            ),
            mod.if(
                isAsciiWhitespaceLocal(mod, b2),
                mod.block(null, [
                    mod.local.set(end, mod.i32.sub(mod.local.get(end, i32), mod.i32.const(1))),
                    mod.br("__st_trail_loop"),
                ], binaryen.none),
            ),
            mod.if(
                mod.i32.eq(mod.local.get(b2, i32), mod.i32.const(0xA0)),
                mod.if(
                    mod.i32.ge_s(mod.i32.sub(mod.local.get(end, i32), mod.local.get(start, i32)), mod.i32.const(2)),
                    mod.if(
                        mod.i32.eq(
                            mod.i32.load8_u(
                                4, 0,
                                mod.i32.add(mod.local.get(sPtr, i32), mod.i32.sub(mod.local.get(end, i32), mod.i32.const(2))),
                            ),
                            mod.i32.const(0xC2),
                        ),
                        mod.block(null, [
                            mod.local.set(end, mod.i32.sub(mod.local.get(end, i32), mod.i32.const(2))),
                            mod.br("__st_trail_loop"),
                        ], binaryen.none),
                    ),
                ),
            ),
            mod.if(
                mod.i32.ge_s(mod.i32.sub(mod.local.get(end, i32), mod.local.get(start, i32)), mod.i32.const(3)),
                mod.block(null, [
                    mod.local.set(
                        b0,
                        mod.i32.load8_u(
                            4, 0,
                            mod.i32.add(mod.local.get(sPtr, i32), mod.i32.sub(mod.local.get(end, i32), mod.i32.const(3))),
                        ),
                    ),
                    mod.local.set(
                        b1,
                        mod.i32.load8_u(
                            4, 0,
                            mod.i32.add(mod.local.get(sPtr, i32), mod.i32.sub(mod.local.get(end, i32), mod.i32.const(2))),
                        ),
                    ),
                    mod.if(
                        isUtf8ThreeByteWhitespace(mod, b0, b1, b2),
                        mod.block(null, [
                            mod.local.set(end, mod.i32.sub(mod.local.get(end, i32), mod.i32.const(3))),
                            mod.br("__st_trail_loop"),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),
        ], binaryen.none)),
    ], binaryen.none);

    const body = mod.block(null, [
        mod.local.set(byteLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(start, mod.i32.const(0)),
        leadLoop,
        mod.local.set(end, mod.local.get(byteLen, i32)),
        trailLoop,
        mod.local.set(outLen, mod.i32.sub(mod.local.get(end, i32), mod.local.get(start, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outLen, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outLen, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(outLen, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
                mod.i32.add(mod.i32.add(mod.local.get(sPtr, i32), mod.i32.const(4)), mod.local.get(start, i32)),
                mod.local.get(outLen, i32),
            ),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "string_trim",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * toUpperCase(sPtr: i32) -> i32
 * Converts ASCII a-z to A-Z while preserving all UTF-8 non-ASCII bytes cleanly.
 */
export function generateToUpperCase(mod: binaryen.Module): void {
    // Params: sPtr=0; Locals: byteLen=1, resPtr=2, i=3, b=4
    const sPtr = 0, byteLen = 1, resPtr = 2, i = 3, b = 4;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(byteLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(byteLen, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(byteLen, i32)),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(byteLen, i32), mod.i32.const(0)),
            mod.loop("__tou_loop", mod.block(null, [
                mod.local.set(b, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32)))),
                mod.if(
                    mod.i32.and(
                        mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(97)),
                        mod.i32.le_s(mod.local.get(b, i32), mod.i32.const(122)),
                    ),
                    mod.local.set(b, mod.i32.sub(mod.local.get(b, i32), mod.i32.const(32))),
                ),
                mod.i32.store8(4, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(i, i32)), mod.local.get(b, i32)),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__tou_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32))),
            ], binaryen.none)),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "toUpperCase",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

/**
 * toLowerCase(sPtr: i32) -> i32
 * Converts ASCII A-Z to a-z while preserving all UTF-8 non-ASCII bytes cleanly.
 */
export function generateToLowerCase(mod: binaryen.Module): void {
    // Params: sPtr=0; Locals: byteLen=1, resPtr=2, i=3, b=4
    const sPtr = 0, byteLen = 1, resPtr = 2, i = 3, b = 4;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(byteLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(byteLen, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(byteLen, i32)),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(byteLen, i32), mod.i32.const(0)),
            mod.loop("__tol_loop", mod.block(null, [
                mod.local.set(b, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32)))),
                mod.if(
                    mod.i32.and(
                        mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(65)),
                        mod.i32.le_s(mod.local.get(b, i32), mod.i32.const(90)),
                    ),
                    mod.local.set(b, mod.i32.add(mod.local.get(b, i32), mod.i32.const(32))),
                ),
                mod.i32.store8(4, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(i, i32)), mod.local.get(b, i32)),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__tol_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(byteLen, i32))),
            ], binaryen.none)),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "toLowerCase",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

/**
 * string_startsWith(sPtr: i32, pPtr: i32) -> i32 (Bool)
 * Exact UTF-8 byte-prefix check.
 */
export function generateStringStartsWith(mod: binaryen.Module): void {
    // Params: sPtr=0, pPtr=1; Locals: sLen=2, pLen=3, i=4, res=5
    const sPtr = 0, pPtr = 1, sLen = 2, pLen = 3, i = 4, res = 5;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(sLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(pLen, mod.i32.load(0, 0, mod.local.get(pPtr, i32))),
        mod.local.set(res, mod.i32.const(1)),
        mod.block("__ssw_done", [
            mod.if(
                mod.i32.gt_s(mod.local.get(pLen, i32), mod.local.get(sLen, i32)),
                mod.block(null, [
                    mod.local.set(res, mod.i32.const(0)),
                    mod.br("__ssw_done"),
                ], binaryen.none),
            ),
            mod.br("__ssw_done", mod.i32.le_s(mod.local.get(pLen, i32), mod.i32.const(0))),
            mod.local.set(i, mod.i32.const(0)),
            mod.loop("__ssw_loop", mod.block(null, [
                mod.if(
                    mod.i32.ne(
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32))),
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(pPtr, i32), mod.local.get(i, i32))),
                    ),
                    mod.block(null, [
                        mod.local.set(res, mod.i32.const(0)),
                        mod.br("__ssw_done"),
                    ], binaryen.none),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__ssw_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(pLen, i32))),
            ], binaryen.none)),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "string_startsWith",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

/**
 * string_endsWith(sPtr: i32, sufPtr: i32) -> i32 (Bool)
 * Exact UTF-8 byte-suffix check.
 */
export function generateStringEndsWith(mod: binaryen.Module): void {
    // Params: sPtr=0, sufPtr=1; Locals: sLen=2, sufLen=3, offset=4, i=5, res=6
    const sPtr = 0, sufPtr = 1, sLen = 2, sufLen = 3, offset = 4, i = 5, res = 6;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(sLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(sufLen, mod.i32.load(0, 0, mod.local.get(sufPtr, i32))),
        mod.local.set(res, mod.i32.const(1)),
        mod.block("__sew_done", [
            mod.if(
                mod.i32.gt_s(mod.local.get(sufLen, i32), mod.local.get(sLen, i32)),
                mod.block(null, [
                    mod.local.set(res, mod.i32.const(0)),
                    mod.br("__sew_done"),
                ], binaryen.none),
            ),
            mod.br("__sew_done", mod.i32.le_s(mod.local.get(sufLen, i32), mod.i32.const(0))),
            mod.local.set(offset, mod.i32.sub(mod.local.get(sLen, i32), mod.local.get(sufLen, i32))),
            mod.local.set(i, mod.i32.const(0)),
            mod.loop("__sew_loop", mod.block(null, [
                mod.if(
                    mod.i32.ne(
                        mod.i32.load8_u(
                            4, 0,
                            mod.i32.add(
                                mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(offset, i32)),
                                mod.local.get(i, i32),
                            ),
                        ),
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sufPtr, i32), mod.local.get(i, i32))),
                    ),
                    mod.block(null, [
                        mod.local.set(res, mod.i32.const(0)),
                        mod.br("__sew_done"),
                    ], binaryen.none),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__sew_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(sufLen, i32))),
            ], binaryen.none)),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "string_endsWith",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32],
        body,
    );
}

// =============================================================================
// 8-Byte i64 SWAR Substring Search Helpers (Inline IR — Single WASM Function)
// =============================================================================

const SWAR_STR_LO_ONE = 0x0101010101010101n;
const SWAR_STR_HI_BIT = 0x8080808080808080n;
const SWAR_STR_CI_OR = 0x2020202020202020n;

interface SwarScanLocals {
    hPtr: number;
    limit: number;
    i: number;
    firstByte: number;
    bcast64: number;
    swarX: number;
    swarHz: number;
    lo32: number;
    orMask64?: number;
    orMask32?: number;
}

interface NeedleVerifyLocals {
    hPtr: number;
    nPtr: number;
    nLen: number;
    i: number;
    j: number;
    midEnd: number;
    needleW0: number;
    needleTailW: number;
}

/**
 * Hoist `needle[0]`, its 8-lane `i64` SWAR broadcast, and (for `nLen >= 4`) the
 * first and last 4-byte words of `needle` outside the search loop.
 */
function emitHoistNeedleMeta(
    mod: binaryen.Module,
    nPtr: number,
    nLen: number,
    firstByte: number,
    bcast64: number,
    needleW0: number,
    needleTailW: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(firstByte, mod.i32.load8_u(4, 0, mod.local.get(nPtr, i32))),
        mod.local.set(
            bcast64,
            mod.i64.mul(
                mod.i64.extend_u.i32(mod.local.get(firstByte, i32)),
                i64Const(mod, SWAR_STR_LO_ONE),
            ),
        ),
        mod.if(
            mod.i32.ge_s(mod.local.get(nLen, i32), mod.i32.const(4)),
            mod.block(null, [
                mod.local.set(needleW0, mod.i32.load(4, 0, mod.local.get(nPtr, i32))),
                mod.local.set(
                    needleTailW,
                    mod.i32.load(0, 0, mod.i32.add(mod.local.get(nPtr, i32), mod.local.get(nLen, i32))),
                ),
            ], binaryen.none),
        ),
    ], binaryen.none);
}

/**
 * Advance `L.i` to the next byte offset `<= L.limit` whose byte matches
 * `L.firstByte` (or case-insensitively with optional `orMask64`/`orMask32`),
 * using an 8-byte `i64` SWAR broadcast scan over `[i .. limit - 7]` and a
 * <= 7-byte scalar tail. Breaks to `notFoundLabel` if no byte matches.
 */
function emitSwarFindFirstByte(
    mod: binaryen.Module,
    L: SwarScanLocals,
    pfx: string,
    notFoundLabel: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const foundLabel = `${pfx}_fb_found`;
    const swarLoop = `${pfx}_fb_swar`;
    const tailLoop = `${pfx}_fb_tail`;

    const loadedWord = mod.i64.load(4, 0, mod.i32.add(mod.local.get(L.hPtr, i32), mod.local.get(L.i, i32)));
    const foldedWord = L.orMask64 !== undefined
        ? mod.i64.or(loadedWord, mod.local.get(L.orMask64, i64))
        : loadedWord;

    const loadedByte = mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(L.hPtr, i32), mod.local.get(L.i, i32)));
    const foldedByte = L.orMask32 !== undefined
        ? mod.i32.or(loadedByte, mod.local.get(L.orMask32, i32))
        : loadedByte;

    return mod.block(foundLabel, [
        mod.if(
            mod.i32.le_s(mod.i32.add(mod.local.get(L.i, i32), mod.i32.const(7)), mod.local.get(L.limit, i32)),
            mod.loop(swarLoop, mod.block(null, [
                mod.local.set(L.swarX, mod.i64.xor(foldedWord, mod.local.get(L.bcast64, i64))),
                mod.local.set(
                    L.swarHz,
                    mod.i64.and(
                        mod.i64.and(
                            mod.i64.sub(mod.local.get(L.swarX, i64), i64Const(mod, SWAR_STR_LO_ONE)),
                            mod.i64.xor(mod.local.get(L.swarX, i64), mod.i64.const(-1, -1)),
                        ),
                        i64Const(mod, SWAR_STR_HI_BIT),
                    ),
                ),
                mod.if(
                    mod.i64.ne(mod.local.get(L.swarHz, i64), mod.i64.const(0, 0)),
                    mod.block(null, [
                        mod.local.set(L.lo32, mod.i32.wrap.i64(mod.local.get(L.swarHz, i64))),
                        mod.if(
                            mod.i32.eqz(mod.local.get(L.lo32, i32)),
                            mod.block(null, [
                                mod.local.set(L.i, mod.i32.add(mod.local.get(L.i, i32), mod.i32.const(4))),
                                mod.local.set(
                                    L.lo32,
                                    mod.i32.wrap.i64(mod.i64.shr_u(mod.local.get(L.swarHz, i64), mod.i64.const(32, 0))),
                                ),
                            ], binaryen.none),
                        ),
                        mod.if(
                            mod.i32.eqz(mod.i32.and(mod.local.get(L.lo32, i32), mod.i32.const(0xFFFF))),
                            mod.block(null, [
                                mod.local.set(L.i, mod.i32.add(mod.local.get(L.i, i32), mod.i32.const(2))),
                                mod.local.set(L.lo32, mod.i32.shr_u(mod.local.get(L.lo32, i32), mod.i32.const(16))),
                            ], binaryen.none),
                        ),
                        mod.if(
                            mod.i32.eqz(mod.i32.and(mod.local.get(L.lo32, i32), mod.i32.const(0xFF))),
                            mod.local.set(L.i, mod.i32.add(mod.local.get(L.i, i32), mod.i32.const(1))),
                        ),
                        mod.br(foundLabel),
                    ], binaryen.none),
                ),
                mod.local.set(L.i, mod.i32.add(mod.local.get(L.i, i32), mod.i32.const(8))),
                mod.br(
                    swarLoop,
                    mod.i32.le_s(mod.i32.add(mod.local.get(L.i, i32), mod.i32.const(7)), mod.local.get(L.limit, i32)),
                ),
            ], binaryen.none)),
        ),
        mod.if(
            mod.i32.le_s(mod.local.get(L.i, i32), mod.local.get(L.limit, i32)),
            mod.loop(tailLoop, mod.block(null, [
                mod.br(foundLabel, mod.i32.eq(foldedByte, mod.local.get(L.firstByte, i32))),
                mod.local.set(L.i, mod.i32.add(mod.local.get(L.i, i32), mod.i32.const(1))),
                mod.br(tailLoop, mod.i32.le_s(mod.local.get(L.i, i32), mod.local.get(L.limit, i32))),
            ], binaryen.none)),
        ),
        mod.br(notFoundLabel),
    ], binaryen.none);
}

/**
 * Verify bytes `1 .. nLen - 1` of `haystack[i .. i + nLen)` against `needle`
 * after `haystack[i] == needle[0]` has already matched, using word-parallel
 * `i32`/`i64` loads for `nLen >= 4` and direct byte loads for `nLen == 2..3`.
 * Breaks to `mismatchLabel` on mismatch; falls through on full match.
 */
function emitVerifyNeedleAtI(
    mod: binaryen.Module,
    L: NeedleVerifyLocals,
    pfx: string,
    mismatchLabel: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const midLoop = `${pfx}_ver_mid`;
    const hiAddr = (): binaryen.ExpressionRef =>
        mod.i32.add(mod.local.get(L.hPtr, i32), mod.local.get(L.i, i32));

    return mod.if(
        mod.i32.gt_s(mod.local.get(L.nLen, i32), mod.i32.const(1)),
        mod.if(
            mod.i32.ge_s(mod.local.get(L.nLen, i32), mod.i32.const(4)),
            mod.block(null, [
                mod.br(
                    mismatchLabel,
                    mod.i32.ne(mod.i32.load(4, 0, hiAddr()), mod.local.get(L.needleW0, i32)),
                ),
                mod.br(
                    mismatchLabel,
                    mod.i32.ne(
                        mod.i32.load(0, 0, mod.i32.add(hiAddr(), mod.local.get(L.nLen, i32))),
                        mod.local.get(L.needleTailW, i32),
                    ),
                ),
                mod.if(
                    mod.i32.gt_s(mod.local.get(L.nLen, i32), mod.i32.const(8)),
                    mod.block(null, [
                        mod.local.set(L.midEnd, mod.i32.sub(mod.local.get(L.nLen, i32), mod.i32.const(4))),
                        mod.local.set(L.j, mod.i32.const(4)),
                        mod.if(
                            mod.i32.le_s(mod.i32.add(mod.local.get(L.j, i32), mod.i32.const(8)), mod.local.get(L.midEnd, i32)),
                            mod.loop(midLoop, mod.block(null, [
                                mod.br(
                                    mismatchLabel,
                                    mod.i64.ne(
                                        mod.i64.load(4, 0, mod.i32.add(hiAddr(), mod.local.get(L.j, i32))),
                                        mod.i64.load(4, 0, mod.i32.add(mod.local.get(L.nPtr, i32), mod.local.get(L.j, i32))),
                                    ),
                                ),
                                mod.local.set(L.j, mod.i32.add(mod.local.get(L.j, i32), mod.i32.const(8))),
                                mod.br(
                                    midLoop,
                                    mod.i32.le_s(mod.i32.add(mod.local.get(L.j, i32), mod.i32.const(8)), mod.local.get(L.midEnd, i32)),
                                ),
                            ], binaryen.none)),
                        ),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(L.j, i32), mod.local.get(L.midEnd, i32)),
                            mod.block(null, [
                                mod.br(
                                    mismatchLabel,
                                    mod.i32.ne(
                                        mod.i32.load(4, 0, mod.i32.add(hiAddr(), mod.local.get(L.j, i32))),
                                        mod.i32.load(4, 0, mod.i32.add(mod.local.get(L.nPtr, i32), mod.local.get(L.j, i32))),
                                    ),
                                ),
                                mod.if(
                                    mod.i32.lt_s(mod.i32.add(mod.local.get(L.j, i32), mod.i32.const(4)), mod.local.get(L.midEnd, i32)),
                                    mod.br(
                                        mismatchLabel,
                                        mod.i32.ne(
                                            mod.i32.load(0, 0, mod.i32.add(hiAddr(), mod.local.get(L.midEnd, i32))),
                                            mod.i32.load(0, 0, mod.i32.add(mod.local.get(L.nPtr, i32), mod.local.get(L.midEnd, i32))),
                                        ),
                                    ),
                                ),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.br(
                    mismatchLabel,
                    mod.i32.ne(
                        mod.i32.load8_u(5, 0, hiAddr()),
                        mod.i32.load8_u(5, 0, mod.local.get(L.nPtr, i32)),
                    ),
                ),
                mod.if(
                    mod.i32.eq(mod.local.get(L.nLen, i32), mod.i32.const(3)),
                    mod.br(
                        mismatchLabel,
                        mod.i32.ne(
                            mod.i32.load8_u(6, 0, hiAddr()),
                            mod.i32.load8_u(6, 0, mod.local.get(L.nPtr, i32)),
                        ),
                    ),
                ),
            ], binaryen.none),
        ),
    );
}

/**
 * Advance `scanLocals.i` to the next full exact match `<= limit` using 8-byte
 * `i64` SWAR first-byte scanning + word-parallel verification, or break to
 * `notFoundLabel` when no match exists in `[i .. limit]`.
 */
function emitFindNextExactMatch(
    mod: binaryen.Module,
    scanLocals: SwarScanLocals,
    verifyLocals: NeedleVerifyLocals,
    pfx: string,
    notFoundLabel: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const matchedLabel = `${pfx}_matched`;
    const searchLoop = `${pfx}_srch`;
    const mismatchLabel = `${pfx}_mis`;

    return mod.block(matchedLabel, [
        mod.loop(searchLoop, mod.block(null, [
            emitSwarFindFirstByte(mod, scanLocals, pfx, notFoundLabel),
            mod.block(mismatchLabel, [
                emitVerifyNeedleAtI(mod, verifyLocals, pfx, mismatchLabel),
                mod.br(matchedLabel),
            ], binaryen.none),
            mod.local.set(scanLocals.i, mod.i32.add(mod.local.get(scanLocals.i, i32), mod.i32.const(1))),
            mod.br(searchLoop, mod.i32.le_s(mod.local.get(scanLocals.i, i32), mod.local.get(scanLocals.limit, i32))),
            mod.br(notFoundLabel),
        ], binaryen.none)),
    ], binaryen.none);
}

/**
 * string_contains(hPtr: i32, nPtr: i32) -> i32 (Bool)
 * Exact UTF-8 byte substring search using an 8-byte `i64` SWAR first-byte scan
 * and word-parallel `i32`/`i64` verification (0 calls, 0 allocations).
 */
export function generateStringContains(mod: binaryen.Module): void {
    // Params: hPtr=0, nPtr=1
    // Locals (i32): hLen=2, nLen=3, limit=4, firstByte=5, i=6, j=7, midEnd=8, needleW0=9, needleTailW=10, lo32=11, found=12
    // Locals (i64): bcast64=13, swarX=14, swarHz=15
    const hPtr = 0, nPtr = 1;
    const hLen = 2, nLen = 3, limit = 4, firstByte = 5, i = 6, j = 7, midEnd = 8;
    const needleW0 = 9, needleTailW = 10, lo32 = 11, found = 12;
    const bcast64 = 13, swarX = 14, swarHz = 15;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;

    const body = mod.block(null, [
        mod.local.set(hLen, mod.i32.load(0, 0, mod.local.get(hPtr, i32))),
        mod.local.set(nLen, mod.i32.load(0, 0, mod.local.get(nPtr, i32))),
        mod.local.set(found, mod.i32.const(0)),
        mod.block("__sc_done", [
            mod.if(
                mod.i32.le_s(mod.local.get(nLen, i32), mod.i32.const(0)),
                mod.block(null, [
                    mod.local.set(found, mod.i32.const(1)),
                    mod.br("__sc_done"),
                ], binaryen.none),
            ),
            mod.br("__sc_done", mod.i32.gt_s(mod.local.get(nLen, i32), mod.local.get(hLen, i32))),
            mod.local.set(limit, mod.i32.sub(mod.local.get(hLen, i32), mod.local.get(nLen, i32))),
            emitHoistNeedleMeta(mod, nPtr, nLen, firstByte, bcast64, needleW0, needleTailW),
            mod.local.set(i, mod.i32.const(0)),
            emitFindNextExactMatch(
                mod,
                { hPtr, limit, i, firstByte, bcast64, swarX, swarHz, lo32 },
                { hPtr, nPtr, nLen, i, j, midEnd, needleW0, needleTailW },
                "__sc",
                "__sc_done",
            ),
            mod.local.set(found, mod.i32.const(1)),
        ], binaryen.none),
        mod.local.get(found, i32),
    ], i32);

    mod.addFunction(
        "string_contains",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i64, i64, i64],
        body,
    );
}

/**
 * string_indexOf(hPtr: i32, nPtr: i32) -> i32
 * Exact UTF-16 code-unit index matching JS String.prototype.indexOf
 * (-1 if not found, 0 if needle is empty), using an 8-byte `i64` SWAR
 * first-byte scan, word-parallel verification, and 8-byte ASCII fast-skip.
 */
export function generateStringIndexOf(mod: binaryen.Module): void {
    // Params: hPtr=0, nPtr=1
    // Locals (i32): hLen=2, nLen=3, limit=4, firstByte=5, i=6, j=7, midEnd=8, needleW0=9,
    //               needleTailW=10, lo32=11, matchByte=12, k=13, chars=14, b=15
    // Locals (i64): bcast64=16, swarX=17, swarHz=18
    const hPtr = 0, nPtr = 1;
    const hLen = 2, nLen = 3, limit = 4, firstByte = 5, i = 6, j = 7, midEnd = 8;
    const needleW0 = 9, needleTailW = 10, lo32 = 11, matchByte = 12, k = 13, chars = 14, b = 15;
    const bcast64 = 16, swarX = 17, swarHz = 18;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;

    const byteSearch = mod.block("__sio_search_done", [
        mod.if(
            mod.i32.le_s(mod.local.get(nLen, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(matchByte, mod.i32.const(0)),
                mod.br("__sio_search_done"),
            ], binaryen.none),
        ),
        mod.br("__sio_search_done", mod.i32.gt_s(mod.local.get(nLen, i32), mod.local.get(hLen, i32))),
        mod.local.set(limit, mod.i32.sub(mod.local.get(hLen, i32), mod.local.get(nLen, i32))),
        emitHoistNeedleMeta(mod, nPtr, nLen, firstByte, bcast64, needleW0, needleTailW),
        mod.local.set(i, mod.i32.const(0)),
        emitFindNextExactMatch(
            mod,
            { hPtr, limit, i, firstByte, bcast64, swarX, swarHz, lo32 },
            { hPtr, nPtr, nLen, i, j, midEnd, needleW0, needleTailW },
            "__sio",
            "__sio_search_done",
        ),
        mod.local.set(matchByte, mod.local.get(i, i32)),
    ], binaryen.none);

    const utf16Count = mod.block(null, [
        mod.local.set(k, mod.i32.const(0)),
        mod.local.set(chars, mod.i32.const(0)),
        mod.block("__sio_ascii_done", [
            mod.loop("__sio_ascii_loop", mod.block(null, [
                mod.br(
                    "__sio_ascii_done",
                    mod.i32.gt_s(mod.i32.add(mod.local.get(k, i32), mod.i32.const(8)), mod.local.get(matchByte, i32)),
                ),
                mod.br(
                    "__sio_ascii_done",
                    mod.i64.ne(
                        mod.i64.and(
                            mod.i64.load(4, 0, mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(k, i32))),
                            i64Const(mod, SWAR_STR_HI_BIT),
                        ),
                        mod.i64.const(0, 0),
                    ),
                ),
                mod.local.set(k, mod.i32.add(mod.local.get(k, i32), mod.i32.const(8))),
                mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(8))),
                mod.br("__sio_ascii_loop"),
            ], binaryen.none)),
        ], binaryen.none),
        mod.if(
            mod.i32.lt_s(mod.local.get(k, i32), mod.local.get(matchByte, i32)),
            mod.loop("__sio_utf8_loop", mod.block(null, [
                mod.local.set(b, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(k, i32)))),
                mod.if(
                    mod.i32.lt_s(mod.local.get(b, i32), mod.i32.const(0x80)),
                    mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                    mod.if(
                        mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(0xF0)),
                        mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(2))),
                        mod.if(
                            mod.i32.ge_s(mod.local.get(b, i32), mod.i32.const(0xC0)),
                            mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(1))),
                        ),
                    ),
                ),
                mod.local.set(k, mod.i32.add(mod.local.get(k, i32), mod.i32.const(1))),
                mod.br("__sio_utf8_loop", mod.i32.lt_s(mod.local.get(k, i32), mod.local.get(matchByte, i32))),
            ], binaryen.none)),
        ),
        mod.local.get(chars, i32),
    ], i32);

    const body = mod.block(null, [
        mod.local.set(hLen, mod.i32.load(0, 0, mod.local.get(hPtr, i32))),
        mod.local.set(nLen, mod.i32.load(0, 0, mod.local.get(nPtr, i32))),
        mod.local.set(matchByte, mod.i32.const(-1)),
        byteSearch,
        mod.if(
            mod.i32.le_s(mod.local.get(matchByte, i32), mod.i32.const(0)),
            mod.local.get(matchByte, i32),
            utf16Count,
        ),
    ], i32);

    mod.addFunction(
        "string_indexOf",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i64, i64, i64],
        body,
    );
}

/**
 * string_contains_ci(hPtr: i32, nPtr: i32) -> i32 (Bool)
 * ASCII case-insensitive substring check (0 host imports, 0 calls) using an
 * 8-byte `i64` SWAR first-byte scan and 4-byte word-prefiltered verification.
 */
export function generateStringContainsCi(mod: binaryen.Module): void {
    // Params: hPtr=0, nPtr=1
    // Locals (i32): hLen=2, nLen=3, limit=4, firstN=5, orMask32=6, i=7, j=8,
    //               bh=9, bn=10, diff=11, lo32=12, found=13, k=14
    // Locals (i64): bcast64=15, orMask64=16, swarX=17, swarHz=18
    const hPtr = 0, nPtr = 1;
    const hLen = 2, nLen = 3, limit = 4, firstN = 5, orMask32 = 6, i = 7, j = 8;
    const bh = 9, bn = 10, diff = 11, lo32 = 12, found = 13, k = 14;
    const bcast64 = 15, orMask64 = 16, swarX = 17, swarHz = 18;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const NON_CASE_MASK = -538976289; // ~0x20202020 = 0xDFDFDFDF as signed i32

    const hiAddr = (): binaryen.ExpressionRef =>
        mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(i, i32));

    const body = mod.block(null, [
        mod.local.set(hLen, mod.i32.load(0, 0, mod.local.get(hPtr, i32))),
        mod.local.set(nLen, mod.i32.load(0, 0, mod.local.get(nPtr, i32))),
        mod.local.set(found, mod.i32.const(0)),
        mod.block("__scci_done", [
            mod.if(
                mod.i32.le_s(mod.local.get(nLen, i32), mod.i32.const(0)),
                mod.block(null, [
                    mod.local.set(found, mod.i32.const(1)),
                    mod.br("__scci_done"),
                ], binaryen.none),
            ),
            mod.br("__scci_done", mod.i32.gt_s(mod.local.get(nLen, i32), mod.local.get(hLen, i32))),
            mod.local.set(limit, mod.i32.sub(mod.local.get(hLen, i32), mod.local.get(nLen, i32))),
            mod.local.set(bn, mod.i32.load8_u(4, 0, mod.local.get(nPtr, i32))),
            mod.local.set(firstN, foldAsciiLowerLocal(mod, bn)),
            mod.local.set(
                bcast64,
                mod.i64.mul(
                    mod.i64.extend_u.i32(mod.local.get(firstN, i32)),
                    i64Const(mod, SWAR_STR_LO_ONE),
                ),
            ),
            // If firstN is an ASCII letter 'a'..'z', (b | 0x20) == firstN matches both 'A' and 'a';
            // otherwise orMask = 0 so only exact byte firstN matches.
            mod.if(
                mod.i32.le_u(mod.i32.sub(mod.local.get(firstN, i32), mod.i32.const(97)), mod.i32.const(25)),
                mod.block(null, [
                    mod.local.set(orMask32, mod.i32.const(0x20)),
                    mod.local.set(orMask64, i64Const(mod, SWAR_STR_CI_OR)),
                ], binaryen.none),
                mod.block(null, [
                    mod.local.set(orMask32, mod.i32.const(0)),
                    mod.local.set(orMask64, mod.i64.const(0, 0)),
                ], binaryen.none),
            ),
            mod.local.set(i, mod.i32.const(0)),
            mod.loop("__scci_outer", mod.block(null, [
                emitSwarFindFirstByte(
                    mod,
                    { hPtr, limit, i, firstByte: firstN, bcast64, swarX, swarHz, lo32, orMask64, orMask32 },
                    "__scci",
                    "__scci_done",
                ),
                mod.block("__scci_mismatch", [
                    mod.if(
                        mod.i32.gt_s(mod.local.get(nLen, i32), mod.i32.const(1)),
                        mod.block(null, [
                            mod.if(
                                mod.i32.ge_s(mod.local.get(nLen, i32), mod.i32.const(4)),
                                mod.block(null, [
                                    mod.local.set(j, mod.i32.const(0)),
                                    mod.loop("__scci_w4_lp", mod.block(null, [
                                        mod.local.set(
                                            diff,
                                            mod.i32.xor(
                                                mod.i32.load(4, 0, mod.i32.add(hiAddr(), mod.local.get(j, i32))),
                                                mod.i32.load(4, 0, mod.i32.add(mod.local.get(nPtr, i32), mod.local.get(j, i32))),
                                            ),
                                        ),
                                        mod.if(
                                            mod.i32.ne(mod.local.get(diff, i32), mod.i32.const(0)),
                                            mod.block(null, [
                                                mod.br(
                                                    "__scci_mismatch",
                                                    mod.i32.ne(
                                                        mod.i32.and(mod.local.get(diff, i32), mod.i32.const(NON_CASE_MASK)),
                                                        mod.i32.const(0),
                                                    ),
                                                ),
                                                mod.local.set(k, mod.i32.const(0)),
                                                mod.loop("__scci_w4_chk", mod.block(null, [
                                                    mod.local.set(
                                                        bh,
                                                        mod.i32.load8_u(
                                                            4, 0,
                                                            mod.i32.add(mod.i32.add(hiAddr(), mod.local.get(j, i32)), mod.local.get(k, i32)),
                                                        ),
                                                    ),
                                                    mod.local.set(
                                                        bn,
                                                        mod.i32.load8_u(
                                                            4, 0,
                                                            mod.i32.add(mod.i32.add(mod.local.get(nPtr, i32), mod.local.get(j, i32)), mod.local.get(k, i32)),
                                                        ),
                                                    ),
                                                    mod.if(
                                                        mod.i32.ne(mod.local.get(bh, i32), mod.local.get(bn, i32)),
                                                        mod.br(
                                                            "__scci_mismatch",
                                                            mod.i32.gt_u(
                                                                mod.i32.sub(mod.i32.or(mod.local.get(bh, i32), mod.i32.const(32)), mod.i32.const(97)),
                                                                mod.i32.const(25),
                                                            ),
                                                        ),
                                                    ),
                                                    mod.local.set(k, mod.i32.add(mod.local.get(k, i32), mod.i32.const(1))),
                                                    mod.br("__scci_w4_chk", mod.i32.lt_s(mod.local.get(k, i32), mod.i32.const(4))),
                                                ], binaryen.none)),
                                            ], binaryen.none),
                                        ),
                                        mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(4))),
                                        mod.br(
                                            "__scci_w4_lp",
                                            mod.i32.le_s(mod.i32.add(mod.local.get(j, i32), mod.i32.const(4)), mod.local.get(nLen, i32)),
                                        ),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                mod.local.set(j, mod.i32.const(1)),
                            ),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32)),
                                mod.loop("__scci_inner", mod.block(null, [
                                    mod.local.set(
                                        bh,
                                        mod.i32.load8_u(4, 0, mod.i32.add(hiAddr(), mod.local.get(j, i32))),
                                    ),
                                    mod.local.set(
                                        bn,
                                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(nPtr, i32), mod.local.get(j, i32))),
                                    ),
                                    mod.if(
                                        mod.i32.ne(mod.local.get(bh, i32), mod.local.get(bn, i32)),
                                        mod.br(
                                            "__scci_mismatch",
                                            mod.i32.or(
                                                mod.i32.ne(mod.i32.xor(mod.local.get(bh, i32), mod.local.get(bn, i32)), mod.i32.const(32)),
                                                mod.i32.gt_u(
                                                    mod.i32.sub(mod.i32.or(mod.local.get(bh, i32), mod.i32.const(32)), mod.i32.const(97)),
                                                    mod.i32.const(25),
                                                ),
                                            ),
                                        ),
                                    ),
                                    mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                                    mod.br("__scci_inner", mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32))),
                                ], binaryen.none)),
                            ),
                        ], binaryen.none),
                    ),
                    mod.local.set(found, mod.i32.const(1)),
                    mod.br("__scci_done"),
                ], binaryen.none),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__scci_outer", mod.i32.le_s(mod.local.get(i, i32), mod.local.get(limit, i32))),
            ], binaryen.none)),
        ], binaryen.none),
        mod.local.get(found, i32),
    ], i32);

    mod.addFunction(
        "string_contains_ci",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i64, i64, i64, i64],
        body,
    );
}

/**
 * string_glob_match(sPtr: i32, pPtr: i32) -> i32 (Bool)
 * Case-insensitive ASCII glob supporting '*' (0+ chars) and '?' (1 char).
 * Iterative two-pointer algorithm: O(N*M) worst case, O(1) space, zero recursion.
 */
export function generateStringGlobMatch(mod: binaryen.Module): void {
    // Params: sPtr=0, pPtr=1
    // Locals: sLen=2, pLen=3, si=4, pi=5, starIdx=6, matchIdx=7, sc=8, pc=9, step=10, res=11
    const sPtr = 0, pPtr = 1;
    const sLen = 2, pLen = 3, si = 4, pi = 5, starIdx = 6, matchIdx = 7, sc = 8, pc = 9, step = 10, res = 11;
    const i32 = binaryen.i32;

    const advanceUtf8Idx = (idxLocal: number): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(sc, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(idxLocal, i32)))),
        mod.local.set(
            step,
            mod.if(
                mod.i32.lt_s(mod.local.get(sc, i32), mod.i32.const(0x80)),
                mod.i32.const(1),
                mod.if(
                    mod.i32.ge_s(mod.local.get(sc, i32), mod.i32.const(0xF0)),
                    mod.i32.const(4),
                    mod.if(
                        mod.i32.ge_s(mod.local.get(sc, i32), mod.i32.const(0xE0)),
                        mod.i32.const(3),
                        mod.if(
                            mod.i32.ge_s(mod.local.get(sc, i32), mod.i32.const(0xC0)),
                            mod.i32.const(2),
                            mod.i32.const(1),
                        ),
                    ),
                ),
            ),
        ),
        mod.local.set(idxLocal, mod.i32.add(mod.local.get(idxLocal, i32), mod.local.get(step, i32))),
        mod.if(
            mod.i32.gt_s(mod.local.get(idxLocal, i32), mod.local.get(sLen, i32)),
            mod.local.set(idxLocal, mod.local.get(sLen, i32)),
        ),
    ], binaryen.none);

    const backtrackStarOrFail = (): binaryen.ExpressionRef => mod.if(
        mod.i32.ne(mod.local.get(starIdx, i32), mod.i32.const(-1)),
        mod.block(null, [
            mod.local.set(pi, mod.i32.add(mod.local.get(starIdx, i32), mod.i32.const(1))),
            advanceUtf8Idx(matchIdx),
            mod.local.set(si, mod.local.get(matchIdx, i32)),
        ], binaryen.none),
        mod.br("__sgm_done"),
    );

    const body = mod.block(null, [
        mod.local.set(sLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(pLen, mod.i32.load(0, 0, mod.local.get(pPtr, i32))),
        mod.local.set(si, mod.i32.const(0)),
        mod.local.set(pi, mod.i32.const(0)),
        mod.local.set(starIdx, mod.i32.const(-1)),
        mod.local.set(matchIdx, mod.i32.const(0)),
        mod.local.set(res, mod.i32.const(0)),
        mod.block("__sgm_done", [
            mod.if(
                mod.i32.lt_s(mod.local.get(si, i32), mod.local.get(sLen, i32)),
                mod.loop("__sgm_loop", mod.block(null, [
                    mod.if(
                        mod.i32.lt_s(mod.local.get(pi, i32), mod.local.get(pLen, i32)),
                        mod.block(null, [
                            mod.local.set(
                                pc,
                                mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(pPtr, i32), mod.local.get(pi, i32))),
                            ),
                            mod.if(
                                mod.i32.eq(mod.local.get(pc, i32), mod.i32.const(42)), // '*'
                                mod.block(null, [
                                    mod.local.set(starIdx, mod.local.get(pi, i32)),
                                    mod.local.set(matchIdx, mod.local.get(si, i32)),
                                    mod.local.set(pi, mod.i32.add(mod.local.get(pi, i32), mod.i32.const(1))),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.eq(mod.local.get(pc, i32), mod.i32.const(63)), // '?'
                                    mod.block(null, [
                                        advanceUtf8Idx(si),
                                        mod.local.set(pi, mod.i32.add(mod.local.get(pi, i32), mod.i32.const(1))),
                                    ], binaryen.none),
                                    mod.block(null, [
                                        mod.local.set(
                                            sc,
                                            mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(si, i32))),
                                        ),
                                        mod.if(
                                            mod.i32.eq(foldAsciiLowerLocal(mod, sc), foldAsciiLowerLocal(mod, pc)),
                                            mod.block(null, [
                                                mod.local.set(si, mod.i32.add(mod.local.get(si, i32), mod.i32.const(1))),
                                                mod.local.set(pi, mod.i32.add(mod.local.get(pi, i32), mod.i32.const(1))),
                                            ], binaryen.none),
                                            backtrackStarOrFail(),
                                        ),
                                    ], binaryen.none),
                                ),
                            ),
                        ], binaryen.none),
                        backtrackStarOrFail(),
                    ),
                    mod.br("__sgm_loop", mod.i32.lt_s(mod.local.get(si, i32), mod.local.get(sLen, i32))),
                ], binaryen.none)),
            ),
            // Consume any trailing '*' in pattern
            mod.block("__sgm_trail_done", [
                mod.loop("__sgm_trail_loop", mod.block(null, [
                    mod.br("__sgm_trail_done", mod.i32.ge_s(mod.local.get(pi, i32), mod.local.get(pLen, i32))),
                    mod.br(
                        "__sgm_trail_done",
                        mod.i32.ne(
                            mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(pPtr, i32), mod.local.get(pi, i32))),
                            mod.i32.const(42),
                        ),
                    ),
                    mod.local.set(pi, mod.i32.add(mod.local.get(pi, i32), mod.i32.const(1))),
                    mod.br("__sgm_trail_loop"),
                ], binaryen.none)),
            ], binaryen.none),
            mod.local.set(res, mod.i32.eq(mod.local.get(pi, i32), mod.local.get(pLen, i32))),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "string_glob_match",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

// =============================================================================
// Round 2 WASM-Native Math Builtins
// =============================================================================

/**
 * abs(x: i32) -> i32
 */
export function generateMathAbs(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "abs",
        binaryen.createType([i32]),
        i32,
        [],
        mod.if(
            mod.i32.lt_s(mod.local.get(0, i32), mod.i32.const(0)),
            mod.i32.sub(mod.i32.const(0), mod.local.get(0, i32)),
            mod.local.get(0, i32),
        ),
    );
}

/**
 * min(a: i32, b: i32) -> i32
 */
export function generateMathMin(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "min",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.if(
            mod.i32.lt_s(mod.local.get(0, i32), mod.local.get(1, i32)),
            mod.local.get(0, i32),
            mod.local.get(1, i32),
        ),
    );
}

/**
 * max(a: i32, b: i32) -> i32
 */
export function generateMathMax(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "max",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.if(
            mod.i32.gt_s(mod.local.get(0, i32), mod.local.get(1, i32)),
            mod.local.get(0, i32),
            mod.local.get(1, i32),
        ),
    );
}

/**
 * Shared self-contained WASM MVP builder for floor/ceil/round (f64 -> i32).
 * Uses exact 31-step bit search in [-2^31, 2^31) with modulo-2^32 reduction
 * for larger finite floats, matching JS `(Math.floor|ceil|round(x) | 0)`
 * without trapping on NaN/Infinity/overflow and staying 100% compatible with
 * both native WebAssembly and the pure-JS wasm-interpreter.
 */
function generateF64ToI32Rounding(
    mod: binaryen.Module,
    name: "floor" | "ceil" | "round",
): void {
    // Params: x=0 (f64)
    // Locals: r=1 (f64), q=2 (i32), res=3 (i32), step=4 (i32), cand=5 (i32), qVal=6 (f64)
    const x = 0, r = 1, q = 2, res = 3, step = 4, cand = 5, qVal = 6;
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;

    const emitBitSearchFloor = (valLocal: number, outLocal: number, loopLabel: string): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(
                outLocal,
                mod.if(
                    mod.f64.ge(mod.local.get(valLocal, f64), mod.f64.const(0.0)),
                    mod.i32.const(0),
                    mod.i32.const(-2147483648),
                ),
            ),
            mod.local.set(step, mod.i32.const(0x40000000)),
            mod.loop(loopLabel, mod.block(null, [
                mod.local.set(cand, mod.i32.add(mod.local.get(outLocal, i32), mod.local.get(step, i32))),
                mod.if(
                    mod.f64.le(mod.f64.convert_s.i32(mod.local.get(cand, i32)), mod.local.get(valLocal, f64)),
                    mod.local.set(outLocal, mod.local.get(cand, i32)),
                ),
                mod.local.set(step, mod.i32.shr_u(mod.local.get(step, i32), mod.i32.const(1))),
                mod.br(loopLabel, mod.i32.ne(mod.local.get(step, i32), mod.i32.const(0))),
            ], binaryen.none)),
        ], binaryen.none);

    const modeAdjust: binaryen.ExpressionRef[] = [];
    if (name === "ceil") {
        modeAdjust.push(
            mod.if(
                mod.f64.lt(mod.f64.convert_s.i32(mod.local.get(res, i32)), mod.local.get(r, f64)),
                mod.local.set(res, mod.i32.add(mod.local.get(res, i32), mod.i32.const(1))),
            ),
        );
    } else if (name === "round") {
        // Exact JS Math.round semantics: half-way rounds toward +Infinity
        // (0.5 -> 1, -0.5 -> 0, -1.5 -> -1, 0.49999999999999994 -> 0).
        // Because res = floor(r) is exact, r - f64(res) is exact in [0, 1).
        modeAdjust.push(
            mod.if(
                mod.f64.ge(
                    mod.f64.sub(mod.local.get(r, f64), mod.f64.convert_s.i32(mod.local.get(res, i32))),
                    mod.f64.const(0.5),
                ),
                mod.local.set(res, mod.i32.add(mod.local.get(res, i32), mod.i32.const(1))),
            ),
        );
    }

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(0)),
        mod.block(`__m_${name}_done`, [
            // NaN or ±Infinity: (x - x) != 0.0 -> return 0
            mod.br(
                `__m_${name}_done`,
                mod.f64.ne(mod.f64.sub(mod.local.get(x, f64), mod.local.get(x, f64)), mod.f64.const(0.0)),
            ),
            // |x| >= 2^63 -> return 0
            mod.br(`__m_${name}_done`, mod.f64.ge(mod.local.get(x, f64), mod.f64.const(9223372036854775808.0))),
            mod.br(`__m_${name}_done`, mod.f64.lt(mod.local.get(x, f64), mod.f64.const(-9223372036854775808.0))),
            mod.local.set(r, mod.local.get(x, f64)),
            // Range reduction modulo 2^32 for finite values outside [-2^31, 2^31)
            mod.if(
                mod.i32.or(
                    mod.f64.ge(mod.local.get(r, f64), mod.f64.const(2147483648.0)),
                    mod.f64.lt(mod.local.get(r, f64), mod.f64.const(-2147483648.0)),
                ),
                mod.block(null, [
                    mod.local.set(qVal, mod.f64.div(mod.local.get(r, f64), mod.f64.const(4294967296.0))),
                    emitBitSearchFloor(qVal, q, `__m_${name}_qloop`),
                    mod.local.set(
                        r,
                        mod.f64.sub(
                            mod.local.get(r, f64),
                            mod.f64.mul(mod.f64.convert_s.i32(mod.local.get(q, i32)), mod.f64.const(4294967296.0)),
                        ),
                    ),
                    mod.if(
                        mod.f64.ge(mod.local.get(r, f64), mod.f64.const(2147483648.0)),
                        mod.local.set(r, mod.f64.sub(mod.local.get(r, f64), mod.f64.const(4294967296.0))),
                    ),
                    mod.if(
                        mod.f64.lt(mod.local.get(r, f64), mod.f64.const(-2147483648.0)),
                        mod.local.set(r, mod.f64.add(mod.local.get(r, f64), mod.f64.const(4294967296.0))),
                    ),
                ], binaryen.none),
            ),
            emitBitSearchFloor(r, res, `__m_${name}_floop`),
            ...modeAdjust,
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        name,
        binaryen.createType([f64]),
        i32,
        [f64, i32, i32, i32, i32, f64],
        body,
    );
}

/**
 * floor(x: f64) -> i32
 */
export function generateMathFloor(mod: binaryen.Module): void {
    generateF64ToI32Rounding(mod, "floor");
}

/**
 * ceil(x: f64) -> i32
 */
export function generateMathCeil(mod: binaryen.Module): void {
    generateF64ToI32Rounding(mod, "ceil");
}

/**
 * round(x: f64) -> i32
 */
export function generateMathRound(mod: binaryen.Module): void {
    generateF64ToI32Rounding(mod, "round");
}

// =============================================================================
// Round 3 WASM-Native Builtins (Zero Host Imports)
// =============================================================================

/** Construct an i64.const expression from a signed JavaScript bigint. */
function i64Const(mod: binaryen.Module, value: bigint): binaryen.ExpressionRef {
    const low = Number(value & 0xFFFFFFFFn) | 0;
    const high = Number((value >> 32n) & 0xFFFFFFFFn) | 0;
    return mod.i64.const(low, high);
}

/** Allocate and populate a constant ASCII string `[len:i32][bytes...]` on the heap. */
function emitAllocAsciiString(
    mod: binaryen.Module,
    ptrLocal: number,
    text: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const stmts: binaryen.ExpressionRef[] = [
        mod.local.set(ptrLocal, mod.call("__alloc", [mod.i32.const(4 + text.length)], i32)),
        mod.i32.store(0, 0, mod.local.get(ptrLocal, i32), mod.i32.const(text.length)),
    ];
    for (let idx = 0; idx < text.length; idx++) {
        stmts.push(
            mod.i32.store8(4 + idx, 0, mod.local.get(ptrLocal, i32), mod.i32.const(text.charCodeAt(idx))),
        );
    }
    return mod.block(null, stmts, binaryen.none);
}

/**
 * Check if string `[len][bytes]` at `ptrLocal` (with length cached in `lenLocal`)
 * equals a known ASCII literal string.
 */
function emitStrEqLiteral(
    mod: binaryen.Module,
    ptrLocal: number,
    lenLocal: number,
    literal: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    let cond: binaryen.ExpressionRef = mod.i32.eq(mod.local.get(lenLocal, i32), mod.i32.const(literal.length));
    for (let idx = 0; idx < literal.length; idx++) {
        cond = mod.if(
            cond,
            mod.i32.eq(
                mod.i32.load8_u(4 + idx, 0, mod.local.get(ptrLocal, i32)),
                mod.i32.const(literal.charCodeAt(idx)),
            ),
            mod.i32.const(0),
        );
    }
    return cond;
}

/** Write 3-byte ASCII short month ("Jan".."Dec") for 1-indexed `monthLocal` at `dstPtrExpr`. */
function emitWriteShortMonth(
    mod: binaryen.Module,
    dstPtrLocal: number,
    monthLocal: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const write3 = (m: string): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.i32.store8(0, 0, mod.local.get(dstPtrLocal, i32), mod.i32.const(m.charCodeAt(0))),
            mod.i32.store8(1, 0, mod.local.get(dstPtrLocal, i32), mod.i32.const(m.charCodeAt(1))),
            mod.i32.store8(2, 0, mod.local.get(dstPtrLocal, i32), mod.i32.const(m.charCodeAt(2))),
        ], binaryen.none);

    let chain: binaryen.ExpressionRef = write3(months[11]!);
    for (let m = 11; m >= 1; m--) {
        chain = mod.if(
            mod.i32.eq(mod.local.get(monthLocal, i32), mod.i32.const(m)),
            write3(months[m - 1]!),
            chain,
        );
    }
    return chain;
}

// =============================================================================
// Round 3a: Numeric Casts (Zero Host Imports)
// =============================================================================

/**
 * intToFloat(x: i32) -> f64
 */
export function generateIntToFloat(mod: binaryen.Module): void {
    mod.addFunction(
        "intToFloat",
        binaryen.createType([binaryen.i32]),
        binaryen.f64,
        [],
        mod.f64.convert_s.i32(mod.local.get(0, binaryen.i32)),
    );
}

/**
 * floatToInt(x: f64) -> i32
 * Exact JS `(Math.trunc(x) | 0)` parity: NaN/±Infinity -> 0, truncates toward
 * zero, wraps finite floats outside i32 range modulo 2^32 without trapping.
 */
export function generateFloatToInt(mod: binaryen.Module): void {
    // Params: x=0 (f64); Locals: t=1 (f64), res=2 (i32)
    const x = 0, t = 1, res = 2;
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(0)),
        mod.block("__fti_done", [
            // NaN or ±Infinity: (x - x) != 0.0 -> return 0
            mod.br(
                "__fti_done",
                mod.f64.ne(mod.f64.sub(mod.local.get(x, f64), mod.local.get(x, f64)), mod.f64.const(0.0)),
            ),
            mod.local.set(t, mod.f64.trunc(mod.local.get(x, f64))),
            // Fast path: [-2^63, 2^63) fits in i64 without saturation distortion
            mod.if(
                mod.i32.and(
                    mod.f64.ge(mod.local.get(t, f64), mod.f64.const(-9223372036854775808.0)),
                    mod.f64.lt(mod.local.get(t, f64), mod.f64.const(9223372036854775808.0)),
                ),
                mod.block(null, [
                    mod.local.set(res, mod.i32.wrap.i64(mod.i64.trunc_s_sat.f64(mod.local.get(t, f64)))),
                    mod.br("__fti_done"),
                ], binaryen.none),
            ),
            // Large finite floats |t| >= 2^63: reduce modulo 2^32
            mod.local.set(
                t,
                mod.f64.sub(
                    mod.local.get(t, f64),
                    mod.f64.mul(
                        mod.f64.trunc(mod.f64.div(mod.local.get(t, f64), mod.f64.const(4294967296.0))),
                        mod.f64.const(4294967296.0),
                    ),
                ),
            ),
            mod.local.set(res, mod.i32.wrap.i64(mod.i64.trunc_s_sat.f64(mod.local.get(t, f64)))),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "floatToInt",
        binaryen.createType([f64]),
        i32,
        [f64, i32],
        body,
    );
}

/**
 * intToInt64(x: i32) -> i64
 */
export function generateIntToInt64(mod: binaryen.Module): void {
    mod.addFunction(
        "intToInt64",
        binaryen.createType([binaryen.i32]),
        binaryen.i64,
        [],
        mod.i64.extend_s.i32(mod.local.get(0, binaryen.i32)),
    );
}

/**
 * int64ToInt(x: i64) -> i32
 */
export function generateInt64ToInt(mod: binaryen.Module): void {
    mod.addFunction(
        "int64ToInt",
        binaryen.createType([binaryen.i64]),
        binaryen.i32,
        [],
        mod.i32.wrap.i64(mod.local.get(0, binaryen.i64)),
    );
}

/**
 * int64ToFloat(x: i64) -> f64
 */
export function generateInt64ToFloat(mod: binaryen.Module): void {
    mod.addFunction(
        "int64ToFloat",
        binaryen.createType([binaryen.i64]),
        binaryen.f64,
        [],
        mod.f64.convert_s.i64(mod.local.get(0, binaryen.i64)),
    );
}

// =============================================================================
// Round 3b: Math & Bitwise Builtins (Zero Host Imports)
// =============================================================================

/**
 * sqrt(x: f64) -> f64
 */
export function generateMathSqrt(mod: binaryen.Module): void {
    mod.addFunction(
        "sqrt",
        binaryen.createType([binaryen.f64]),
        binaryen.f64,
        [],
        mod.f64.sqrt(mod.local.get(0, binaryen.f64)),
    );
}

/**
 * pow(base: i32, exp: i32) -> i32
 * Binary integer exponentiation matching `(Math.pow(base, exp) | 0)` across
 * positive, zero, and negative exponents.
 */
export function generateMathPow(mod: binaryen.Module): void {
    // Params: base=0, exp=1; Locals: res=2, b=3, e=4
    const base = 0, exp = 1, res = 2, b = 3, e = 4;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(1)),
        mod.block("__pow_done", [
            mod.br("__pow_done", mod.i32.eqz(mod.local.get(exp, i32))),
            mod.if(
                mod.i32.lt_s(mod.local.get(exp, i32), mod.i32.const(0)),
                mod.block(null, [
                    mod.if(
                        mod.i32.eq(mod.local.get(base, i32), mod.i32.const(1)),
                        mod.local.set(res, mod.i32.const(1)),
                        mod.if(
                            mod.i32.eq(mod.local.get(base, i32), mod.i32.const(-1)),
                            mod.local.set(
                                res,
                                mod.if(
                                    mod.i32.and(mod.local.get(exp, i32), mod.i32.const(1)),
                                    mod.i32.const(-1),
                                    mod.i32.const(1),
                                ),
                            ),
                            mod.local.set(res, mod.i32.const(0)),
                        ),
                    ),
                    mod.br("__pow_done"),
                ], binaryen.none),
            ),
            mod.local.set(b, mod.local.get(base, i32)),
            mod.local.set(e, mod.local.get(exp, i32)),
            mod.loop("__pow_loop", mod.block(null, [
                mod.if(
                    mod.i32.and(mod.local.get(e, i32), mod.i32.const(1)),
                    mod.local.set(res, mod.i32.mul(mod.local.get(res, i32), mod.local.get(b, i32))),
                ),
                mod.local.set(e, mod.i32.shr_u(mod.local.get(e, i32), mod.i32.const(1))),
                mod.if(
                    mod.i32.ne(mod.local.get(e, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(b, mod.i32.mul(mod.local.get(b, i32), mod.local.get(b, i32))),
                        mod.br("__pow_loop"),
                    ], binaryen.none),
                ),
            ], binaryen.none)),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "pow",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32],
        body,
    );
}

/**
 * bit_and(a: i32, b: i32) -> i32
 */
export function generateBitAnd(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "bit_and",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.i32.and(mod.local.get(0, i32), mod.local.get(1, i32)),
    );
}

/**
 * bit_or(a: i32, b: i32) -> i32
 */
export function generateBitOr(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "bit_or",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.i32.or(mod.local.get(0, i32), mod.local.get(1, i32)),
    );
}

/**
 * bit_xor(a: i32, b: i32) -> i32
 */
export function generateBitXor(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "bit_xor",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.i32.xor(mod.local.get(0, i32), mod.local.get(1, i32)),
    );
}

/**
 * bit_not(a: i32) -> i32
 */
export function generateBitNot(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "bit_not",
        binaryen.createType([i32]),
        i32,
        [],
        mod.i32.xor(mod.local.get(0, i32), mod.i32.const(-1)),
    );
}

/**
 * bit_shl(a: i32, n: i32) -> i32
 */
export function generateBitShl(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "bit_shl",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.i32.shl(mod.local.get(0, i32), mod.local.get(1, i32)),
    );
}

/**
 * bit_shr(a: i32, n: i32) -> i32
 */
export function generateBitShr(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "bit_shr",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.i32.shr_s(mod.local.get(0, i32), mod.local.get(1, i32)),
    );
}

/**
 * bit_ushr(a: i32, n: i32) -> i32
 */
export function generateBitUshr(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "bit_ushr",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.i32.shr_u(mod.local.get(0, i32), mod.local.get(1, i32)),
    );
}

// =============================================================================
// Round 3c: String & Formatting Builtins (Zero Host Imports)
// =============================================================================

/**
 * int64ToString(x: i64) -> i32
 * Signed 64-bit decimal formatting using negative-domain division/remainder
 * so INT64_MIN (-9223372036854775808) never overflows.
 */
export function generateInt64ToString(mod: binaryen.Module): void {
    // Params: x=0 (i64); Locals: isNeg=1 (i32), v=2 (i64), resPtr=3 (i32), pos=4 (i32), len=5 (i32)
    const x = 0, isNeg = 1, v = 2, resPtr = 3, pos = 4, len = 5;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;

    const body = mod.block(null, [
        mod.local.set(isNeg, mod.i64.lt_s(mod.local.get(x, i64), i64Const(mod, 0n))),
        mod.local.set(
            v,
            mod.if(
                mod.i64.gt_s(mod.local.get(x, i64), i64Const(mod, 0n)),
                mod.i64.sub(i64Const(mod, 0n), mod.local.get(x, i64)),
                mod.local.get(x, i64),
            ),
        ),
        // 4-byte length + max 20 bytes ("-9223372036854775808") = 24 bytes <= 28 bytes
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(28)], i32)),
        mod.local.set(pos, mod.i32.const(28)),
        mod.loop("__i64s_loop", mod.block(null, [
            mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.i32.const(1))),
            mod.i32.store8(
                0, 0,
                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
                mod.i32.sub(
                    mod.i32.const(48),
                    mod.i32.wrap.i64(mod.i64.rem_s(mod.local.get(v, i64), i64Const(mod, 10n))),
                ),
            ),
            mod.local.set(v, mod.i64.div_s(mod.local.get(v, i64), i64Const(mod, 10n))),
            mod.br("__i64s_loop", mod.i64.ne(mod.local.get(v, i64), i64Const(mod, 0n))),
        ], binaryen.none)),
        mod.if(
            mod.local.get(isNeg, i32),
            mod.block(null, [
                mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.i32.const(1))),
                mod.i32.store8(
                    0, 0,
                    mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
                    mod.i32.const(45), // '-'
                ),
            ], binaryen.none),
        ),
        mod.local.set(len, mod.i32.sub(mod.i32.const(28), mod.local.get(pos, i32))),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(len, i32)),
        mod.mem.copy(
            mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
            mod.local.get(len, i32),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "int64ToString",
        binaryen.createType([i64]),
        i32,
        [i32, i64, i32, i32, i32],
        body,
    );
}

/**
 * boolToString(b: i32) -> i32
 * Allocates `"true"` or `"false"` on the WASM heap via `__alloc`.
 */
export function generateBoolToString(mod: binaryen.Module): void {
    // Params: b=0 (i32); Locals: resPtr=1 (i32)
    const b = 0, resPtr = 1;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.if(
            mod.local.get(b, i32),
            emitAllocAsciiString(mod, resPtr, "true"),
            emitAllocAsciiString(mod, resPtr, "false"),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "boolToString",
        binaryen.createType([i32]),
        i32,
        [i32],
        body,
    );
}

/**
 * floatToString(x: f64) -> i32
 * Pure-WASM shortest-round-trip decimal formatting matching JS `String(x)`:
 * handles NaN, ±Infinity, ±0, exact integers without `.0`, normal decimals
 * with trimmed trailing zeros, and ECMAScript scientific notation for
 * exponents `< -6` or `>= 21`.
 */
export function generateFloatToString(mod: binaryen.Module): void {
    // Params: x=0 (f64)
    // Locals:
    //   resPtr=1 (i32), isNeg=2 (i32), ax=3 (f64), scaled=4 (f64), exp10=5 (i32),
    //   d=6 (i32), shift=7 (i32), p10=8 (f64), pBase=9 (f64), pExp=10 (i32),
    //   cand=11 (i64), found=12 (i32), numDigits=13 (i32), tmp64=14 (i64),
    //   outPos=15 (i32), i=16 (i32), n=17 (i32), absExp=18 (i32), scratchPos=19 (i32)
    const x = 0;
    const resPtr = 1, isNeg = 2, ax = 3, scaled = 4, exp10 = 5;
    const d = 6, shift = 7, p10 = 8, pBase = 9, pExp = 10;
    const cand = 11, found = 12, numDigits = 13, tmp64 = 14;
    const outPos = 15, i = 16, n = 17, absExp = 18, scratchPos = 19;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;

    const emitPow10 = (expExpr: binaryen.ExpressionRef, loopLabel: string): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(p10, mod.f64.const(1.0)),
            mod.local.set(pBase, mod.f64.const(10.0)),
            mod.local.set(pExp, expExpr),
            mod.if(
                mod.i32.gt_s(mod.local.get(pExp, i32), mod.i32.const(0)),
                mod.loop(loopLabel, mod.block(null, [
                    mod.if(
                        mod.i32.and(mod.local.get(pExp, i32), mod.i32.const(1)),
                        mod.local.set(p10, mod.f64.mul(mod.local.get(p10, f64), mod.local.get(pBase, f64))),
                    ),
                    mod.local.set(pExp, mod.i32.shr_u(mod.local.get(pExp, i32), mod.i32.const(1))),
                    mod.if(
                        mod.i32.ne(mod.local.get(pExp, i32), mod.i32.const(0)),
                        mod.block(null, [
                            mod.local.set(pBase, mod.f64.mul(mod.local.get(pBase, f64), mod.local.get(pBase, f64))),
                            mod.br(loopLabel),
                        ], binaryen.none),
                    ),
                ], binaryen.none)),
            ),
        ], binaryen.none);

    const writeOutByte = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.i32.store8(
                4, 0,
                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(outPos, i32)),
                byteExpr,
            ),
            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(1))),
        ], binaryen.none);

    // Scratch digits live at resPtr + 44 .. resPtr + 63 (right-aligned up to offset 64, then moved to 44)
    const getDigit = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load8_u(44, 0, mod.i32.add(mod.local.get(resPtr, i32), idxExpr));

    const body = mod.block(null, [
        mod.block("__f2s_done", [
            // NaN
            mod.if(
                mod.f64.ne(mod.local.get(x, f64), mod.local.get(x, f64)),
                mod.block(null, [
                    emitAllocAsciiString(mod, resPtr, "NaN"),
                    mod.br("__f2s_done"),
                ], binaryen.none),
            ),
            // +Infinity
            mod.if(
                mod.f64.gt(mod.local.get(x, f64), mod.f64.const(1.7976931348623157e+308)),
                mod.block(null, [
                    emitAllocAsciiString(mod, resPtr, "Infinity"),
                    mod.br("__f2s_done"),
                ], binaryen.none),
            ),
            // -Infinity
            mod.if(
                mod.f64.lt(mod.local.get(x, f64), mod.f64.const(-1.7976931348623157e+308)),
                mod.block(null, [
                    emitAllocAsciiString(mod, resPtr, "-Infinity"),
                    mod.br("__f2s_done"),
                ], binaryen.none),
            ),
            // +0.0 or -0.0 -> "0"
            mod.if(
                mod.f64.eq(mod.local.get(x, f64), mod.f64.const(0.0)),
                mod.block(null, [
                    emitAllocAsciiString(mod, resPtr, "0"),
                    mod.br("__f2s_done"),
                ], binaryen.none),
            ),

            mod.local.set(isNeg, mod.f64.lt(mod.local.get(x, f64), mod.f64.const(0.0))),
            mod.local.set(ax, mod.f64.abs(mod.local.get(x, f64))),
            mod.local.set(scaled, mod.local.get(ax, f64)),
            mod.local.set(exp10, mod.i32.const(0)),

            // Normalize scaled into [1.0, 10.0) to determine decimal exponent exp10
            mod.if(
                mod.f64.ge(mod.local.get(scaled, f64), mod.f64.const(1e16)),
                mod.loop("__f2s_hi16", mod.block(null, [
                    mod.local.set(scaled, mod.f64.div(mod.local.get(scaled, f64), mod.f64.const(1e16))),
                    mod.local.set(exp10, mod.i32.add(mod.local.get(exp10, i32), mod.i32.const(16))),
                    mod.br("__f2s_hi16", mod.f64.ge(mod.local.get(scaled, f64), mod.f64.const(1e16))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.ge(mod.local.get(scaled, f64), mod.f64.const(1e4)),
                mod.loop("__f2s_hi4", mod.block(null, [
                    mod.local.set(scaled, mod.f64.div(mod.local.get(scaled, f64), mod.f64.const(1e4))),
                    mod.local.set(exp10, mod.i32.add(mod.local.get(exp10, i32), mod.i32.const(4))),
                    mod.br("__f2s_hi4", mod.f64.ge(mod.local.get(scaled, f64), mod.f64.const(1e4))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.ge(mod.local.get(scaled, f64), mod.f64.const(10.0)),
                mod.loop("__f2s_hi1", mod.block(null, [
                    mod.local.set(scaled, mod.f64.div(mod.local.get(scaled, f64), mod.f64.const(10.0))),
                    mod.local.set(exp10, mod.i32.add(mod.local.get(exp10, i32), mod.i32.const(1))),
                    mod.br("__f2s_hi1", mod.f64.ge(mod.local.get(scaled, f64), mod.f64.const(10.0))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.lt(mod.local.get(scaled, f64), mod.f64.const(1e-16)),
                mod.loop("__f2s_lo16", mod.block(null, [
                    mod.local.set(scaled, mod.f64.mul(mod.local.get(scaled, f64), mod.f64.const(1e16))),
                    mod.local.set(exp10, mod.i32.sub(mod.local.get(exp10, i32), mod.i32.const(16))),
                    mod.br("__f2s_lo16", mod.f64.lt(mod.local.get(scaled, f64), mod.f64.const(1e-16))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.lt(mod.local.get(scaled, f64), mod.f64.const(1e-4)),
                mod.loop("__f2s_lo4", mod.block(null, [
                    mod.local.set(scaled, mod.f64.mul(mod.local.get(scaled, f64), mod.f64.const(1e4))),
                    mod.local.set(exp10, mod.i32.sub(mod.local.get(exp10, i32), mod.i32.const(4))),
                    mod.br("__f2s_lo4", mod.f64.lt(mod.local.get(scaled, f64), mod.f64.const(1e-4))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.lt(mod.local.get(scaled, f64), mod.f64.const(1.0)),
                mod.loop("__f2s_lo1", mod.block(null, [
                    mod.local.set(scaled, mod.f64.mul(mod.local.get(scaled, f64), mod.f64.const(10.0))),
                    mod.local.set(exp10, mod.i32.sub(mod.local.get(exp10, i32), mod.i32.const(1))),
                    mod.br("__f2s_lo1", mod.f64.lt(mod.local.get(scaled, f64), mod.f64.const(1.0))),
                ], binaryen.none)),
            ),

            // Find shortest significant decimal integer `cand` (1..17 digits) that round-trips to `ax`
            mod.local.set(found, mod.i32.const(0)),
            mod.local.set(cand, i64Const(mod, 0n)),
            mod.local.set(d, mod.i32.const(1)),
            mod.block("__f2s_find_done", [
                mod.loop("__f2s_find_loop", mod.block(null, [
                    mod.local.set(shift, mod.i32.sub(mod.i32.sub(mod.local.get(d, i32), mod.i32.const(1)), mod.local.get(exp10, i32))),
                    mod.if(
                        mod.i32.and(
                            mod.i32.ge_s(mod.local.get(shift, i32), mod.i32.const(0)),
                            mod.i32.le_s(mod.local.get(shift, i32), mod.i32.const(22)),
                        ),
                        mod.block(null, [
                            emitPow10(mod.local.get(shift, i32), "__f2s_p10a"),
                            mod.local.set(cand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.mul(mod.local.get(ax, f64), mod.local.get(p10, f64))))),
                            mod.if(
                                mod.f64.eq(mod.f64.div(mod.f64.convert_s.i64(mod.local.get(cand, i64)), mod.local.get(p10, f64)), mod.local.get(ax, f64)),
                                mod.block(null, [
                                    mod.local.set(found, mod.i32.const(1)),
                                    mod.br("__f2s_find_done"),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.and(
                                mod.i32.lt_s(mod.local.get(shift, i32), mod.i32.const(0)),
                                mod.i32.ge_s(mod.local.get(shift, i32), mod.i32.const(-22)),
                            ),
                            mod.block(null, [
                                emitPow10(mod.i32.sub(mod.i32.const(0), mod.local.get(shift, i32)), "__f2s_p10b"),
                                mod.local.set(cand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.div(mod.local.get(ax, f64), mod.local.get(p10, f64))))),
                                mod.if(
                                    mod.f64.eq(mod.f64.mul(mod.f64.convert_s.i64(mod.local.get(cand, i64)), mod.local.get(p10, f64)), mod.local.get(ax, f64)),
                                    mod.block(null, [
                                        mod.local.set(found, mod.i32.const(1)),
                                        mod.br("__f2s_find_done"),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                            // Extreme exponent (|shift| > 22): round-trip on normalized `scaled`
                            mod.block(null, [
                                emitPow10(mod.i32.sub(mod.local.get(d, i32), mod.i32.const(1)), "__f2s_p10c"),
                                mod.local.set(cand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.mul(mod.local.get(scaled, f64), mod.local.get(p10, f64))))),
                                mod.if(
                                    mod.i32.or(
                                        mod.f64.eq(mod.f64.div(mod.f64.convert_s.i64(mod.local.get(cand, i64)), mod.local.get(p10, f64)), mod.local.get(scaled, f64)),
                                        mod.i32.ge_s(mod.local.get(d, i32), mod.i32.const(15)),
                                    ),
                                    mod.block(null, [
                                        mod.local.set(found, mod.i32.const(1)),
                                        mod.br("__f2s_find_done"),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ),
                    mod.local.set(d, mod.i32.add(mod.local.get(d, i32), mod.i32.const(1))),
                    mod.br("__f2s_find_loop", mod.i32.le_s(mod.local.get(d, i32), mod.i32.const(17))),
                ], binaryen.none)),
            ], binaryen.none),

            // Fallback if loop exhausted without exact match (e.g. extreme double rounding)
            mod.if(
                mod.i32.eqz(mod.local.get(found, i32)),
                mod.block(null, [
                    mod.local.set(d, mod.i32.const(15)),
                    mod.local.set(cand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.mul(mod.local.get(scaled, f64), mod.f64.const(1e14))))),
                ], binaryen.none),
            ),

            // Allocate 64-byte buffer: [0..3] len, [4..43] output, [44..63] digit scratch
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(64)], i32)),

            // Extract decimal digits of `cand` into scratch [44..63]
            mod.local.set(scratchPos, mod.i32.const(64)),
            mod.local.set(tmp64, mod.local.get(cand, i64)),
            mod.loop("__f2s_dig_loop", mod.block(null, [
                mod.local.set(scratchPos, mod.i32.sub(mod.local.get(scratchPos, i32), mod.i32.const(1))),
                mod.i32.store8(
                    0, 0,
                    mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(scratchPos, i32)),
                    mod.i32.add(
                        mod.i32.const(48),
                        mod.i32.wrap.i64(mod.i64.rem_s(mod.local.get(tmp64, i64), i64Const(mod, 10n))),
                    ),
                ),
                mod.local.set(tmp64, mod.i64.div_s(mod.local.get(tmp64, i64), i64Const(mod, 10n))),
                mod.br("__f2s_dig_loop", mod.i64.gt_s(mod.local.get(tmp64, i64), i64Const(mod, 0n))),
            ], binaryen.none)),
            mod.local.set(numDigits, mod.i32.sub(mod.i32.const(64), mod.local.get(scratchPos, i32))),
            // Adjust exp10 if `cand` carried to d+1 digits or borrowed to d-1 digits
            mod.if(
                mod.i32.gt_s(mod.local.get(numDigits, i32), mod.local.get(d, i32)),
                mod.local.set(exp10, mod.i32.add(mod.local.get(exp10, i32), mod.i32.sub(mod.local.get(numDigits, i32), mod.local.get(d, i32)))),
            ),
            mod.if(
                mod.i32.lt_s(mod.local.get(numDigits, i32), mod.local.get(d, i32)),
                mod.local.set(exp10, mod.i32.sub(mod.local.get(exp10, i32), mod.i32.sub(mod.local.get(d, i32), mod.local.get(numDigits, i32)))),
            ),
            // Move digits to resPtr + 44
            mod.mem.copy(
                mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(44)),
                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(scratchPos, i32)),
                mod.local.get(numDigits, i32),
            ),
            // Trim trailing '0' digits (keep at least 1 digit)
            mod.block("__f2s_trim_done", [
                mod.loop("__f2s_trim_loop", mod.block(null, [
                    mod.br("__f2s_trim_done", mod.i32.le_s(mod.local.get(numDigits, i32), mod.i32.const(1))),
                    mod.br(
                        "__f2s_trim_done",
                        mod.i32.ne(getDigit(mod.i32.sub(mod.local.get(numDigits, i32), mod.i32.const(1))), mod.i32.const(48)),
                    ),
                    mod.local.set(numDigits, mod.i32.sub(mod.local.get(numDigits, i32), mod.i32.const(1))),
                    mod.br("__f2s_trim_loop"),
                ], binaryen.none)),
            ], binaryen.none),

            // Emit formatted output according to ECMA-262 Number::toString rules
            mod.local.set(outPos, mod.i32.const(0)),
            mod.if(mod.local.get(isNeg, i32), writeOutByte(mod.i32.const(45))), // '-'
            mod.local.set(n, mod.i32.add(mod.local.get(exp10, i32), mod.i32.const(1))),

            mod.if(
                mod.i32.and(
                    mod.i32.ge_s(mod.local.get(exp10, i32), mod.i32.const(-6)),
                    mod.i32.le_s(mod.local.get(exp10, i32), mod.i32.const(20)),
                ),
                // Fixed decimal notation
                mod.if(
                    mod.i32.le_s(mod.local.get(numDigits, i32), mod.local.get(n, i32)),
                    // Integer: digits followed by (n - numDigits) zeros
                    mod.block(null, [
                        mod.mem.copy(
                            mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                            mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(44)),
                            mod.local.get(numDigits, i32),
                        ),
                        mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.local.get(numDigits, i32))),
                        mod.local.set(i, mod.local.get(numDigits, i32)),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(n, i32)),
                            mod.loop("__f2s_z1", mod.block(null, [
                                writeOutByte(mod.i32.const(48)),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br("__f2s_z1", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(n, i32))),
                            ], binaryen.none)),
                        ),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(n, i32), mod.i32.const(0)),
                        // Mixed: first n digits, '.', remaining (numDigits - n) digits
                        mod.block(null, [
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                                mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(44)),
                                mod.local.get(n, i32),
                            ),
                            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.local.get(n, i32))),
                            writeOutByte(mod.i32.const(46)), // '.'
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                                mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(44)), mod.local.get(n, i32)),
                                mod.i32.sub(mod.local.get(numDigits, i32), mod.local.get(n, i32)),
                            ),
                            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.sub(mod.local.get(numDigits, i32), mod.local.get(n, i32)))),
                        ], binaryen.none),
                        // Small fraction: "0." + (-n zeros) + all digits
                        mod.block(null, [
                            writeOutByte(mod.i32.const(48)), // '0'
                            writeOutByte(mod.i32.const(46)), // '.'
                            mod.local.set(i, mod.i32.const(0)),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(n, i32), mod.i32.const(0)),
                                mod.loop("__f2s_z2", mod.block(null, [
                                    writeOutByte(mod.i32.const(48)),
                                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                    mod.br("__f2s_z2", mod.i32.lt_s(mod.local.get(i, i32), mod.i32.sub(mod.i32.const(0), mod.local.get(n, i32)))),
                                ], binaryen.none)),
                            ),
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                                mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(44)),
                                mod.local.get(numDigits, i32),
                            ),
                            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.local.get(numDigits, i32))),
                        ], binaryen.none),
                    ),
                ),
                // Scientific notation: d0 [. d1..dk] e (+|-) exp10
                mod.block(null, [
                    writeOutByte(getDigit(mod.i32.const(0))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(numDigits, i32), mod.i32.const(1)),
                        mod.block(null, [
                            writeOutByte(mod.i32.const(46)), // '.'
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                                mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(45)),
                                mod.i32.sub(mod.local.get(numDigits, i32), mod.i32.const(1)),
                            ),
                            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.sub(mod.local.get(numDigits, i32), mod.i32.const(1)))),
                        ], binaryen.none),
                    ),
                    writeOutByte(mod.i32.const(101)), // 'e'
                    mod.if(
                        mod.i32.ge_s(mod.local.get(exp10, i32), mod.i32.const(0)),
                        mod.block(null, [
                            writeOutByte(mod.i32.const(43)), // '+'
                            mod.local.set(absExp, mod.local.get(exp10, i32)),
                        ], binaryen.none),
                        mod.block(null, [
                            writeOutByte(mod.i32.const(45)), // '-'
                            mod.local.set(absExp, mod.i32.sub(mod.i32.const(0), mod.local.get(exp10, i32))),
                        ], binaryen.none),
                    ),
                    // Format absExp (1..3 digits) via scratch at 60..63
                    mod.local.set(scratchPos, mod.i32.const(64)),
                    mod.loop("__f2s_exp_loop", mod.block(null, [
                        mod.local.set(scratchPos, mod.i32.sub(mod.local.get(scratchPos, i32), mod.i32.const(1))),
                        mod.i32.store8(
                            0, 0,
                            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(scratchPos, i32)),
                            mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(absExp, i32), mod.i32.const(10))),
                        ),
                        mod.local.set(absExp, mod.i32.div_s(mod.local.get(absExp, i32), mod.i32.const(10))),
                        mod.br("__f2s_exp_loop", mod.i32.gt_s(mod.local.get(absExp, i32), mod.i32.const(0))),
                    ], binaryen.none)),
                    mod.mem.copy(
                        mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                        mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(scratchPos, i32)),
                        mod.i32.sub(mod.i32.const(64), mod.local.get(scratchPos, i32)),
                    ),
                    mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.sub(mod.i32.const(64), mod.local.get(scratchPos, i32)))),
                ], binaryen.none),
            ),

            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outPos, i32)),
        ], binaryen.none),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "floatToString",
        binaryen.createType([f64]),
        i32,
        [i32, i32, f64, f64, i32, i32, i32, f64, f64, i32, i64, i32, i32, i64, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * string_fromCharCode(code: i32) -> i32
 * UTF-8 encodes `(code & 0xFFFF)` into a heap-allocated `[len:i32][bytes...]`.
 * Lone surrogates (0xD800..0xDFFF) encode as U+FFFD to match JS TextEncoder.
 */
export function generateStringFromCharCode(mod: binaryen.Module): void {
    // Params: code=0 (i32); Locals: c=1 (i32), resPtr=2 (i32)
    const code = 0, c = 1, resPtr = 2;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(c, mod.i32.and(mod.local.get(code, i32), mod.i32.const(0xFFFF))),
        mod.if(
            mod.i32.lt_s(mod.local.get(c, i32), mod.i32.const(0x80)),
            // 1-byte ASCII
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(5)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i32.store8(4, 0, mod.local.get(resPtr, i32), mod.local.get(c, i32)),
            ], binaryen.none),
            mod.if(
                mod.i32.lt_s(mod.local.get(c, i32), mod.i32.const(0x800)),
                // 2-byte UTF-8
                mod.block(null, [
                    mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(6)], i32)),
                    mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(2)),
                    mod.i32.store8(4, 0, mod.local.get(resPtr, i32), mod.i32.or(mod.i32.const(0xC0), mod.i32.shr_u(mod.local.get(c, i32), mod.i32.const(6)))),
                    mod.i32.store8(5, 0, mod.local.get(resPtr, i32), mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.local.get(c, i32), mod.i32.const(0x3F)))),
                ], binaryen.none),
                // 3-byte UTF-8 (replace lone surrogates with U+FFFD)
                mod.block(null, [
                    mod.if(
                        mod.i32.and(
                            mod.i32.ge_s(mod.local.get(c, i32), mod.i32.const(0xD800)),
                            mod.i32.le_s(mod.local.get(c, i32), mod.i32.const(0xDFFF)),
                        ),
                        mod.local.set(c, mod.i32.const(0xFFFD)),
                    ),
                    mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(7)], i32)),
                    mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(3)),
                    mod.i32.store8(4, 0, mod.local.get(resPtr, i32), mod.i32.or(mod.i32.const(0xE0), mod.i32.shr_u(mod.local.get(c, i32), mod.i32.const(12)))),
                    mod.i32.store8(5, 0, mod.local.get(resPtr, i32), mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.i32.shr_u(mod.local.get(c, i32), mod.i32.const(6)), mod.i32.const(0x3F)))),
                    mod.i32.store8(6, 0, mod.local.get(resPtr, i32), mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.local.get(c, i32), mod.i32.const(0x3F)))),
                ], binaryen.none),
            ),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "string_fromCharCode",
        binaryen.createType([i32]),
        i32,
        [i32, i32],
        body,
    );
}

/**
 * string_replace(strPtr: i32, searchPtr: i32, replPtr: i32) -> i32
 * Replaces all non-overlapping occurrences of `search` in `str` with `replacement`.
 * Uses an 8-byte `i64` SWAR first-byte scan + word-parallel match verification:
 * - 0-match (or empty / oversized needle): returns `strPtr` directly with 0 B allocated and 0 copies.
 * - 1-match: single scan + exact `__alloc` + bulk `memory.copy` (skips Pass 2 scan).
 * - Multi-match: exact `__alloc` + bulk `memory.copy` for every unmatched span and replacement (zero byte-by-byte copy loops).
 */
export function generateStringReplace(mod: binaryen.Module): void {
    // Params: strPtr=0, searchPtr=1, replPtr=2
    // Locals (i32): strLen=3, searchLen=4, replLen=5, limit=6, firstByte=7, needleW0=8,
    //               needleTailW=9, i=10, j=11, midEnd=12, lo32=13, count=14, firstPos=15,
    //               outLen=16, resPtr=17, outPos=18, lastCopied=19, rem=20
    // Locals (i64): bcast64=21, swarX=22, swarHz=23
    const strPtr = 0, searchPtr = 1, replPtr = 2;
    const strLen = 3, searchLen = 4, replLen = 5, limit = 6, firstByte = 7;
    const needleW0 = 8, needleTailW = 9, i = 10, j = 11, midEnd = 12, lo32 = 13;
    const count = 14, firstPos = 15, outLen = 16, resPtr = 17, outPos = 18, lastCopied = 19, rem = 20;
    const bcast64 = 21, swarX = 22, swarHz = 23;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;

    const scanLocals: SwarScanLocals = { hPtr: strPtr, limit, i, firstByte, bcast64, swarX, swarHz, lo32 };
    const verifyLocals: NeedleVerifyLocals = { hPtr: strPtr, nPtr: searchPtr, nLen: searchLen, i, j, midEnd, needleW0, needleTailW };

    const body = mod.block(null, [
        mod.local.set(resPtr, mod.local.get(strPtr, i32)),
        mod.block("__srep_done", [
            mod.local.set(strLen, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
            mod.local.set(searchLen, mod.i32.load(0, 0, mod.local.get(searchPtr, i32))),
            mod.local.set(replLen, mod.i32.load(0, 0, mod.local.get(replPtr, i32))),
            // Empty search or search longer than str -> return strPtr unchanged (0 alloc, 0 copy)
            mod.br("__srep_done", mod.i32.le_s(mod.local.get(searchLen, i32), mod.i32.const(0))),
            mod.br("__srep_done", mod.i32.gt_s(mod.local.get(searchLen, i32), mod.local.get(strLen, i32))),
            mod.local.set(limit, mod.i32.sub(mod.local.get(strLen, i32), mod.local.get(searchLen, i32))),
            emitHoistNeedleMeta(mod, searchPtr, searchLen, firstByte, bcast64, needleW0, needleTailW),

            // Pass 1: SWAR scan to find firstPos and count all non-overlapping occurrences
            mod.local.set(count, mod.i32.const(0)),
            mod.local.set(i, mod.i32.const(0)),
            mod.block("__srep_cnt_done", [
                mod.loop("__srep_cnt_loop", mod.block(null, [
                    emitFindNextExactMatch(mod, scanLocals, verifyLocals, "__srep_c", "__srep_cnt_done"),
                    mod.if(
                        mod.i32.eqz(mod.local.get(count, i32)),
                        mod.local.set(firstPos, mod.local.get(i, i32)),
                    ),
                    mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.local.get(searchLen, i32))),
                    mod.br("__srep_cnt_loop", mod.i32.le_s(mod.local.get(i, i32), mod.local.get(limit, i32))),
                ], binaryen.none)),
            ], binaryen.none),

            // 0-match fast path: return strPtr directly (0 B allocated, 0 copy)
            mod.br("__srep_done", mod.i32.eqz(mod.local.get(count, i32))),

            // Allocate exact output buffer once
            mod.local.set(
                outLen,
                mod.i32.add(
                    mod.local.get(strLen, i32),
                    mod.i32.mul(
                        mod.local.get(count, i32),
                        mod.i32.sub(mod.local.get(replLen, i32), mod.local.get(searchLen, i32)),
                    ),
                ),
            ),
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outLen, i32))], i32)),
            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outLen, i32)),

            // Copy unmatched prefix [0 .. firstPos) and first replacement via bulk memory.copy
            mod.if(
                mod.i32.gt_s(mod.local.get(firstPos, i32), mod.i32.const(0)),
                mod.mem.copy(
                    mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
                    mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4)),
                    mod.local.get(firstPos, i32),
                ),
            ),
            mod.if(
                mod.i32.gt_s(mod.local.get(replLen, i32), mod.i32.const(0)),
                mod.mem.copy(
                    mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(firstPos, i32)),
                    mod.i32.add(mod.local.get(replPtr, i32), mod.i32.const(4)),
                    mod.local.get(replLen, i32),
                ),
            ),
            mod.local.set(outPos, mod.i32.add(mod.local.get(firstPos, i32), mod.local.get(replLen, i32))),
            mod.local.set(lastCopied, mod.i32.add(mod.local.get(firstPos, i32), mod.local.get(searchLen, i32))),
            mod.local.set(i, mod.local.get(lastCopied, i32)),
            mod.local.set(rem, mod.i32.sub(mod.local.get(count, i32), mod.i32.const(1))),

            // Pass 2 (only for count >= 2): bulk memory.copy every unmatched span + replacement
            mod.if(
                mod.i32.gt_s(mod.local.get(rem, i32), mod.i32.const(0)),
                mod.block("__srep_out_done", [
                    mod.loop("__srep_out_loop", mod.block(null, [
                        emitFindNextExactMatch(mod, scanLocals, verifyLocals, "__srep_o", "__srep_out_done"),
                        mod.if(
                            mod.i32.gt_s(mod.local.get(i, i32), mod.local.get(lastCopied, i32)),
                            mod.block(null, [
                                mod.mem.copy(
                                    mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                                    mod.i32.add(mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4)), mod.local.get(lastCopied, i32)),
                                    mod.i32.sub(mod.local.get(i, i32), mod.local.get(lastCopied, i32)),
                                ),
                                mod.local.set(
                                    outPos,
                                    mod.i32.add(
                                        mod.local.get(outPos, i32),
                                        mod.i32.sub(mod.local.get(i, i32), mod.local.get(lastCopied, i32)),
                                    ),
                                ),
                            ], binaryen.none),
                        ),
                        mod.if(
                            mod.i32.gt_s(mod.local.get(replLen, i32), mod.i32.const(0)),
                            mod.block(null, [
                                mod.mem.copy(
                                    mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                                    mod.i32.add(mod.local.get(replPtr, i32), mod.i32.const(4)),
                                    mod.local.get(replLen, i32),
                                ),
                                mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.local.get(replLen, i32))),
                            ], binaryen.none),
                        ),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.local.get(searchLen, i32))),
                        mod.local.set(lastCopied, mod.local.get(i, i32)),
                        mod.local.set(rem, mod.i32.sub(mod.local.get(rem, i32), mod.i32.const(1))),
                        mod.br("__srep_out_loop", mod.i32.gt_s(mod.local.get(rem, i32), mod.i32.const(0))),
                    ], binaryen.none)),
                ], binaryen.none),
            ),

            // Copy trailing unmatched suffix [lastCopied .. strLen) via bulk memory.copy
            mod.if(
                mod.i32.gt_s(mod.local.get(strLen, i32), mod.local.get(lastCopied, i32)),
                mod.mem.copy(
                    mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                    mod.i32.add(mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4)), mod.local.get(lastCopied, i32)),
                    mod.i32.sub(mod.local.get(strLen, i32), mod.local.get(lastCopied, i32)),
                ),
            ),
        ], binaryen.none),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "string_replace",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i64, i64, i64],
        body,
    );
}

/**
 * string_compare_locale(aPtr: i32, bPtr: i32) -> i32 (-1, 0, or 1)
 * Deterministic total-order comparison: primary ASCII case-insensitive
 * lexicographical order with exact UTF-8 byte tie-breaker
 * (e.g., 'apple' < 'Banana' < 'banana').
 */
export function generateStringCompareLocale(mod: binaryen.Module): void {
    // Params: aPtr=0, bPtr=1
    // Locals: lenA=2, lenB=3, minLen=4, i=5, ba=6, bb=7, la=8, lb=9, res=10
    const aPtr = 0, bPtr = 1;
    const lenA = 2, lenB = 3, minLen = 4, i = 5, ba = 6, bb = 7, la = 8, lb = 9, res = 10;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(0)),
        mod.block("__scl_done", [
            mod.local.set(lenA, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
            mod.local.set(lenB, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
            mod.local.set(
                minLen,
                mod.if(
                    mod.i32.lt_s(mod.local.get(lenA, i32), mod.local.get(lenB, i32)),
                    mod.local.get(lenA, i32),
                    mod.local.get(lenB, i32),
                ),
            ),
            // Pass 1: primary ASCII case-insensitive comparison
            mod.local.set(i, mod.i32.const(0)),
            mod.if(
                mod.i32.gt_s(mod.local.get(minLen, i32), mod.i32.const(0)),
                mod.loop("__scl_p1", mod.block(null, [
                    mod.local.set(ba, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(aPtr, i32), mod.local.get(i, i32)))),
                    mod.local.set(bb, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32)))),
                    mod.local.set(la, foldAsciiLowerLocal(mod, ba)),
                    mod.local.set(lb, foldAsciiLowerLocal(mod, bb)),
                    mod.if(
                        mod.i32.lt_s(mod.local.get(la, i32), mod.local.get(lb, i32)),
                        mod.block(null, [
                            mod.local.set(res, mod.i32.const(-1)),
                            mod.br("__scl_done"),
                        ], binaryen.none),
                    ),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(la, i32), mod.local.get(lb, i32)),
                        mod.block(null, [
                            mod.local.set(res, mod.i32.const(1)),
                            mod.br("__scl_done"),
                        ], binaryen.none),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__scl_p1", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(minLen, i32))),
                ], binaryen.none)),
            ),
            // Shorter prefix sorts first
            mod.if(
                mod.i32.lt_s(mod.local.get(lenA, i32), mod.local.get(lenB, i32)),
                mod.block(null, [
                    mod.local.set(res, mod.i32.const(-1)),
                    mod.br("__scl_done"),
                ], binaryen.none),
            ),
            mod.if(
                mod.i32.gt_s(mod.local.get(lenA, i32), mod.local.get(lenB, i32)),
                mod.block(null, [
                    mod.local.set(res, mod.i32.const(1)),
                    mod.br("__scl_done"),
                ], binaryen.none),
            ),
            // Pass 2: exact byte tie-breaker ('B' = 66 < 'b' = 98)
            mod.local.set(i, mod.i32.const(0)),
            mod.if(
                mod.i32.gt_s(mod.local.get(lenA, i32), mod.i32.const(0)),
                mod.loop("__scl_p2", mod.block(null, [
                    mod.local.set(ba, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(aPtr, i32), mod.local.get(i, i32)))),
                    mod.local.set(bb, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32)))),
                    mod.if(
                        mod.i32.lt_s(mod.local.get(ba, i32), mod.local.get(bb, i32)),
                        mod.block(null, [
                            mod.local.set(res, mod.i32.const(-1)),
                            mod.br("__scl_done"),
                        ], binaryen.none),
                    ),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(ba, i32), mod.local.get(bb, i32)),
                        mod.block(null, [
                            mod.local.set(res, mod.i32.const(1)),
                            mod.br("__scl_done"),
                        ], binaryen.none),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__scl_p2", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(lenA, i32))),
                ], binaryen.none)),
            ),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "string_compare_locale",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * format_currency(cents: i64, symbolPtr: i32) -> i32
 * Formats 64-bit integer cents with leading '-' before symbol, thousands ','
 * separators, and 2-digit fractional cents '.XX'. Uses negative-domain i64
 * arithmetic so INT64_MIN (-9223372036854775808) never overflows.
 */
export function generateFormatCurrency(mod: binaryen.Module): void {
    // Params: cents=0 (i64), symbolPtr=1 (i32)
    // Locals: isNeg=2 (i32), v=3 (i64), whole=4 (i64), frac=5 (i32),
    //         symLen=6 (i32), bufSize=7 (i32), resPtr=8 (i32), pos=9 (i32),
    //         digitCount=10 (i32), outLen=11 (i32)
    const cents = 0, symbolPtr = 1;
    const isNeg = 2, v = 3, whole = 4, frac = 5;
    const symLen = 6, bufSize = 7, resPtr = 8, pos = 9, digitCount = 10, outLen = 11;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;

    const pushBackByte = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.i32.const(1))),
            mod.i32.store8(0, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)), byteExpr),
        ], binaryen.none);

    const body = mod.block(null, [
        mod.local.set(isNeg, mod.i64.lt_s(mod.local.get(cents, i64), i64Const(mod, 0n))),
        mod.local.set(
            v,
            mod.if(
                mod.i64.gt_s(mod.local.get(cents, i64), i64Const(mod, 0n)),
                mod.i64.sub(i64Const(mod, 0n), mod.local.get(cents, i64)),
                mod.local.get(cents, i64),
            ),
        ),
        mod.local.set(frac, mod.i32.sub(mod.i32.const(0), mod.i32.wrap.i64(mod.i64.rem_s(mod.local.get(v, i64), i64Const(mod, 100n))))),
        mod.local.set(whole, mod.i64.div_s(mod.local.get(v, i64), i64Const(mod, 100n))),
        mod.local.set(symLen, mod.i32.load(0, 0, mod.local.get(symbolPtr, i32))),
        // 4-byte header + max 26 chars ("-92,233,720,368,547,758.08") + symLen <= 36 + symLen
        mod.local.set(bufSize, mod.i32.add(mod.i32.const(36), mod.local.get(symLen, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.local.get(bufSize, i32)], i32)),
        mod.local.set(pos, mod.local.get(bufSize, i32)),

        // Write ".XX" from right to left
        pushBackByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(frac, i32), mod.i32.const(10)))),
        pushBackByte(mod.i32.add(mod.i32.const(48), mod.i32.div_s(mod.local.get(frac, i32), mod.i32.const(10)))),
        pushBackByte(mod.i32.const(46)), // '.'

        // Write whole digits with thousands ',' commas
        mod.local.set(digitCount, mod.i32.const(0)),
        mod.loop("__fc_loop", mod.block(null, [
            mod.if(
                mod.i32.and(
                    mod.i32.gt_s(mod.local.get(digitCount, i32), mod.i32.const(0)),
                    mod.i32.eqz(mod.i32.rem_s(mod.local.get(digitCount, i32), mod.i32.const(3))),
                ),
                pushBackByte(mod.i32.const(44)), // ','
            ),
            pushBackByte(
                mod.i32.sub(
                    mod.i32.const(48),
                    mod.i32.wrap.i64(mod.i64.rem_s(mod.local.get(whole, i64), i64Const(mod, 10n))),
                ),
            ),
            mod.local.set(whole, mod.i64.div_s(mod.local.get(whole, i64), i64Const(mod, 10n))),
            mod.local.set(digitCount, mod.i32.add(mod.local.get(digitCount, i32), mod.i32.const(1))),
            mod.br("__fc_loop", mod.i64.ne(mod.local.get(whole, i64), i64Const(mod, 0n))),
        ], binaryen.none)),

        // Copy symbol bytes right before whole part
        mod.if(
            mod.i32.gt_s(mod.local.get(symLen, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.local.get(symLen, i32))),
                mod.mem.copy(
                    mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
                    mod.i32.add(mod.local.get(symbolPtr, i32), mod.i32.const(4)),
                    mod.local.get(symLen, i32),
                ),
            ], binaryen.none),
        ),

        // Leading '-' before symbol if negative
        mod.if(mod.local.get(isNeg, i32), pushBackByte(mod.i32.const(45))),

        mod.local.set(outLen, mod.i32.sub(mod.local.get(bufSize, i32), mod.local.get(pos, i32))),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outLen, i32)),
        mod.mem.copy(
            mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(pos, i32)),
            mod.local.get(outLen, i32),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "format_currency",
        binaryen.createType([i64, i32]),
        i32,
        [i32, i64, i64, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

// =============================================================================
// Round 3d: Pure-WASM DateTime & Timezone Builtins (Zero Host Imports)
// =============================================================================

/**
 * Emit inline Howard Hinnant civil-from-days algorithm converting floor days
 * since 1970-01-01 (`daysLocal: i64`) into `(yearLocal: i32, monthLocal: i32, dayLocal: i32)`.
 */
function emitCivilFromDays(
    mod: binaryen.Module,
    daysLocal: number,
    zLocal: number,
    eraLocal: number,
    doeLocal: number,
    yoeLocal: number,
    doyLocal: number,
    mpLocal: number,
    yearLocal: number,
    monthLocal: number,
    dayLocal: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    return mod.block(null, [
        mod.local.set(zLocal, mod.i64.add(mod.local.get(daysLocal, i64), i64Const(mod, 719468n))),
        mod.local.set(
            eraLocal,
            mod.i64.div_s(
                mod.if(
                    mod.i64.ge_s(mod.local.get(zLocal, i64), i64Const(mod, 0n)),
                    mod.local.get(zLocal, i64),
                    mod.i64.sub(mod.local.get(zLocal, i64), i64Const(mod, 146096n)),
                ),
                i64Const(mod, 146097n),
            ),
        ),
        mod.local.set(doeLocal, mod.i64.sub(mod.local.get(zLocal, i64), mod.i64.mul(mod.local.get(eraLocal, i64), i64Const(mod, 146097n)))),
        mod.local.set(
            yoeLocal,
            mod.i64.div_s(
                mod.i64.sub(
                    mod.i64.add(
                        mod.i64.sub(mod.local.get(doeLocal, i64), mod.i64.div_s(mod.local.get(doeLocal, i64), i64Const(mod, 1460n))),
                        mod.i64.div_s(mod.local.get(doeLocal, i64), i64Const(mod, 36524n)),
                    ),
                    mod.i64.div_s(mod.local.get(doeLocal, i64), i64Const(mod, 146096n)),
                ),
                i64Const(mod, 365n),
            ),
        ),
        mod.local.set(
            doyLocal,
            mod.i64.sub(
                mod.local.get(doeLocal, i64),
                mod.i64.sub(
                    mod.i64.add(
                        mod.i64.mul(i64Const(mod, 365n), mod.local.get(yoeLocal, i64)),
                        mod.i64.div_s(mod.local.get(yoeLocal, i64), i64Const(mod, 4n)),
                    ),
                    mod.i64.div_s(mod.local.get(yoeLocal, i64), i64Const(mod, 100n)),
                ),
            ),
        ),
        mod.local.set(
            mpLocal,
            mod.i64.div_s(
                mod.i64.add(mod.i64.mul(i64Const(mod, 5n), mod.local.get(doyLocal, i64)), i64Const(mod, 2n)),
                i64Const(mod, 153n),
            ),
        ),
        mod.local.set(
            dayLocal,
            mod.i32.wrap.i64(
                mod.i64.add(
                    mod.i64.sub(
                        mod.local.get(doyLocal, i64),
                        mod.i64.div_s(
                            mod.i64.add(mod.i64.mul(i64Const(mod, 153n), mod.local.get(mpLocal, i64)), i64Const(mod, 2n)),
                            i64Const(mod, 5n),
                        ),
                    ),
                    i64Const(mod, 1n),
                ),
            ),
        ),
        mod.local.set(
            monthLocal,
            mod.i32.wrap.i64(
                mod.i64.add(
                    mod.local.get(mpLocal, i64),
                    mod.if(
                        mod.i64.lt_s(mod.local.get(mpLocal, i64), i64Const(mod, 10n)),
                        i64Const(mod, 3n),
                        i64Const(mod, -9n),
                    ),
                ),
            ),
        ),
        mod.local.set(
            yearLocal,
            mod.i32.add(
                mod.i32.wrap.i64(mod.i64.add(mod.local.get(yoeLocal, i64), mod.i64.mul(mod.local.get(eraLocal, i64), i64Const(mod, 400n)))),
                mod.if(mod.i32.le_s(mod.local.get(monthLocal, i32), mod.i32.const(2)), mod.i32.const(1), mod.i32.const(0)),
            ),
        ),
    ], binaryen.none);
}

/**
 * Emit inline Howard Hinnant days-from-civil expression (for month >= 3 and constant month/day).
 * Computes exact days since 1970-01-01 as `i64` for `(yearLocal: i32, month: 3..12, day: 1..31)`.
 */
function emitDaysFromCivilSpringAutumn(
    mod: binaryen.Module,
    yearLocal: number,
    month: number,
    day: number,
    yrLocal: number,
    eraLocal: number,
    yoeLocal: number,
    outDaysLocal: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    // Since month >= 3, m <= 2 is false, so yr = year and doy = ((153*(month-3)+2)/5) + day - 1 (compile-time constant!)
    const doyConst = Math.floor((153 * (month - 3) + 2) / 5) + day - 1;
    return mod.block(null, [
        mod.local.set(yrLocal, mod.i64.extend_s.i32(mod.local.get(yearLocal, i32))),
        mod.local.set(
            eraLocal,
            mod.i64.div_s(
                mod.if(
                    mod.i64.ge_s(mod.local.get(yrLocal, i64), i64Const(mod, 0n)),
                    mod.local.get(yrLocal, i64),
                    mod.i64.sub(mod.local.get(yrLocal, i64), i64Const(mod, 399n)),
                ),
                i64Const(mod, 400n),
            ),
        ),
        mod.local.set(yoeLocal, mod.i64.sub(mod.local.get(yrLocal, i64), mod.i64.mul(mod.local.get(eraLocal, i64), i64Const(mod, 400n)))),
        mod.local.set(
            outDaysLocal,
            mod.i64.sub(
                mod.i64.add(
                    mod.i64.mul(mod.local.get(eraLocal, i64), i64Const(mod, 146097n)),
                    mod.i64.add(
                        mod.i64.sub(
                            mod.i64.add(
                                mod.i64.mul(mod.local.get(yoeLocal, i64), i64Const(mod, 365n)),
                                mod.i64.div_s(mod.local.get(yoeLocal, i64), i64Const(mod, 4n)),
                            ),
                            mod.i64.div_s(mod.local.get(yoeLocal, i64), i64Const(mod, 100n)),
                        ),
                        i64Const(mod, BigInt(doyConst)),
                    ),
                ),
                i64Const(mod, 719468n),
            ),
        ),
    ], binaryen.none);
}

/**
 * diffMs(a: i64, b: i64) -> i64
 */
export function generateDiffMs(mod: binaryen.Module): void {
    const i64 = binaryen.i64;
    mod.addFunction(
        "diffMs",
        binaryen.createType([i64, i64]),
        i64,
        [],
        mod.i64.sub(mod.local.get(0, i64), mod.local.get(1, i64)),
    );
}

/**
 * datetime_week_start(epochMs: i64) -> i64
 * Returns UTC Monday 00:00:00.000 of the ISO week containing `epochMs`.
 */
export function generateDatetimeWeekStart(mod: binaryen.Module): void {
    // Params: epochMs=0 (i64); Locals: shifted=1 (i64), rem=2 (i64)
    const epochMs = 0, shifted = 1, rem = 2;
    const i64 = binaryen.i64;
    const WEEK_MS = 604_800_000n;
    const EPOCH_MONDAY_OFFSET_MS = 259_200_000n;

    const body = mod.block(null, [
        mod.local.set(shifted, mod.i64.add(mod.local.get(epochMs, i64), i64Const(mod, EPOCH_MONDAY_OFFSET_MS))),
        mod.local.set(
            rem,
            mod.i64.rem_s(
                mod.i64.add(
                    mod.i64.rem_s(mod.local.get(shifted, i64), i64Const(mod, WEEK_MS)),
                    i64Const(mod, WEEK_MS),
                ),
                i64Const(mod, WEEK_MS),
            ),
        ),
        mod.i64.sub(mod.local.get(epochMs, i64), mod.local.get(rem, i64)),
    ], i64);

    mod.addFunction(
        "datetime_week_start",
        binaryen.createType([i64]),
        i64,
        [i64, i64],
        body,
    );
}

/**
 * datetime_utc_date(epochMs: i64) -> i32
 * Formats `epochMs` as UTC `"YYYY-MM-DD"` (or `"-YYYY-MM-DD"` for negative years)
 * using Howard Hinnant's exact civil-from-days proleptic Gregorian algorithm.
 */
export function generateDatetimeUtcDate(mod: binaryen.Module): void {
    // Params: epochMs=0 (i64)
    // Locals: msOfDay=1 (i64), days=2 (i64), z=3 (i64), era=4 (i64), doe=5 (i64),
    //         yoe=6 (i64), doy=7 (i64), mp=8 (i64), year=9 (i32), month=10 (i32),
    //         day=11 (i32), isNegYear=12 (i32), absYear=13 (i32), resPtr=14 (i32),
    //         outPos=15 (i32), scratchPos=16 (i32), yLen=17 (i32)
    const epochMs = 0;
    const msOfDay = 1, days = 2, z = 3, era = 4, doe = 5, yoe = 6, doy = 7, mp = 8;
    const year = 9, month = 10, day = 11, isNegYear = 12, absYear = 13, resPtr = 14;
    const outPos = 15, scratchPos = 16, yLen = 17;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const DAY_MS = 86_400_000n;
    const MAX_DATE_MS = 8_640_000_000_000_000n;

    const writeByte = (bExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.i32.store8(4, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(outPos, i32)), bExpr),
            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(1))),
        ], binaryen.none);

    const body = mod.block(null, [
        mod.block("__dud_done", [
            // Invalid JS Date range -> ""
            mod.if(
                mod.i32.or(
                    mod.i64.gt_s(mod.local.get(epochMs, i64), i64Const(mod, MAX_DATE_MS)),
                    mod.i64.lt_s(mod.local.get(epochMs, i64), i64Const(mod, -MAX_DATE_MS)),
                ),
                mod.block(null, [
                    emitAllocAsciiString(mod, resPtr, ""),
                    mod.br("__dud_done"),
                ], binaryen.none),
            ),
            mod.local.set(
                msOfDay,
                mod.i64.rem_s(
                    mod.i64.add(mod.i64.rem_s(mod.local.get(epochMs, i64), i64Const(mod, DAY_MS)), i64Const(mod, DAY_MS)),
                    i64Const(mod, DAY_MS),
                ),
            ),
            mod.local.set(days, mod.i64.div_s(mod.i64.sub(mod.local.get(epochMs, i64), mod.local.get(msOfDay, i64)), i64Const(mod, DAY_MS))),
            emitCivilFromDays(mod, days, z, era, doe, yoe, doy, mp, year, month, day),

            mod.local.set(isNegYear, mod.i32.lt_s(mod.local.get(year, i32), mod.i32.const(0))),
            mod.local.set(
                absYear,
                mod.if(mod.local.get(isNegYear, i32), mod.i32.sub(mod.i32.const(0), mod.local.get(year, i32)), mod.local.get(year, i32)),
            ),
            // Allocate 40 bytes: [0..3] len, [4..27] output, [28..39] year digit scratch
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(40)], i32)),
            mod.local.set(outPos, mod.i32.const(0)),
            mod.if(mod.local.get(isNegYear, i32), writeByte(mod.i32.const(45))), // '-'

            // Format absYear into scratch [28..39], padded to at least 4 digits
            mod.local.set(scratchPos, mod.i32.const(40)),
            mod.loop("__dud_yloop", mod.block(null, [
                mod.local.set(scratchPos, mod.i32.sub(mod.local.get(scratchPos, i32), mod.i32.const(1))),
                mod.i32.store8(
                    0, 0,
                    mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(scratchPos, i32)),
                    mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(absYear, i32), mod.i32.const(10))),
                ),
                mod.local.set(absYear, mod.i32.div_s(mod.local.get(absYear, i32), mod.i32.const(10))),
                mod.br("__dud_yloop", mod.i32.gt_s(mod.local.get(absYear, i32), mod.i32.const(0))),
            ], binaryen.none)),
            mod.local.set(yLen, mod.i32.sub(mod.i32.const(40), mod.local.get(scratchPos, i32))),
            mod.if(
                mod.i32.lt_s(mod.local.get(yLen, i32), mod.i32.const(4)),
                mod.loop("__dud_ypad", mod.block(null, [
                    writeByte(mod.i32.const(48)),
                    mod.local.set(yLen, mod.i32.add(mod.local.get(yLen, i32), mod.i32.const(1))),
                    mod.br("__dud_ypad", mod.i32.lt_s(mod.local.get(yLen, i32), mod.i32.const(4))),
                ], binaryen.none)),
            ),
            mod.mem.copy(
                mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32)),
                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(scratchPos, i32)),
                mod.i32.sub(mod.i32.const(40), mod.local.get(scratchPos, i32)),
            ),
            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.sub(mod.i32.const(40), mod.local.get(scratchPos, i32)))),

            // "-MM-DD"
            writeByte(mod.i32.const(45)),
            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.div_s(mod.local.get(month, i32), mod.i32.const(10)))),
            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(month, i32), mod.i32.const(10)))),
            writeByte(mod.i32.const(45)),
            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.div_s(mod.local.get(day, i32), mod.i32.const(10)))),
            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(day, i32), mod.i32.const(10)))),
            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outPos, i32)),
        ], binaryen.none),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "datetime_utc_date",
        binaryen.createType([i64]),
        i32,
        [i64, i64, i64, i64, i64, i64, i64, i64, i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * datetime_format_short(epochMs: i64) -> i32
 * Formats `epochMs` in UTC as `"Jan 1"`, `"Dec 25"`, etc. (unpadded day).
 */
export function generateDatetimeFormatShort(mod: binaryen.Module): void {
    // Params: epochMs=0 (i64)
    // Locals: msOfDay=1 (i64), days=2 (i64), z=3 (i64), era=4 (i64), doe=5 (i64),
    //         yoe=6 (i64), doy=7 (i64), mp=8 (i64), year=9 (i32), month=10 (i32),
    //         day=11 (i32), resPtr=12 (i32), dstPtr=13 (i32), outLen=14 (i32)
    const epochMs = 0;
    const msOfDay = 1, days = 2, z = 3, era = 4, doe = 5, yoe = 6, doy = 7, mp = 8;
    const year = 9, month = 10, day = 11, resPtr = 12, dstPtr = 13, outLen = 14;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const DAY_MS = 86_400_000n;
    const MAX_DATE_MS = 8_640_000_000_000_000n;

    const body = mod.block(null, [
        mod.block("__dfs_done", [
            mod.if(
                mod.i32.or(
                    mod.i64.gt_s(mod.local.get(epochMs, i64), i64Const(mod, MAX_DATE_MS)),
                    mod.i64.lt_s(mod.local.get(epochMs, i64), i64Const(mod, -MAX_DATE_MS)),
                ),
                mod.block(null, [
                    emitAllocAsciiString(mod, resPtr, ""),
                    mod.br("__dfs_done"),
                ], binaryen.none),
            ),
            mod.local.set(
                msOfDay,
                mod.i64.rem_s(
                    mod.i64.add(mod.i64.rem_s(mod.local.get(epochMs, i64), i64Const(mod, DAY_MS)), i64Const(mod, DAY_MS)),
                    i64Const(mod, DAY_MS),
                ),
            ),
            mod.local.set(days, mod.i64.div_s(mod.i64.sub(mod.local.get(epochMs, i64), mod.local.get(msOfDay, i64)), i64Const(mod, DAY_MS))),
            emitCivilFromDays(mod, days, z, era, doe, yoe, doy, mp, year, month, day),

            mod.local.set(outLen, mod.if(mod.i32.ge_s(mod.local.get(day, i32), mod.i32.const(10)), mod.i32.const(6), mod.i32.const(5))),
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outLen, i32))], i32)),
            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outLen, i32)),
            mod.local.set(dstPtr, mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4))),
            emitWriteShortMonth(mod, dstPtr, month),
            mod.i32.store8(3, 0, mod.local.get(dstPtr, i32), mod.i32.const(32)), // ' '
            mod.if(
                mod.i32.ge_s(mod.local.get(day, i32), mod.i32.const(10)),
                mod.block(null, [
                    mod.i32.store8(4, 0, mod.local.get(dstPtr, i32), mod.i32.add(mod.i32.const(48), mod.i32.div_s(mod.local.get(day, i32), mod.i32.const(10)))),
                    mod.i32.store8(5, 0, mod.local.get(dstPtr, i32), mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(day, i32), mod.i32.const(10)))),
                ], binaryen.none),
                mod.i32.store8(4, 0, mod.local.get(dstPtr, i32), mod.i32.add(mod.i32.const(48), mod.local.get(day, i32))),
            ),
        ], binaryen.none),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "datetime_format_short",
        binaryen.createType([i64]),
        i32,
        [i64, i64, i64, i64, i64, i64, i64, i64, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * datetime_format_tz(epochMs: i64, tzPtr: i32, fmtPtr: i32) -> i32
 * 100% pure-WASM timezone-aware formatter supporting EU/UK/US/AU DST rules,
 * fixed IANA zones (UTC/Etc/UTC/GMT, Asia/Tokyo, Asia/Singapore), numeric
 * offsets (`+HH:MM`, `-HH:MM`), UTC fallback for unknown zones, and format
 * tokens `YYYY`, `MMM`, `MM`, `DD`, `HH`, `mm`, `ss`.
 */
export function generateDatetimeFormatTz(mod: binaryen.Module): void {
    // Params: epochMs=0 (i64), tzPtr=1 (i32), fmtPtr=2 (i32)
    // Locals:
    //   msOfDay=3 (i64), days=4 (i64), z=5 (i64), era=6 (i64), doe=7 (i64),
    //   yoe=8 (i64), doy=9 (i64), mp=10 (i64), year=11 (i32), month=12 (i32),
    //   day=13 (i32), tzLen=14 (i32), offsetMs=15 (i64), rule=16 (i32),
    //   stdMin=17 (i32), startDays=18 (i64), endDays=19 (i64), dow=20 (i32),
    //   startUtcMs=21 (i64), endUtcMs=22 (i64), localMs=23 (i64), totalSec=24 (i32),
    //   hour=25 (i32), minute=26 (i32), second=27 (i32), fmtLen=28 (i32),
    //   resPtr=29 (i32), i=30 (i32), outPos=31 (i32), b0=32 (i32), b1=33 (i32),
    //   dstPtr=34 (i32), hh=35 (i32), mm=36 (i32)
    const epochMs = 0, tzPtr = 1, fmtPtr = 2;
    const msOfDay = 3, days = 4, z = 5, era = 6, doe = 7, yoe = 8, doy = 9, mp = 10;
    const year = 11, month = 12, day = 13, tzLen = 14, offsetMs = 15, rule = 16;
    const stdMin = 17, startDays = 18, endDays = 19, dow = 20;
    const startUtcMs = 21, endUtcMs = 22, localMs = 23, totalSec = 24;
    const hour = 25, minute = 26, second = 27, fmtLen = 28;
    const resPtr = 29, i = 30, outPos = 31, b0 = 32, b1 = 33, dstPtr = 34, hh = 35, mm = 36;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const DAY_MS = 86_400_000n;
    const HOUR_MS = 3_600_000n;
    const MIN_MS = 60_000n;
    const MAX_DATE_MS = 8_640_000_000_000_000n;

    // DST rule IDs: 0=fixed, 1=EU (last Sun Mar 01:00Z -> last Sun Oct 01:00Z),
    //               2=US (2nd Sun Mar 02:00 local std -> 1st Sun Nov 01:00 local std),
    //               3=AU (Southern hemisphere: 1st Sun Oct 02:00 std -> 1st Sun Apr 02:00 std)
    const setZone = (ruleId: number, stdMinutes: number): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(rule, mod.i32.const(ruleId)),
            mod.local.set(stdMin, mod.i32.const(stdMinutes)),
            mod.br("__dtz_tz_done"),
        ], binaryen.none);

    const matchTz = (literal: string, ruleId: number, stdMinutes: number): binaryen.ExpressionRef =>
        mod.if(emitStrEqLiteral(mod, tzPtr, tzLen, literal), setZone(ruleId, stdMinutes));

    // Compute day-of-week (0=Sun..6=Sat) of `daysLocal` into `dow`
    const computeDow = (dLocal: number): binaryen.ExpressionRef =>
        mod.local.set(
            dow,
            mod.i32.wrap.i64(
                mod.i64.rem_s(
                    mod.i64.add(
                        mod.i64.rem_s(mod.i64.add(mod.local.get(dLocal, i64), i64Const(mod, 4n)), i64Const(mod, 7n)),
                        i64Const(mod, 7n),
                    ),
                    i64Const(mod, 7n),
                ),
            ),
        );

    // Last Sunday of month (31-day month M) in `year` -> `outDaysLocal`
    const computeLastSunday = (monthNum: number, outDaysLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            emitDaysFromCivilSpringAutumn(mod, year, monthNum, 31, z, era, yoe, outDaysLocal),
            computeDow(outDaysLocal),
            mod.local.set(outDaysLocal, mod.i64.sub(mod.local.get(outDaysLocal, i64), mod.i64.extend_s.i32(mod.local.get(dow, i32)))),
        ], binaryen.none);

    // Nth Sunday (1-indexed) of month M in `year` -> `outDaysLocal`
    const computeNthSunday = (monthNum: number, nth: number, outDaysLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            emitDaysFromCivilSpringAutumn(mod, year, monthNum, 1, z, era, yoe, outDaysLocal),
            computeDow(outDaysLocal),
            mod.local.set(
                outDaysLocal,
                mod.i64.add(
                    mod.local.get(outDaysLocal, i64),
                    mod.i64.extend_s.i32(
                        mod.i32.add(
                            mod.i32.rem_s(mod.i32.sub(mod.i32.const(7), mod.local.get(dow, i32)), mod.i32.const(7)),
                            mod.i32.const((nth - 1) * 7),
                        ),
                    ),
                ),
            ),
        ], binaryen.none);

    const writeByte = (bExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.i32.store8(4, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(outPos, i32)), bExpr),
            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(1))),
        ], binaryen.none);

    const writeTwoDigits = (valLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.div_s(mod.local.get(valLocal, i32), mod.i32.const(10)))),
            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(valLocal, i32), mod.i32.const(10)))),
        ], binaryen.none);

    const isDigitByte = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.and(
            mod.i32.ge_s(byteExpr, mod.i32.const(48)),
            mod.i32.le_s(byteExpr, mod.i32.const(57)),
        );

    const tzByte = (off: number): binaryen.ExpressionRef =>
        mod.i32.load8_u(4 + off, 0, mod.local.get(tzPtr, i32));

    const fmtByteAt = (offset: number): binaryen.ExpressionRef =>
        mod.i32.load8_u(4 + offset, 0, mod.i32.add(mod.local.get(fmtPtr, i32), mod.local.get(i, i32)));

    const body = mod.block(null, [
        mod.block("__dtz_done", [
            mod.if(
                mod.i32.or(
                    mod.i64.gt_s(mod.local.get(epochMs, i64), i64Const(mod, MAX_DATE_MS)),
                    mod.i64.lt_s(mod.local.get(epochMs, i64), i64Const(mod, -MAX_DATE_MS)),
                ),
                mod.block(null, [
                    emitAllocAsciiString(mod, resPtr, ""),
                    mod.br("__dtz_done"),
                ], binaryen.none),
            ),

            // Step 1: Compute UTC year for DST transition lookup
            mod.local.set(
                msOfDay,
                mod.i64.rem_s(
                    mod.i64.add(mod.i64.rem_s(mod.local.get(epochMs, i64), i64Const(mod, DAY_MS)), i64Const(mod, DAY_MS)),
                    i64Const(mod, DAY_MS),
                ),
            ),
            mod.local.set(days, mod.i64.div_s(mod.i64.sub(mod.local.get(epochMs, i64), mod.local.get(msOfDay, i64)), i64Const(mod, DAY_MS))),
            emitCivilFromDays(mod, days, z, era, doe, yoe, doy, mp, year, month, day),

            // Step 2: Resolve timezone string -> (rule, stdMin)
            mod.local.set(tzLen, mod.i32.load(0, 0, mod.local.get(tzPtr, i32))),
            mod.local.set(rule, mod.i32.const(0)),
            mod.local.set(stdMin, mod.i32.const(0)),
            mod.block("__dtz_tz_done", [
                // UTC / Etc/UTC / GMT
                matchTz("UTC", 0, 0),
                matchTz("Etc/UTC", 0, 0),
                matchTz("GMT", 0, 0),
                // EU Central European Time (+1h winter / +2h summer)
                matchTz("Europe/Berlin", 1, 60),
                matchTz("Europe/Paris", 1, 60),
                matchTz("Europe/Amsterdam", 1, 60),
                matchTz("Europe/Zurich", 1, 60),
                matchTz("Europe/Vienna", 1, 60),
                matchTz("Europe/Madrid", 1, 60),
                matchTz("Europe/Rome", 1, 60),
                matchTz("CET", 1, 60),
                // UK (+0h winter / +1h summer)
                matchTz("Europe/London", 1, 0),
                // US timezones
                matchTz("America/New_York", 2, -300),
                matchTz("America/Chicago", 2, -360),
                matchTz("America/Denver", 2, -420),
                matchTz("America/Los_Angeles", 2, -480),
                // Fixed Asia zones
                matchTz("Asia/Tokyo", 0, 540),
                matchTz("Asia/Singapore", 0, 480),
                // Australia/Sydney (+10h winter / +11h summer, Southern Hemisphere)
                matchTz("Australia/Sydney", 3, 600),
                // Fixed numeric offset: "+HH:MM" or "-HH:MM" (length 6)
                mod.if(
                    mod.i32.eq(mod.local.get(tzLen, i32), mod.i32.const(6)),
                    mod.block(null, [
                        mod.local.set(b0, tzByte(0)),
                        mod.if(
                            mod.i32.and(
                                mod.i32.or(
                                    mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(43)), // '+'
                                    mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(45)), // '-'
                                ),
                                mod.i32.and(
                                    mod.i32.eq(tzByte(3), mod.i32.const(58)), // ':'
                                    mod.i32.and(
                                        mod.i32.and(isDigitByte(tzByte(1)), isDigitByte(tzByte(2))),
                                        mod.i32.and(isDigitByte(tzByte(4)), isDigitByte(tzByte(5))),
                                    ),
                                ),
                            ),
                            mod.block(null, [
                                mod.local.set(
                                    hh,
                                    mod.i32.add(
                                        mod.i32.mul(mod.i32.sub(tzByte(1), mod.i32.const(48)), mod.i32.const(10)),
                                        mod.i32.sub(tzByte(2), mod.i32.const(48)),
                                    ),
                                ),
                                mod.local.set(
                                    mm,
                                    mod.i32.add(
                                        mod.i32.mul(mod.i32.sub(tzByte(4), mod.i32.const(48)), mod.i32.const(10)),
                                        mod.i32.sub(tzByte(5), mod.i32.const(48)),
                                    ),
                                ),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.le_s(mod.local.get(hh, i32), mod.i32.const(23)),
                                        mod.i32.le_s(mod.local.get(mm, i32), mod.i32.const(59)),
                                    ),
                                    mod.block(null, [
                                        mod.local.set(stdMin, mod.i32.add(mod.i32.mul(mod.local.get(hh, i32), mod.i32.const(60)), mod.local.get(mm, i32))),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(45)),
                                            mod.local.set(stdMin, mod.i32.sub(mod.i32.const(0), mod.local.get(stdMin, i32))),
                                        ),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                ),
            ], binaryen.none),

            // Step 3: Compute offsetMs including DST rule
            mod.local.set(offsetMs, mod.i64.mul(mod.i64.extend_s.i32(mod.local.get(stdMin, i32)), i64Const(mod, MIN_MS))),
            mod.if(
                mod.i32.eq(mod.local.get(rule, i32), mod.i32.const(1)),
                // EU rule: last Sunday of March 01:00 UTC -> last Sunday of October 01:00 UTC
                mod.block(null, [
                    computeLastSunday(3, startDays),
                    computeLastSunday(10, endDays),
                    mod.local.set(startUtcMs, mod.i64.add(mod.i64.mul(mod.local.get(startDays, i64), i64Const(mod, DAY_MS)), i64Const(mod, HOUR_MS))),
                    mod.local.set(endUtcMs, mod.i64.add(mod.i64.mul(mod.local.get(endDays, i64), i64Const(mod, DAY_MS)), i64Const(mod, HOUR_MS))),
                    mod.if(
                        mod.i32.and(
                            mod.i64.ge_s(mod.local.get(epochMs, i64), mod.local.get(startUtcMs, i64)),
                            mod.i64.lt_s(mod.local.get(epochMs, i64), mod.local.get(endUtcMs, i64)),
                        ),
                        mod.local.set(offsetMs, mod.i64.add(mod.local.get(offsetMs, i64), i64Const(mod, HOUR_MS))),
                    ),
                ], binaryen.none),
                mod.if(
                    mod.i32.eq(mod.local.get(rule, i32), mod.i32.const(2)),
                    // US rule: 2nd Sun Mar 02:00 std -> 1st Sun Nov 01:00 std (i.e. 02:00 DST)
                    mod.block(null, [
                        computeNthSunday(3, 2, startDays),
                        computeNthSunday(11, 1, endDays),
                        mod.local.set(
                            startUtcMs,
                            mod.i64.sub(
                                mod.i64.add(mod.i64.mul(mod.local.get(startDays, i64), i64Const(mod, DAY_MS)), i64Const(mod, 2n * HOUR_MS)),
                                mod.local.get(offsetMs, i64),
                            ),
                        ),
                        mod.local.set(
                            endUtcMs,
                            mod.i64.sub(
                                mod.i64.add(mod.i64.mul(mod.local.get(endDays, i64), i64Const(mod, DAY_MS)), i64Const(mod, HOUR_MS)),
                                mod.local.get(offsetMs, i64),
                            ),
                        ),
                        mod.if(
                            mod.i32.and(
                                mod.i64.ge_s(mod.local.get(epochMs, i64), mod.local.get(startUtcMs, i64)),
                                mod.i64.lt_s(mod.local.get(epochMs, i64), mod.local.get(endUtcMs, i64)),
                            ),
                            mod.local.set(offsetMs, mod.i64.add(mod.local.get(offsetMs, i64), i64Const(mod, HOUR_MS))),
                        ),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.eq(mod.local.get(rule, i32), mod.i32.const(3)),
                        // AU rule (Australia/Sydney): DST in [Jan 1..1st Sun Apr 02:00 std) U [1st Sun Oct 02:00 std..Dec 31]
                        mod.block(null, [
                            computeNthSunday(4, 1, endDays),
                            computeNthSunday(10, 1, startDays),
                            mod.local.set(
                                endUtcMs,
                                mod.i64.sub(
                                    mod.i64.add(mod.i64.mul(mod.local.get(endDays, i64), i64Const(mod, DAY_MS)), i64Const(mod, 2n * HOUR_MS)),
                                    mod.local.get(offsetMs, i64),
                                ),
                            ),
                            mod.local.set(
                                startUtcMs,
                                mod.i64.sub(
                                    mod.i64.add(mod.i64.mul(mod.local.get(startDays, i64), i64Const(mod, DAY_MS)), i64Const(mod, 2n * HOUR_MS)),
                                    mod.local.get(offsetMs, i64),
                                ),
                            ),
                            mod.if(
                                mod.i32.or(
                                    mod.i64.lt_s(mod.local.get(epochMs, i64), mod.local.get(endUtcMs, i64)),
                                    mod.i64.ge_s(mod.local.get(epochMs, i64), mod.local.get(startUtcMs, i64)),
                                ),
                                mod.local.set(offsetMs, mod.i64.add(mod.local.get(offsetMs, i64), i64Const(mod, HOUR_MS))),
                            ),
                        ], binaryen.none),
                    ),
                ),
            ),

            // Step 4: Convert localMs = epochMs + offsetMs to civil (year, month, day, hour, minute, second)
            mod.local.set(localMs, mod.i64.add(mod.local.get(epochMs, i64), mod.local.get(offsetMs, i64))),
            mod.local.set(
                msOfDay,
                mod.i64.rem_s(
                    mod.i64.add(mod.i64.rem_s(mod.local.get(localMs, i64), i64Const(mod, DAY_MS)), i64Const(mod, DAY_MS)),
                    i64Const(mod, DAY_MS),
                ),
            ),
            mod.local.set(days, mod.i64.div_s(mod.i64.sub(mod.local.get(localMs, i64), mod.local.get(msOfDay, i64)), i64Const(mod, DAY_MS))),
            emitCivilFromDays(mod, days, z, era, doe, yoe, doy, mp, year, month, day),
            mod.local.set(totalSec, mod.i32.wrap.i64(mod.i64.div_s(mod.local.get(msOfDay, i64), i64Const(mod, 1000n)))),
            mod.local.set(hour, mod.i32.div_s(mod.local.get(totalSec, i32), mod.i32.const(3600))),
            mod.local.set(minute, mod.i32.div_s(mod.i32.rem_s(mod.local.get(totalSec, i32), mod.i32.const(3600)), mod.i32.const(60))),
            mod.local.set(second, mod.i32.rem_s(mod.local.get(totalSec, i32), mod.i32.const(60))),
            // Clamp negative year to 0..9999 display parity (positive abs for 4-digit YYYY)
            mod.if(
                mod.i32.lt_s(mod.local.get(year, i32), mod.i32.const(0)),
                mod.local.set(year, mod.i32.sub(mod.i32.const(0), mod.local.get(year, i32))),
            ),

            // Step 5: Replace format tokens (YYYY, MMM, MM, DD, HH, mm, ss) in fmtPtr
            mod.local.set(fmtLen, mod.i32.load(0, 0, mod.local.get(fmtPtr, i32))),
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(fmtLen, i32))], i32)),
            mod.local.set(i, mod.i32.const(0)),
            mod.local.set(outPos, mod.i32.const(0)),
            mod.if(
                mod.i32.gt_s(mod.local.get(fmtLen, i32), mod.i32.const(0)),
                mod.loop("__dtz_fmt_loop", mod.block(null, [
                    mod.local.set(b0, fmtByteAt(0)),
                    // Check 4-byte token "YYYY"
                    mod.if(
                        mod.i32.and(
                            mod.i32.le_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(4)), mod.local.get(fmtLen, i32)),
                            mod.i32.and(
                                mod.i32.and(mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(89)), mod.i32.eq(fmtByteAt(1), mod.i32.const(89))),
                                mod.i32.and(mod.i32.eq(fmtByteAt(2), mod.i32.const(89)), mod.i32.eq(fmtByteAt(3), mod.i32.const(89))),
                            ),
                        ),
                        mod.block(null, [
                            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.i32.div_s(mod.local.get(year, i32), mod.i32.const(1000)), mod.i32.const(10)))),
                            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.i32.div_s(mod.local.get(year, i32), mod.i32.const(100)), mod.i32.const(10)))),
                            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.i32.div_s(mod.local.get(year, i32), mod.i32.const(10)), mod.i32.const(10)))),
                            writeByte(mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(year, i32), mod.i32.const(10)))),
                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
                        ], binaryen.none),
                        // Check 3-byte token "MMM"
                        mod.if(
                            mod.i32.and(
                                mod.i32.le_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(3)), mod.local.get(fmtLen, i32)),
                                mod.i32.and(
                                    mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(77)),
                                    mod.i32.and(mod.i32.eq(fmtByteAt(1), mod.i32.const(77)), mod.i32.eq(fmtByteAt(2), mod.i32.const(77))),
                                ),
                            ),
                            mod.block(null, [
                                mod.local.set(dstPtr, mod.i32.add(mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)), mod.local.get(outPos, i32))),
                                emitWriteShortMonth(mod, dstPtr, month),
                                mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(3))),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(3))),
                            ], binaryen.none),
                            // Check 2-byte tokens: MM, DD, HH, mm, ss
                            mod.if(
                                mod.i32.le_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(2)), mod.local.get(fmtLen, i32)),
                                mod.block(null, [
                                    mod.local.set(b1, fmtByteAt(1)),
                                    mod.if(
                                        mod.i32.eq(mod.local.get(b0, i32), mod.local.get(b1, i32)),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(77)), // "MM"
                                            mod.block(null, [
                                                writeTwoDigits(month),
                                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(2))),
                                            ], binaryen.none),
                                            mod.if(
                                                mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(68)), // "DD"
                                                mod.block(null, [
                                                    writeTwoDigits(day),
                                                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(2))),
                                                ], binaryen.none),
                                                mod.if(
                                                    mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(72)), // "HH"
                                                    mod.block(null, [
                                                        writeTwoDigits(hour),
                                                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(2))),
                                                    ], binaryen.none),
                                                    mod.if(
                                                        mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(109)), // "mm"
                                                        mod.block(null, [
                                                            writeTwoDigits(minute),
                                                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(2))),
                                                        ], binaryen.none),
                                                        mod.if(
                                                            mod.i32.eq(mod.local.get(b0, i32), mod.i32.const(115)), // "ss"
                                                            mod.block(null, [
                                                                writeTwoDigits(second),
                                                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(2))),
                                                            ], binaryen.none),
                                                            mod.block(null, [
                                                                writeByte(mod.local.get(b0, i32)),
                                                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                                            ], binaryen.none),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        ),
                                        mod.block(null, [
                                            writeByte(mod.local.get(b0, i32)),
                                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                        ], binaryen.none),
                                    ),
                                ], binaryen.none),
                                mod.block(null, [
                                    writeByte(mod.local.get(b0, i32)),
                                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                ], binaryen.none),
                            ),
                        ),
                    ),
                    mod.br("__dtz_fmt_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(fmtLen, i32))),
                ], binaryen.none)),
            ),
            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outPos, i32)),
        ], binaryen.none),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "datetime_format_tz",
        binaryen.createType([i64, i32, i32]),
        i32,
        [
            i64, i64, i64, i64, i64, i64, i64, i64, // 3..10
            i32, i32, i32, i32, i64, i32, i32,      // 11..17
            i64, i64, i32, i64, i64, i64, i32,      // 18..24
            i32, i32, i32, i32, i32, i32, i32, i32, // 25..32
            i32, i32, i32, i32,                     // 33..36
        ],
        body,
    );
}

// =============================================================================
// Round 3e: Pure-WASM Persistent Map<String, T> (Zero Host Imports)
// =============================================================================
// Persistent 16-way lazy radix hash trie (HAMT-style adaptive tree):
//   Map header (16 bytes, 8-byte aligned by __alloc):
//     [0]  : size (i32) — entry count
//     [4]  : nextSeq (i32) — monotonically increasing insertion counter
//     [8]  : root (i32) — tagged tree pointer:
//              0             = empty
//              ptr (even)    = leaf EntryNode chain head
//              ptr | 1 (odd) = internal 16-way BranchNode (ptr & -2)
//     [12] : reserved padding (i32, 0)
//
//   BranchNode (64 bytes = 16 * i32, 8-byte aligned):
//     [0 .. 63] : 16 child tagged pointers indexed by `(hash >>> shift) & 15`,
//                 where `shift = depth * 4` (`depth` in 0..7; max 8 levels = 32 bits).
//
//   EntryNode (20 bytes):
//     [0]  : next (i32, next EntryNode in same leaf chain or 0)
//     [4]  : hash (i32, avalanche-mixed 32-bit FNV-1a hash of key bytes)
//     [8]  : keyPtr (i32, pointer to [len:i32][utf8 bytes])
//     [12] : val (i32, stored value / pointer)
//     [16] : seq (i32, insertion order counter for deterministic keys/values)
//
// Performance properties:
//   - Small maps (0..4 entries): 0 branch nodes; 16B header + direct leaf chain.
//   - Medium maps (5..1024): 1-2 branch hops; 104-168B per persistent update.
//   - Large maps (50k-60k entries): 3-4 hops (O(log_16 N)) instead of 898-node chains.
//   - Full 32-bit hash collisions settle into a leaf chain at shift == 32.
//   - Every builtin is iterative, calls only `__alloc` (or 0 calls), and uses only
//     opcodes supported by both native WebAssembly and the pure-JS wasm-interpreter.

const MAP_HEADER_BYTES = 16;
const MAP_BRANCH_BYTES = 64;
const MAP_BRANCH_TAG = 1;
const MAP_NODE_BYTES = 20;
const MAP_LEAF_MAX = 4;
const MAP_TRAVERSE_STACK_BYTES = 64; // 8 max trie levels * (branchPtr:i32 + slot:i32)

/**
 * Emit avalanche-mixed FNV-1a 32-bit hash of string `[len][bytes]` at `keyPtrLocal`
 * into `hashLocal`. The finalizer is a bijection on uint32, preserving exact 32-bit
 * FNV-1a collisions while distributing entropy uniformly across all 8 4-bit nibbles.
 */
function emitMapHash(
    mod: binaryen.Module,
    keyPtrLocal: number,
    hashLocal: number,
    lenLocal: number,
    idxLocal: number,
    loopLabel: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(lenLocal, mod.i32.load(0, 0, mod.local.get(keyPtrLocal, i32))),
        mod.local.set(hashLocal, mod.i32.const(-2128831035)), // 0x811c9dc5
        mod.local.set(idxLocal, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(lenLocal, i32), mod.i32.const(0)),
            mod.loop(loopLabel, mod.block(null, [
                mod.local.set(
                    hashLocal,
                    mod.i32.mul(
                        mod.i32.xor(
                            mod.local.get(hashLocal, i32),
                            mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(keyPtrLocal, i32), mod.local.get(idxLocal, i32))),
                        ),
                        mod.i32.const(16777619), // 0x01000193
                    ),
                ),
                mod.local.set(idxLocal, mod.i32.add(mod.local.get(idxLocal, i32), mod.i32.const(1))),
                mod.br(loopLabel, mod.i32.lt_s(mod.local.get(idxLocal, i32), mod.local.get(lenLocal, i32))),
            ], binaryen.none)),
        ),
        // Bijective Murmur3 avalanche mix so every 4-bit nibble has full entropy
        mod.local.set(
            hashLocal,
            mod.i32.xor(mod.local.get(hashLocal, i32), mod.i32.shr_u(mod.local.get(hashLocal, i32), mod.i32.const(16))),
        ),
        mod.local.set(hashLocal, mod.i32.mul(mod.local.get(hashLocal, i32), mod.i32.const(-2048144789))), // 0x85ebca6b
        mod.local.set(
            hashLocal,
            mod.i32.xor(mod.local.get(hashLocal, i32), mod.i32.shr_u(mod.local.get(hashLocal, i32), mod.i32.const(13))),
        ),
    ], binaryen.none);
}

/** Emit zero-initialized 16-byte map header allocation into `mapPtrLocal`. */
function emitAllocEmptyMap(
    mod: binaryen.Module,
    mapPtrLocal: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(mapPtrLocal, mod.call("__alloc", [mod.i32.const(MAP_HEADER_BYTES)], i32)),
        mod.i64.store(0, 0, mod.local.get(mapPtrLocal, i32), i64Const(mod, 0n)),
        mod.i64.store(8, 0, mod.local.get(mapPtrLocal, i32), i64Const(mod, 0n)),
    ], binaryen.none);
}

/** Emit unrolled 64-byte zero initialization of a newly allocated BranchNode. */
function emitZeroBranchNode(
    mod: binaryen.Module,
    brPtrLocal: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const z = i64Const(mod, 0n);
    return mod.block(null, [
        mod.i64.store(0, 0, mod.local.get(brPtrLocal, i32), z),
        mod.i64.store(8, 0, mod.local.get(brPtrLocal, i32), z),
        mod.i64.store(16, 0, mod.local.get(brPtrLocal, i32), z),
        mod.i64.store(24, 0, mod.local.get(brPtrLocal, i32), z),
        mod.i64.store(32, 0, mod.local.get(brPtrLocal, i32), z),
        mod.i64.store(40, 0, mod.local.get(brPtrLocal, i32), z),
        mod.i64.store(48, 0, mod.local.get(brPtrLocal, i32), z),
        mod.i64.store(56, 0, mod.local.get(brPtrLocal, i32), z),
    ], binaryen.none);
}

/**
 * Emit read-only descent from `rootExpr` through tagged 16-way BranchNodes using
 * 4-bit nibbles of `hashLocal`. Leaves leaf chain head (or 0) in `headLocal`
 * and reached bit shift (`depth * 4`, in 0..32) in `shiftLocal`.
 */
function emitMapTrieDescend(
    mod: binaryen.Module,
    rootExpr: binaryen.ExpressionRef,
    hashLocal: number,
    headLocal: number,
    shiftLocal: number,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(headLocal, rootExpr),
        mod.local.set(shiftLocal, mod.i32.const(0)),
        mod.if(
            mod.i32.and(mod.local.get(headLocal, i32), mod.i32.const(MAP_BRANCH_TAG)),
            mod.loop(`${prefix}_desc`, mod.block(null, [
                mod.local.set(
                    headLocal,
                    mod.i32.load(
                        0, 0,
                        mod.i32.add(
                            mod.i32.xor(mod.local.get(headLocal, i32), mod.i32.const(MAP_BRANCH_TAG)),
                            mod.i32.shl(
                                mod.i32.and(
                                    mod.i32.shr_u(mod.local.get(hashLocal, i32), mod.local.get(shiftLocal, i32)),
                                    mod.i32.const(15),
                                ),
                                mod.i32.const(2),
                            ),
                        ),
                    ),
                ),
                mod.local.set(shiftLocal, mod.i32.add(mod.local.get(shiftLocal, i32), mod.i32.const(4))),
                mod.br(
                    `${prefix}_desc`,
                    mod.i32.and(mod.local.get(headLocal, i32), mod.i32.const(MAP_BRANCH_TAG)),
                ),
            ], binaryen.none)),
        ),
    ], binaryen.none);
}

/**
 * Emit inline lookup in leaf chain `headLocal` for `(hashLocal, keyPtrLocal, keyLenLocal)`,
 * storing matching EntryNode pointer in `foundNodeLocal` (or `0` if not found).
 * When `leafLenLocal !== null`, counts visited nodes so callers know the chain length on miss.
 */
function emitMapLeafFind(
    mod: binaryen.Module,
    headLocal: number,
    hashLocal: number,
    keyPtrLocal: number,
    keyLenLocal: number,
    curLocal: number,
    candKeyLocal: number,
    idxLocal: number,
    eqLocal: number,
    foundNodeLocal: number,
    leafLenLocal: number | null,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const initLen: binaryen.ExpressionRef[] = leafLenLocal !== null
        ? [mod.local.set(leafLenLocal, mod.i32.const(0))]
        : [];
    const incLen: binaryen.ExpressionRef[] = leafLenLocal !== null
        ? [mod.local.set(leafLenLocal, mod.i32.add(mod.local.get(leafLenLocal, i32), mod.i32.const(1)))]
        : [];

    return mod.block(null, [
        mod.local.set(foundNodeLocal, mod.i32.const(0)),
        ...initLen,
        mod.local.set(curLocal, mod.local.get(headLocal, i32)),
        mod.block(`${prefix}_find_done`, [
            mod.br(`${prefix}_find_done`, mod.i32.eqz(mod.local.get(curLocal, i32))),
            mod.loop(`${prefix}_find_loop`, mod.block(null, [
                ...incLen,
                mod.if(
                    mod.i32.eq(mod.i32.load(4, 0, mod.local.get(curLocal, i32)), mod.local.get(hashLocal, i32)),
                    mod.block(null, [
                        mod.local.set(candKeyLocal, mod.i32.load(8, 0, mod.local.get(curLocal, i32))),
                        mod.if(
                            mod.i32.eq(mod.local.get(candKeyLocal, i32), mod.local.get(keyPtrLocal, i32)),
                            mod.block(null, [
                                mod.local.set(foundNodeLocal, mod.local.get(curLocal, i32)),
                                mod.br(`${prefix}_find_done`),
                            ], binaryen.none),
                        ),
                        mod.if(
                            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(candKeyLocal, i32)), mod.local.get(keyLenLocal, i32)),
                            mod.block(null, [
                                mod.local.set(eqLocal, mod.i32.const(1)),
                                mod.if(
                                    mod.i32.gt_s(mod.local.get(keyLenLocal, i32), mod.i32.const(0)),
                                    mod.block(`${prefix}_eq_done`, [
                                        mod.local.set(idxLocal, mod.i32.const(0)),
                                        mod.loop(`${prefix}_eq_loop`, mod.block(null, [
                                            mod.if(
                                                mod.i32.ne(
                                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(candKeyLocal, i32), mod.local.get(idxLocal, i32))),
                                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(keyPtrLocal, i32), mod.local.get(idxLocal, i32))),
                                                ),
                                                mod.block(null, [
                                                    mod.local.set(eqLocal, mod.i32.const(0)),
                                                    mod.br(`${prefix}_eq_done`),
                                                ], binaryen.none),
                                            ),
                                            mod.local.set(idxLocal, mod.i32.add(mod.local.get(idxLocal, i32), mod.i32.const(1))),
                                            mod.br(`${prefix}_eq_loop`, mod.i32.lt_s(mod.local.get(idxLocal, i32), mod.local.get(keyLenLocal, i32))),
                                        ], binaryen.none)),
                                    ], binaryen.none),
                                ),
                                mod.if(
                                    mod.local.get(eqLocal, i32),
                                    mod.block(null, [
                                        mod.local.set(foundNodeLocal, mod.local.get(curLocal, i32)),
                                        mod.br(`${prefix}_find_done`),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                ),
                mod.local.set(curLocal, mod.i32.load(0, 0, mod.local.get(curLocal, i32))),
                mod.br(`${prefix}_find_loop`, mod.i32.ne(mod.local.get(curLocal, i32), mod.i32.const(0))),
            ], binaryen.none)),
        ], binaryen.none),
    ], binaryen.none);
}

/**
 * Emit iterative top-down persistent path copy from `oldRootLocal` down to `targetShiftLocal`
 * (`depth * 4`, in 0..32), installing `newSubtreeLocal` at the leaf slot without mutating
 * any existing BranchNode. Stores the resulting tagged root in `newRootLocal`.
 */
function emitMapPathCopy(
    mod: binaryen.Module,
    oldRootLocal: number,
    hashLocal: number,
    targetShiftLocal: number,
    newSubtreeLocal: number,
    newRootLocal: number,
    oldBrLocal: number,
    newBrLocal: number,
    curShiftLocal: number,
    slotOffLocal: number,
    childOldLocal: number,
    childNewLocal: number,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.if(
        mod.i32.eqz(mod.local.get(targetShiftLocal, i32)),
        mod.local.set(newRootLocal, mod.local.get(newSubtreeLocal, i32)),
        mod.block(null, [
            // Copy root BranchNode (depth 0)
            mod.local.set(oldBrLocal, mod.i32.xor(mod.local.get(oldRootLocal, i32), mod.i32.const(MAP_BRANCH_TAG))),
            mod.local.set(newBrLocal, mod.call("__alloc", [mod.i32.const(MAP_BRANCH_BYTES)], i32)),
            mod.mem.copy(mod.local.get(newBrLocal, i32), mod.local.get(oldBrLocal, i32), mod.i32.const(MAP_BRANCH_BYTES)),
            mod.local.set(newRootLocal, mod.i32.or(mod.local.get(newBrLocal, i32), mod.i32.const(MAP_BRANCH_TAG))),
            mod.local.set(curShiftLocal, mod.i32.const(0)),
            // Copy intermediate BranchNodes for levels 1 .. depth - 1
            mod.if(
                mod.i32.lt_s(mod.i32.const(4), mod.local.get(targetShiftLocal, i32)),
                mod.loop(`${prefix}_pcopy`, mod.block(null, [
                    mod.local.set(
                        slotOffLocal,
                        mod.i32.shl(
                            mod.i32.and(
                                mod.i32.shr_u(mod.local.get(hashLocal, i32), mod.local.get(curShiftLocal, i32)),
                                mod.i32.const(15),
                            ),
                            mod.i32.const(2),
                        ),
                    ),
                    mod.local.set(
                        childOldLocal,
                        mod.i32.xor(
                            mod.i32.load(0, 0, mod.i32.add(mod.local.get(oldBrLocal, i32), mod.local.get(slotOffLocal, i32))),
                            mod.i32.const(MAP_BRANCH_TAG),
                        ),
                    ),
                    mod.local.set(childNewLocal, mod.call("__alloc", [mod.i32.const(MAP_BRANCH_BYTES)], i32)),
                    mod.mem.copy(mod.local.get(childNewLocal, i32), mod.local.get(childOldLocal, i32), mod.i32.const(MAP_BRANCH_BYTES)),
                    mod.i32.store(
                        0, 0,
                        mod.i32.add(mod.local.get(newBrLocal, i32), mod.local.get(slotOffLocal, i32)),
                        mod.i32.or(mod.local.get(childNewLocal, i32), mod.i32.const(MAP_BRANCH_TAG)),
                    ),
                    mod.local.set(oldBrLocal, mod.local.get(childOldLocal, i32)),
                    mod.local.set(newBrLocal, mod.local.get(childNewLocal, i32)),
                    mod.local.set(curShiftLocal, mod.i32.add(mod.local.get(curShiftLocal, i32), mod.i32.const(4))),
                    mod.br(
                        `${prefix}_pcopy`,
                        mod.i32.lt_s(
                            mod.i32.add(mod.local.get(curShiftLocal, i32), mod.i32.const(4)),
                            mod.local.get(targetShiftLocal, i32),
                        ),
                    ),
                ], binaryen.none)),
            ),
            // Install updated leaf/branch at the deepest copied BranchNode
            mod.local.set(
                slotOffLocal,
                mod.i32.shl(
                    mod.i32.and(
                        mod.i32.shr_u(mod.local.get(hashLocal, i32), mod.local.get(curShiftLocal, i32)),
                        mod.i32.const(15),
                    ),
                    mod.i32.const(2),
                ),
            ),
            mod.i32.store(
                0, 0,
                mod.i32.add(mod.local.get(newBrLocal, i32), mod.local.get(slotOffLocal, i32)),
                mod.local.get(newSubtreeLocal, i32),
            ),
        ], binaryen.none),
    );
}

/**
 * map_new() -> i32
 * Allocates an empty persistent hash-trie map header (16 bytes) in linear memory.
 */
export function generateMapNew(mod: binaryen.Module): void {
    // Locals: mapPtr=0
    const mapPtr = 0;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        emitAllocEmptyMap(mod, mapPtr),
        mod.local.get(mapPtr, i32),
    ], i32);

    mod.addFunction("map_new", binaryen.none, i32, [i32], body);
}

/**
 * map_size(mapPtr: i32) -> i32
 */
export function generateMapSize(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    mod.addFunction(
        "map_size",
        binaryen.createType([i32]),
        i32,
        [],
        mod.if(
            mod.i32.le_s(mod.local.get(0, i32), mod.i32.const(0)),
            mod.i32.const(0),
            mod.i32.load(0, 0, mod.local.get(0, i32)),
        ),
    );
}

/**
 * map_get(mapPtr: i32, keyPtr: i32, defaultVal: i32) -> i32
 */
export function generateMapGet(mod: binaryen.Module): void {
    // Params: mapPtr=0, keyPtr=1, defaultVal=2
    // Locals: hash=3, keyLen=4, idx=5, head=6, shift=7, cur=8, candKey=9, eq=10, found=11, res=12
    const mapPtr = 0, keyPtr = 1, defaultVal = 2;
    const hash = 3, keyLen = 4, idx = 5, head = 6, shift = 7, cur = 8, candKey = 9, eq = 10, found = 11, res = 12;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(res, mod.local.get(defaultVal, i32)),
        mod.block("__mg_done", [
            mod.br("__mg_done", mod.i32.le_s(mod.local.get(mapPtr, i32), mod.i32.const(0))),
            mod.br("__mg_done", mod.i32.eqz(mod.i32.load(0, 0, mod.local.get(mapPtr, i32)))),
            emitMapHash(mod, keyPtr, hash, keyLen, idx, "__mg_hash"),
            emitMapTrieDescend(mod, mod.i32.load(8, 0, mod.local.get(mapPtr, i32)), hash, head, shift, "__mg"),
            emitMapLeafFind(mod, head, hash, keyPtr, keyLen, cur, candKey, idx, eq, found, null, "__mg"),
            mod.if(
                mod.i32.ne(mod.local.get(found, i32), mod.i32.const(0)),
                mod.local.set(res, mod.i32.load(12, 0, mod.local.get(found, i32))),
            ),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "map_get",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * map_has(mapPtr: i32, keyPtr: i32) -> i32 (Bool)
 */
export function generateMapHas(mod: binaryen.Module): void {
    // Params: mapPtr=0, keyPtr=1
    // Locals: hash=2, keyLen=3, idx=4, head=5, shift=6, cur=7, candKey=8, eq=9, found=10, res=11
    const mapPtr = 0, keyPtr = 1;
    const hash = 2, keyLen = 3, idx = 4, head = 5, shift = 6, cur = 7, candKey = 8, eq = 9, found = 10, res = 11;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(0)),
        mod.block("__mh_done", [
            mod.br("__mh_done", mod.i32.le_s(mod.local.get(mapPtr, i32), mod.i32.const(0))),
            mod.br("__mh_done", mod.i32.eqz(mod.i32.load(0, 0, mod.local.get(mapPtr, i32)))),
            emitMapHash(mod, keyPtr, hash, keyLen, idx, "__mh_hash"),
            emitMapTrieDescend(mod, mod.i32.load(8, 0, mod.local.get(mapPtr, i32)), hash, head, shift, "__mh"),
            emitMapLeafFind(mod, head, hash, keyPtr, keyLen, cur, candKey, idx, eq, found, null, "__mh"),
            mod.local.set(res, mod.i32.ne(mod.local.get(found, i32), mod.i32.const(0))),
        ], binaryen.none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "map_has",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * map_set(mapPtr: i32, keyPtr: i32, val: i32) -> i32
 * Pure immutable persistent update using O(log_16 N) path copying across a lazy
 * 16-way radix hash trie, leaving `mapPtr` and all prior snapshots untouched.
 */
export function generateMapSet(mod: binaryen.Module): void {
    // Params: mapPtr=0, keyPtr=1, val=2
    // Locals:
    //   hash=3, keyLen=4, idx=5, head=6, shift=7, cur=8, candKey=9, eq=10, found=11, leafLen=12,
    //   newMap=13, newSubtree=14, node=15, oldSize=16, oldSeq=17, oldRoot=18, newRoot=19,
    //   oldBr=20, newBr=21, curShift=22, slotOff=23, childOld=24, childNew=25
    const mapPtr = 0, keyPtr = 1, val = 2;
    const hash = 3, keyLen = 4, idx = 5, head = 6, shift = 7, cur = 8, candKey = 9;
    const eq = 10, found = 11, leafLen = 12;
    const newMap = 13, newSubtree = 14, node = 15, oldSize = 16, oldSeq = 17, oldRoot = 18, newRoot = 19;
    const oldBr = 20, newBr = 21, curShift = 22, slotOff = 23, childOld = 24, childNew = 25;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(newMap, mod.local.get(mapPtr, i32)),
        mod.block("__ms_done", [
            emitMapHash(mod, keyPtr, hash, keyLen, idx, "__ms_hash"),

            // Invalid/null map handle -> create fresh 1-entry map (depth 0 leaf)
            mod.if(
                mod.i32.le_s(mod.local.get(mapPtr, i32), mod.i32.const(0)),
                mod.block(null, [
                    emitAllocEmptyMap(mod, newMap),
                    mod.local.set(node, mod.call("__alloc", [mod.i32.const(MAP_NODE_BYTES)], i32)),
                    mod.i32.store(0, 0, mod.local.get(node, i32), mod.i32.const(0)),
                    mod.i32.store(4, 0, mod.local.get(node, i32), mod.local.get(hash, i32)),
                    mod.i32.store(8, 0, mod.local.get(node, i32), mod.local.get(keyPtr, i32)),
                    mod.i32.store(12, 0, mod.local.get(node, i32), mod.local.get(val, i32)),
                    mod.i32.store(16, 0, mod.local.get(node, i32), mod.i32.const(0)),
                    mod.i32.store(0, 0, mod.local.get(newMap, i32), mod.i32.const(1)),
                    mod.i32.store(4, 0, mod.local.get(newMap, i32), mod.i32.const(1)),
                    mod.i32.store(8, 0, mod.local.get(newMap, i32), mod.local.get(node, i32)),
                    mod.br("__ms_done"),
                ], binaryen.none),
            ),

            mod.local.set(oldSize, mod.i32.load(0, 0, mod.local.get(mapPtr, i32))),
            mod.local.set(oldSeq, mod.i32.load(4, 0, mod.local.get(mapPtr, i32))),
            mod.local.set(oldRoot, mod.i32.load(8, 0, mod.local.get(mapPtr, i32))),

            emitMapTrieDescend(mod, mod.local.get(oldRoot, i32), hash, head, shift, "__ms"),
            emitMapLeafFind(mod, head, hash, keyPtr, keyLen, cur, candKey, idx, eq, found, leafLen, "__ms"),

            // No-op fast path: key already present with identical value
            mod.if(
                mod.i32.ne(mod.local.get(found, i32), mod.i32.const(0)),
                mod.br("__ms_done", mod.i32.eq(mod.i32.load(12, 0, mod.local.get(found, i32)), mod.local.get(val, i32))),
            ),

            mod.if(
                mod.i32.eqz(mod.local.get(found, i32)),
                // Insert new key
                mod.block(null, [
                    mod.if(
                        mod.i32.or(
                            mod.i32.lt_s(mod.local.get(leafLen, i32), mod.i32.const(MAP_LEAF_MAX)),
                            mod.i32.ge_s(mod.local.get(shift, i32), mod.i32.const(32)),
                        ),
                        // Prepend single EntryNode sharing existing leaf tail
                        mod.block(null, [
                            mod.local.set(node, mod.call("__alloc", [mod.i32.const(MAP_NODE_BYTES)], i32)),
                            mod.i32.store(0, 0, mod.local.get(node, i32), mod.local.get(head, i32)),
                            mod.i32.store(4, 0, mod.local.get(node, i32), mod.local.get(hash, i32)),
                            mod.i32.store(8, 0, mod.local.get(node, i32), mod.local.get(keyPtr, i32)),
                            mod.i32.store(12, 0, mod.local.get(node, i32), mod.local.get(val, i32)),
                            mod.i32.store(16, 0, mod.local.get(node, i32), mod.local.get(oldSeq, i32)),
                            mod.local.set(newSubtree, mod.local.get(node, i32)),
                        ], binaryen.none),
                        // Leaf reached MAP_LEAF_MAX and hash bits remain: split into 16-way BranchNode
                        mod.block(null, [
                            mod.local.set(newBr, mod.call("__alloc", [mod.i32.const(MAP_BRANCH_BYTES)], i32)),
                            emitZeroBranchNode(mod, newBr),
                            // Insert the new key into its nibble slot
                            mod.local.set(node, mod.call("__alloc", [mod.i32.const(MAP_NODE_BYTES)], i32)),
                            mod.i32.store(0, 0, mod.local.get(node, i32), mod.i32.const(0)),
                            mod.i32.store(4, 0, mod.local.get(node, i32), mod.local.get(hash, i32)),
                            mod.i32.store(8, 0, mod.local.get(node, i32), mod.local.get(keyPtr, i32)),
                            mod.i32.store(12, 0, mod.local.get(node, i32), mod.local.get(val, i32)),
                            mod.i32.store(16, 0, mod.local.get(node, i32), mod.local.get(oldSeq, i32)),
                            mod.local.set(
                                slotOff,
                                mod.i32.shl(
                                    mod.i32.and(
                                        mod.i32.shr_u(mod.local.get(hash, i32), mod.local.get(shift, i32)),
                                        mod.i32.const(15),
                                    ),
                                    mod.i32.const(2),
                                ),
                            ),
                            mod.i32.store(
                                0, 0,
                                mod.i32.add(mod.local.get(newBr, i32), mod.local.get(slotOff, i32)),
                                mod.local.get(node, i32),
                            ),
                            // Copy existing leaf entries immutably into their respective nibble slots
                            mod.local.set(cur, mod.local.get(head, i32)),
                            mod.if(
                                mod.i32.ne(mod.local.get(cur, i32), mod.i32.const(0)),
                                mod.loop("__ms_split_loop", mod.block(null, [
                                    mod.local.set(
                                        slotOff,
                                        mod.i32.shl(
                                            mod.i32.and(
                                                mod.i32.shr_u(
                                                    mod.i32.load(4, 0, mod.local.get(cur, i32)),
                                                    mod.local.get(shift, i32),
                                                ),
                                                mod.i32.const(15),
                                            ),
                                            mod.i32.const(2),
                                        ),
                                    ),
                                    mod.local.set(node, mod.call("__alloc", [mod.i32.const(MAP_NODE_BYTES)], i32)),
                                    mod.i32.store(
                                        0, 0,
                                        mod.local.get(node, i32),
                                        mod.i32.load(0, 0, mod.i32.add(mod.local.get(newBr, i32), mod.local.get(slotOff, i32))),
                                    ),
                                    mod.i32.store(4, 0, mod.local.get(node, i32), mod.i32.load(4, 0, mod.local.get(cur, i32))),
                                    mod.i32.store(8, 0, mod.local.get(node, i32), mod.i32.load(8, 0, mod.local.get(cur, i32))),
                                    mod.i32.store(12, 0, mod.local.get(node, i32), mod.i32.load(12, 0, mod.local.get(cur, i32))),
                                    mod.i32.store(16, 0, mod.local.get(node, i32), mod.i32.load(16, 0, mod.local.get(cur, i32))),
                                    mod.i32.store(
                                        0, 0,
                                        mod.i32.add(mod.local.get(newBr, i32), mod.local.get(slotOff, i32)),
                                        mod.local.get(node, i32),
                                    ),
                                    mod.local.set(cur, mod.i32.load(0, 0, mod.local.get(cur, i32))),
                                    mod.br("__ms_split_loop", mod.i32.ne(mod.local.get(cur, i32), mod.i32.const(0))),
                                ], binaryen.none)),
                            ),
                            mod.local.set(newSubtree, mod.i32.or(mod.local.get(newBr, i32), mod.i32.const(MAP_BRANCH_TAG))),
                        ], binaryen.none),
                    ),
                    emitMapPathCopy(
                        mod, oldRoot, hash, shift, newSubtree, newRoot,
                        oldBr, newBr, curShift, slotOff, childOld, childNew, "__ms_ins",
                    ),
                    mod.local.set(newMap, mod.call("__alloc", [mod.i32.const(MAP_HEADER_BYTES)], i32)),
                    mod.i32.store(0, 0, mod.local.get(newMap, i32), mod.i32.add(mod.local.get(oldSize, i32), mod.i32.const(1))),
                    mod.i32.store(4, 0, mod.local.get(newMap, i32), mod.i32.add(mod.local.get(oldSeq, i32), mod.i32.const(1))),
                    mod.i32.store(8, 0, mod.local.get(newMap, i32), mod.local.get(newRoot, i32)),
                    mod.i32.store(12, 0, mod.local.get(newMap, i32), mod.i32.const(0)),
                ], binaryen.none),
                // Overwrite existing key: copy only nodes before `found` + updated `found` (preserving seq and sharing tail)
                mod.block(null, [
                    mod.local.set(node, mod.call("__alloc", [mod.i32.const(MAP_NODE_BYTES)], i32)),
                    mod.i32.store(0, 0, mod.local.get(node, i32), mod.i32.load(0, 0, mod.local.get(found, i32))),
                    mod.i32.store(4, 0, mod.local.get(node, i32), mod.i32.load(4, 0, mod.local.get(found, i32))),
                    mod.i32.store(8, 0, mod.local.get(node, i32), mod.i32.load(8, 0, mod.local.get(found, i32))),
                    mod.i32.store(12, 0, mod.local.get(node, i32), mod.local.get(val, i32)),
                    mod.i32.store(16, 0, mod.local.get(node, i32), mod.i32.load(16, 0, mod.local.get(found, i32))),
                    mod.local.set(newSubtree, mod.local.get(node, i32)),
                    mod.local.set(cur, mod.local.get(head, i32)),
                    mod.if(
                        mod.i32.ne(mod.local.get(cur, i32), mod.local.get(found, i32)),
                        mod.loop("__ms_reb_loop", mod.block(null, [
                            mod.local.set(node, mod.call("__alloc", [mod.i32.const(MAP_NODE_BYTES)], i32)),
                            mod.i32.store(0, 0, mod.local.get(node, i32), mod.local.get(newSubtree, i32)),
                            mod.i32.store(4, 0, mod.local.get(node, i32), mod.i32.load(4, 0, mod.local.get(cur, i32))),
                            mod.i32.store(8, 0, mod.local.get(node, i32), mod.i32.load(8, 0, mod.local.get(cur, i32))),
                            mod.i32.store(12, 0, mod.local.get(node, i32), mod.i32.load(12, 0, mod.local.get(cur, i32))),
                            mod.i32.store(16, 0, mod.local.get(node, i32), mod.i32.load(16, 0, mod.local.get(cur, i32))),
                            mod.local.set(newSubtree, mod.local.get(node, i32)),
                            mod.local.set(cur, mod.i32.load(0, 0, mod.local.get(cur, i32))),
                            mod.br("__ms_reb_loop", mod.i32.ne(mod.local.get(cur, i32), mod.local.get(found, i32))),
                        ], binaryen.none)),
                    ),
                    emitMapPathCopy(
                        mod, oldRoot, hash, shift, newSubtree, newRoot,
                        oldBr, newBr, curShift, slotOff, childOld, childNew, "__ms_upd",
                    ),
                    mod.local.set(newMap, mod.call("__alloc", [mod.i32.const(MAP_HEADER_BYTES)], i32)),
                    mod.i32.store(0, 0, mod.local.get(newMap, i32), mod.local.get(oldSize, i32)),
                    mod.i32.store(4, 0, mod.local.get(newMap, i32), mod.local.get(oldSeq, i32)),
                    mod.i32.store(8, 0, mod.local.get(newMap, i32), mod.local.get(newRoot, i32)),
                    mod.i32.store(12, 0, mod.local.get(newMap, i32), mod.i32.const(0)),
                ], binaryen.none),
            ),
        ], binaryen.none),
        mod.local.get(newMap, i32),
    ], i32);

    mod.addFunction(
        "map_set",
        binaryen.createType([i32, i32, i32]),
        i32,
        [
            i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, // 3..12
            i32, i32, i32, i32, i32, i32, i32,                // 13..19
            i32, i32, i32, i32, i32, i32,                     // 20..25
        ],
        body,
    );
}

/**
 * map_delete(mapPtr: i32, keyPtr: i32) -> i32
 * Pure immutable persistent delete: returns `mapPtr` unchanged if key is absent;
 * otherwise removes `found` from its leaf (sharing untouched tail) and path-copies
 * only the affected BranchNodes.
 */
export function generateMapDelete(mod: binaryen.Module): void {
    // Params: mapPtr=0, keyPtr=1
    // Locals:
    //   hash=2, keyLen=3, idx=4, head=5, shift=6, cur=7, candKey=8, eq=9, found=10,
    //   newMap=11, newSubtree=12, node=13, oldSize=14, oldSeq=15, oldRoot=16, newRoot=17,
    //   oldBr=18, newBr=19, curShift=20, slotOff=21, childOld=22, childNew=23
    const mapPtr = 0, keyPtr = 1;
    const hash = 2, keyLen = 3, idx = 4, head = 5, shift = 6, cur = 7, candKey = 8, eq = 9, found = 10;
    const newMap = 11, newSubtree = 12, node = 13, oldSize = 14, oldSeq = 15, oldRoot = 16, newRoot = 17;
    const oldBr = 18, newBr = 19, curShift = 20, slotOff = 21, childOld = 22, childNew = 23;
    const i32 = binaryen.i32;

    const body = mod.block(null, [
        mod.local.set(newMap, mod.local.get(mapPtr, i32)),
        mod.block("__md_done", [
            mod.if(
                mod.i32.le_s(mod.local.get(mapPtr, i32), mod.i32.const(0)),
                mod.block(null, [
                    emitAllocEmptyMap(mod, newMap),
                    mod.br("__md_done"),
                ], binaryen.none),
            ),
            mod.local.set(oldSize, mod.i32.load(0, 0, mod.local.get(mapPtr, i32))),
            mod.br("__md_done", mod.i32.eqz(mod.local.get(oldSize, i32))),
            mod.local.set(oldSeq, mod.i32.load(4, 0, mod.local.get(mapPtr, i32))),
            mod.local.set(oldRoot, mod.i32.load(8, 0, mod.local.get(mapPtr, i32))),

            emitMapHash(mod, keyPtr, hash, keyLen, idx, "__md_hash"),
            emitMapTrieDescend(mod, mod.local.get(oldRoot, i32), hash, head, shift, "__md"),
            emitMapLeafFind(mod, head, hash, keyPtr, keyLen, cur, candKey, idx, eq, found, null, "__md"),
            // Key absent -> return original handle unchanged
            mod.br("__md_done", mod.i32.eqz(mod.local.get(found, i32))),

            // Deleting the sole remaining entry yields a clean empty root
            mod.if(
                mod.i32.eq(mod.local.get(oldSize, i32), mod.i32.const(1)),
                mod.block(null, [
                    mod.local.set(newMap, mod.call("__alloc", [mod.i32.const(MAP_HEADER_BYTES)], i32)),
                    mod.i32.store(0, 0, mod.local.get(newMap, i32), mod.i32.const(0)),
                    mod.i32.store(4, 0, mod.local.get(newMap, i32), mod.local.get(oldSeq, i32)),
                    mod.i32.store(8, 0, mod.local.get(newMap, i32), mod.i32.const(0)),
                    mod.i32.store(12, 0, mod.local.get(newMap, i32), mod.i32.const(0)),
                    mod.br("__md_done"),
                ], binaryen.none),
            ),

            // Remove `found` from leaf chain (sharing untouched tail `found.next`)
            mod.local.set(newSubtree, mod.i32.load(0, 0, mod.local.get(found, i32))),
            mod.local.set(cur, mod.local.get(head, i32)),
            mod.if(
                mod.i32.ne(mod.local.get(cur, i32), mod.local.get(found, i32)),
                mod.loop("__md_reb_loop", mod.block(null, [
                    mod.local.set(node, mod.call("__alloc", [mod.i32.const(MAP_NODE_BYTES)], i32)),
                    mod.i32.store(0, 0, mod.local.get(node, i32), mod.local.get(newSubtree, i32)),
                    mod.i32.store(4, 0, mod.local.get(node, i32), mod.i32.load(4, 0, mod.local.get(cur, i32))),
                    mod.i32.store(8, 0, mod.local.get(node, i32), mod.i32.load(8, 0, mod.local.get(cur, i32))),
                    mod.i32.store(12, 0, mod.local.get(node, i32), mod.i32.load(12, 0, mod.local.get(cur, i32))),
                    mod.i32.store(16, 0, mod.local.get(node, i32), mod.i32.load(16, 0, mod.local.get(cur, i32))),
                    mod.local.set(newSubtree, mod.local.get(node, i32)),
                    mod.local.set(cur, mod.i32.load(0, 0, mod.local.get(cur, i32))),
                    mod.br("__md_reb_loop", mod.i32.ne(mod.local.get(cur, i32), mod.local.get(found, i32))),
                ], binaryen.none)),
            ),

            emitMapPathCopy(
                mod, oldRoot, hash, shift, newSubtree, newRoot,
                oldBr, newBr, curShift, slotOff, childOld, childNew, "__md",
            ),
            mod.local.set(newMap, mod.call("__alloc", [mod.i32.const(MAP_HEADER_BYTES)], i32)),
            mod.i32.store(0, 0, mod.local.get(newMap, i32), mod.i32.sub(mod.local.get(oldSize, i32), mod.i32.const(1))),
            mod.i32.store(4, 0, mod.local.get(newMap, i32), mod.local.get(oldSeq, i32)),
            mod.i32.store(8, 0, mod.local.get(newMap, i32), mod.local.get(newRoot, i32)),
            mod.i32.store(12, 0, mod.local.get(newMap, i32), mod.i32.const(0)),
        ], binaryen.none),
        mod.local.get(newMap, i32),
    ], i32);

    mod.addFunction(
        "map_delete",
        binaryen.createType([i32, i32]),
        i32,
        [
            i32, i32, i32, i32, i32, i32, i32, i32, i32, // 2..10
            i32, i32, i32, i32, i32, i32, i32,           // 11..17
            i32, i32, i32, i32, i32, i32,                // 18..23
        ],
        body,
    );
}

/**
 * Shared generator for `map_keys` (fieldOffset = 8) and `map_values` (fieldOffset = 12).
 * Allocates a standard growable array (`[ARRAY_MAGIC][cap][len][elems...]`),
 * iteratively traverses the 16-way hash trie (using an 8-frame scratch stack when
 * root is a branch node), Shell-sorts all EntryNode pointers in-place by insertion
 * sequence `seq`, and projects each node to its key pointer or value.
 */
function generateMapCollect(
    mod: binaryen.Module,
    name: "map_keys" | "map_values",
    fieldOffset: 8 | 12,
): void {
    // Params: mapPtr=0
    // Locals:
    //   sz=1, base=2, arrPtr=3, root=4, cur=5, count=6,
    //   gap=7, i=8, j=9, tmpNode=10, tmpSeq=11, prevNode=12,
    //   stackPtr=13, sp=14, frameAddr=15, brPtr=16, slot=17, child=18
    const mapPtr = 0;
    const sz = 1, base = 2, arrPtr = 3, root = 4, cur = 5, count = 6;
    const gap = 7, i = 8, j = 9, tmpNode = 10, tmpSeq = 11, prevNode = 12;
    const stackPtr = 13, sp = 14, frameAddr = 15, brPtr = 16, slot = 17, child = 18;
    const i32 = binaryen.i32;

    const elemAddr = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(idxExpr, mod.i32.const(2)));

    const body = mod.block(null, [
        mod.local.set(
            sz,
            mod.if(
                mod.i32.le_s(mod.local.get(mapPtr, i32), mod.i32.const(0)),
                mod.i32.const(0),
                mod.i32.load(0, 0, mod.local.get(mapPtr, i32)),
            ),
        ),
        // Allocate standard growable array: [ARRAY_MAGIC][cap][len][elems...]
        mod.local.set(base, mod.call("__alloc", [
            mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(sz, i32), mod.i32.const(2))),
        ], i32)),
        mod.i32.store(0, 0, mod.local.get(base, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(base, i32), mod.local.get(sz, i32)),
        mod.local.set(arrPtr, mod.i32.add(mod.local.get(base, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(arrPtr, i32), mod.local.get(sz, i32)),

        mod.if(
            mod.i32.gt_s(mod.local.get(sz, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(count, mod.i32.const(0)),
                mod.local.set(root, mod.i32.load(8, 0, mod.local.get(mapPtr, i32))),
                mod.if(
                    mod.i32.eqz(mod.i32.and(mod.local.get(root, i32), mod.i32.const(MAP_BRANCH_TAG))),
                    // Depth-0 fast path: root is directly a leaf EntryNode chain
                    mod.if(
                        mod.i32.ne(mod.local.get(root, i32), mod.i32.const(0)),
                        mod.block(null, [
                            mod.local.set(cur, mod.local.get(root, i32)),
                            mod.loop(`__${name}_leaf0`, mod.block(null, [
                                mod.i32.store(4, 0, elemAddr(mod.local.get(count, i32)), mod.local.get(cur, i32)),
                                mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                                mod.local.set(cur, mod.i32.load(0, 0, mod.local.get(cur, i32))),
                                mod.br(`__${name}_leaf0`, mod.i32.ne(mod.local.get(cur, i32), mod.i32.const(0))),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ),
                    // Iterative DFS over 16-way BranchNodes using an 8-frame (64B) explicit stack
                    mod.block(null, [
                        mod.local.set(stackPtr, mod.call("__alloc", [mod.i32.const(MAP_TRAVERSE_STACK_BYTES)], i32)),
                        mod.i32.store(0, 0, mod.local.get(stackPtr, i32), mod.i32.xor(mod.local.get(root, i32), mod.i32.const(MAP_BRANCH_TAG))),
                        mod.i32.store(4, 0, mod.local.get(stackPtr, i32), mod.i32.const(0)),
                        mod.local.set(sp, mod.i32.const(1)),
                        mod.loop(`__${name}_dfs`, mod.block(null, [
                            mod.local.set(
                                frameAddr,
                                mod.i32.add(
                                    mod.local.get(stackPtr, i32),
                                    mod.i32.shl(mod.i32.sub(mod.local.get(sp, i32), mod.i32.const(1)), mod.i32.const(3)),
                                ),
                            ),
                            mod.local.set(brPtr, mod.i32.load(0, 0, mod.local.get(frameAddr, i32))),
                            mod.local.set(slot, mod.i32.load(4, 0, mod.local.get(frameAddr, i32))),
                            mod.if(
                                mod.i32.ge_s(mod.local.get(slot, i32), mod.i32.const(16)),
                                mod.local.set(sp, mod.i32.sub(mod.local.get(sp, i32), mod.i32.const(1))),
                                mod.block(null, [
                                    mod.i32.store(4, 0, mod.local.get(frameAddr, i32), mod.i32.add(mod.local.get(slot, i32), mod.i32.const(1))),
                                    mod.local.set(
                                        child,
                                        mod.i32.load(
                                            0, 0,
                                            mod.i32.add(mod.local.get(brPtr, i32), mod.i32.shl(mod.local.get(slot, i32), mod.i32.const(2))),
                                        ),
                                    ),
                                    mod.if(
                                        mod.i32.ne(mod.local.get(child, i32), mod.i32.const(0)),
                                        mod.if(
                                            mod.i32.and(mod.local.get(child, i32), mod.i32.const(MAP_BRANCH_TAG)),
                                            // Push child BranchNode frame onto stack
                                            mod.block(null, [
                                                mod.local.set(
                                                    frameAddr,
                                                    mod.i32.add(
                                                        mod.local.get(stackPtr, i32),
                                                        mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(3)),
                                                    ),
                                                ),
                                                mod.i32.store(
                                                    0, 0,
                                                    mod.local.get(frameAddr, i32),
                                                    mod.i32.xor(mod.local.get(child, i32), mod.i32.const(MAP_BRANCH_TAG)),
                                                ),
                                                mod.i32.store(4, 0, mod.local.get(frameAddr, i32), mod.i32.const(0)),
                                                mod.local.set(sp, mod.i32.add(mod.local.get(sp, i32), mod.i32.const(1))),
                                            ], binaryen.none),
                                            // Leaf chain: append all EntryNodes to result buffer
                                            mod.block(null, [
                                                mod.local.set(cur, mod.local.get(child, i32)),
                                                mod.loop(`__${name}_cloop`, mod.block(null, [
                                                    mod.i32.store(4, 0, elemAddr(mod.local.get(count, i32)), mod.local.get(cur, i32)),
                                                    mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                                                    mod.local.set(cur, mod.i32.load(0, 0, mod.local.get(cur, i32))),
                                                    mod.br(`__${name}_cloop`, mod.i32.ne(mod.local.get(cur, i32), mod.i32.const(0))),
                                                ], binaryen.none)),
                                            ], binaryen.none),
                                        ),
                                    ),
                                ], binaryen.none),
                            ),
                            mod.br(`__${name}_dfs`, mod.i32.gt_s(mod.local.get(sp, i32), mod.i32.const(0))),
                        ], binaryen.none)),
                    ], binaryen.none),
                ),

                // Shell-sort node pointers in place by insertion order `seq` (offset 16)
                mod.if(
                    mod.i32.gt_s(mod.local.get(count, i32), mod.i32.const(1)),
                    mod.block(null, [
                        mod.local.set(gap, mod.i32.const(1)),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(gap, i32), mod.i32.div_s(mod.local.get(count, i32), mod.i32.const(3))),
                            mod.loop(`__${name}_ginit`, mod.block(null, [
                                mod.local.set(gap, mod.i32.add(mod.i32.mul(mod.local.get(gap, i32), mod.i32.const(3)), mod.i32.const(1))),
                                mod.br(`__${name}_ginit`, mod.i32.lt_s(mod.local.get(gap, i32), mod.i32.div_s(mod.local.get(count, i32), mod.i32.const(3)))),
                            ], binaryen.none)),
                        ),
                        mod.loop(`__${name}_gloop`, mod.block(null, [
                            mod.local.set(i, mod.local.get(gap, i32)),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(count, i32)),
                                mod.loop(`__${name}_iloop`, mod.block(null, [
                                    mod.local.set(tmpNode, mod.i32.load(4, 0, elemAddr(mod.local.get(i, i32)))),
                                    mod.local.set(tmpSeq, mod.i32.load(16, 0, mod.local.get(tmpNode, i32))),
                                    mod.local.set(j, mod.local.get(i, i32)),
                                    mod.block(`__${name}_jdone`, [
                                        mod.loop(`__${name}_jloop`, mod.block(null, [
                                            mod.br(`__${name}_jdone`, mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(gap, i32))),
                                            mod.local.set(prevNode, mod.i32.load(4, 0, elemAddr(mod.i32.sub(mod.local.get(j, i32), mod.local.get(gap, i32))))),
                                            mod.br(
                                                `__${name}_jdone`,
                                                mod.i32.le_s(mod.i32.load(16, 0, mod.local.get(prevNode, i32)), mod.local.get(tmpSeq, i32)),
                                            ),
                                            mod.i32.store(4, 0, elemAddr(mod.local.get(j, i32)), mod.local.get(prevNode, i32)),
                                            mod.local.set(j, mod.i32.sub(mod.local.get(j, i32), mod.local.get(gap, i32))),
                                            mod.br(`__${name}_jloop`),
                                        ], binaryen.none)),
                                    ], binaryen.none),
                                    mod.i32.store(4, 0, elemAddr(mod.local.get(j, i32)), mod.local.get(tmpNode, i32)),
                                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                    mod.br(`__${name}_iloop`, mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(count, i32))),
                                ], binaryen.none)),
                            ),
                            mod.local.set(gap, mod.i32.div_s(mod.local.get(gap, i32), mod.i32.const(3))),
                            mod.br(`__${name}_gloop`, mod.i32.ge_s(mod.local.get(gap, i32), mod.i32.const(1))),
                        ], binaryen.none)),
                    ], binaryen.none),
                ),

                // Project sorted node pointers to keyPtr (offset 8) or val (offset 12)
                mod.local.set(i, mod.i32.const(0)),
                mod.loop(`__${name}_ploop`, mod.block(null, [
                    mod.i32.store(
                        4, 0,
                        elemAddr(mod.local.get(i, i32)),
                        mod.i32.load(fieldOffset, 0, mod.i32.load(4, 0, elemAddr(mod.local.get(i, i32)))),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br(`__${name}_ploop`, mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(count, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ),
        mod.local.get(arrPtr, i32),
    ], i32);

    mod.addFunction(
        name,
        binaryen.createType([i32]),
        i32,
        [
            i32, i32, i32, i32, i32, i32, // 1..6
            i32, i32, i32, i32, i32, i32, // 7..12
            i32, i32, i32, i32, i32, i32, // 13..18
        ],
        body,
    );
}

/**
 * map_keys(mapPtr: i32) -> i32 (Array<String>)
 */
export function generateMapKeys(mod: binaryen.Module): void {
    generateMapCollect(mod, "map_keys", 8);
}

/**
 * map_values(mapPtr: i32) -> i32 (Array<T>)
 */
export function generateMapValues(mod: binaryen.Module): void {
    generateMapCollect(mod, "map_values", 12);
}

// =============================================================================
// Round 4: Zero-Import Numeric Parsing & 64-Bit Float Rounding/Conversion
// =============================================================================

/** Emit i32 predicate testing ASCII whitespace: ' ' (32), '\t' (9), '\n' (10), '\r' (13). */
function emitIsAsciiWhitespace(
    mod: binaryen.Module,
    chExpr: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    return mod.i32.or(
        mod.i32.or(
            mod.i32.eq(chExpr, mod.i32.const(32)),
            mod.i32.eq(chExpr, mod.i32.const(9)),
        ),
        mod.i32.or(
            mod.i32.eq(chExpr, mod.i32.const(10)),
            mod.i32.eq(chExpr, mod.i32.const(13)),
        ),
    );
}

/**
 * Trim leading and trailing ASCII whitespace (` `, `\t`, `\r`, `\n`) on string
 * `[len:i32][bytes...]` at `sPtrLocal`, populating `[startLocal, endLocal)`.
 */
function emitTrimAsciiWhitespace(
    mod: binaryen.Module,
    sPtrLocal: number,
    lenLocal: number,
    startLocal: number,
    endLocal: number,
    chLocal: number,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(lenLocal, mod.i32.load(0, 0, mod.local.get(sPtrLocal, i32))),
        mod.local.set(startLocal, mod.i32.const(0)),
        mod.local.set(endLocal, mod.local.get(lenLocal, i32)),
        mod.block(`${prefix}_ltrim_done`, [
            mod.loop(`${prefix}_ltrim_loop`, mod.block(null, [
                mod.br(`${prefix}_ltrim_done`, mod.i32.ge_s(mod.local.get(startLocal, i32), mod.local.get(endLocal, i32))),
                mod.local.set(
                    chLocal,
                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtrLocal, i32), mod.local.get(startLocal, i32))),
                ),
                mod.br(`${prefix}_ltrim_done`, mod.i32.eqz(emitIsAsciiWhitespace(mod, mod.local.get(chLocal, i32)))),
                mod.local.set(startLocal, mod.i32.add(mod.local.get(startLocal, i32), mod.i32.const(1))),
                mod.br(`${prefix}_ltrim_loop`),
            ], binaryen.none)),
        ], binaryen.none),
        mod.block(`${prefix}_rtrim_done`, [
            mod.loop(`${prefix}_rtrim_loop`, mod.block(null, [
                mod.br(`${prefix}_rtrim_done`, mod.i32.le_s(mod.local.get(endLocal, i32), mod.local.get(startLocal, i32))),
                mod.local.set(
                    chLocal,
                    mod.i32.load8_u(
                        4, 0,
                        mod.i32.add(
                            mod.local.get(sPtrLocal, i32),
                            mod.i32.sub(mod.local.get(endLocal, i32), mod.i32.const(1)),
                        ),
                    ),
                ),
                mod.br(`${prefix}_rtrim_done`, mod.i32.eqz(emitIsAsciiWhitespace(mod, mod.local.get(chLocal, i32)))),
                mod.local.set(endLocal, mod.i32.sub(mod.local.get(endLocal, i32), mod.i32.const(1))),
                mod.br(`${prefix}_rtrim_loop`),
            ], binaryen.none)),
        ], binaryen.none),
    ], binaryen.none);
}

/**
 * stringToInt(s: i32) -> i32 (Option<Int>)
 * Parses a trimmed optional-sign decimal integer in [-2147483648, 2147483647].
 * Returns Some(v) ([tag=1, i32 at +8], 16B) on success or None ([tag=0], 8B) on invalid/overflow.
 */
export function generateStringToInt(mod: binaryen.Module): void {
    // Params: sPtr=0 (i32)
    // Locals: len=1, start=2, end=3, pos=4, ch=5, digit=6, neg=7, ok=8, resPtr=9 (i32), acc=10 (i64)
    const sPtr = 0;
    const len = 1, start = 2, end = 3, pos = 4, ch = 5, digit = 6, neg = 7, ok = 8, resPtr = 9;
    const acc = 10;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;

    const body = mod.block(null, [
        mod.local.set(ok, mod.i32.const(0)),
        mod.local.set(acc, i64Const(mod, 0n)),
        emitTrimAsciiWhitespace(mod, sPtr, len, start, end, ch, "__sti"),
        mod.block("__sti_parse", [
            mod.br("__sti_parse", mod.i32.ge_s(mod.local.get(start, i32), mod.local.get(end, i32))),
            mod.local.set(pos, mod.local.get(start, i32)),
            mod.local.set(neg, mod.i32.const(0)),
            mod.local.set(
                ch,
                mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
            ),
            mod.if(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(45)), // '-'
                mod.block(null, [
                    mod.local.set(neg, mod.i32.const(1)),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                ], binaryen.none),
                mod.if(
                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), // '+'
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                ),
            ),
            // Require at least one digit
            mod.br("__sti_parse", mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
            mod.loop("__sti_loop", mod.block(null, [
                mod.local.set(
                    digit,
                    mod.i32.sub(
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                        mod.i32.const(48),
                    ),
                ),
                mod.br("__sti_parse", mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                mod.local.set(
                    acc,
                    mod.i64.add(
                        mod.i64.mul(mod.local.get(acc, i64), i64Const(mod, 10n)),
                        mod.i64.extend_s.i32(mod.local.get(digit, i32)),
                    ),
                ),
                // Exact 32-bit signed range check before any i64 overflow is possible
                mod.br(
                    "__sti_parse",
                    mod.if(
                        mod.local.get(neg, i32),
                        mod.i64.gt_s(mod.local.get(acc, i64), i64Const(mod, 2147483648n)),
                        mod.i64.gt_s(mod.local.get(acc, i64), i64Const(mod, 2147483647n)),
                    ),
                ),
                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                mod.br("__sti_loop", mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
            ], binaryen.none)),
            mod.if(
                mod.local.get(neg, i32),
                mod.local.set(acc, mod.i64.sub(i64Const(mod, 0n), mod.local.get(acc, i64))),
            ),
            mod.local.set(ok, mod.i32.const(1)),
        ], binaryen.none),
        mod.if(
            mod.local.get(ok, i32),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(resPtr, i32), mod.i32.wrap.i64(mod.local.get(acc, i64))),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "stringToInt",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i64],
        body,
    );
}

/**
 * stringToInt64(s: i32) -> i32 (Option<Int64>)
 * Parses a trimmed optional-sign decimal integer in [-9223372036854775808, 9223372036854775807]
 * using negative-domain i64 accumulation to avoid signed overflow at INT64_MIN.
 * Returns Some(v) ([tag=1, i64 at +8], 16B) on success or None ([tag=0], 8B) on invalid/overflow.
 */
export function generateStringToInt64(mod: binaryen.Module): void {
    // Params: sPtr=0 (i32)
    // Locals: len=1, start=2, end=3, pos=4, ch=5, digit=6, neg=7, ok=8, resPtr=9 (i32),
    //         acc=10, limit=11, digit64=12 (i64)
    const sPtr = 0;
    const len = 1, start = 2, end = 3, pos = 4, ch = 5, digit = 6, neg = 7, ok = 8, resPtr = 9;
    const acc = 10, limit = 11, digit64 = 12;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;

    const body = mod.block(null, [
        mod.local.set(ok, mod.i32.const(0)),
        mod.local.set(acc, i64Const(mod, 0n)),
        emitTrimAsciiWhitespace(mod, sPtr, len, start, end, ch, "__sti64"),
        mod.block("__sti64_parse", [
            mod.br("__sti64_parse", mod.i32.ge_s(mod.local.get(start, i32), mod.local.get(end, i32))),
            mod.local.set(pos, mod.local.get(start, i32)),
            mod.local.set(neg, mod.i32.const(0)),
            mod.local.set(
                ch,
                mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
            ),
            mod.if(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(45)), // '-'
                mod.block(null, [
                    mod.local.set(neg, mod.i32.const(1)),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                ], binaryen.none),
                mod.if(
                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), // '+'
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                ),
            ),
            mod.br("__sti64_parse", mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
            // Negative-domain bound: INT64_MIN for negative, -INT64_MAX for positive
            mod.local.set(
                limit,
                mod.if(
                    mod.local.get(neg, i32),
                    i64Const(mod, -9223372036854775808n),
                    i64Const(mod, -9223372036854775807n),
                ),
            ),
            mod.loop("__sti64_loop", mod.block(null, [
                mod.local.set(
                    digit,
                    mod.i32.sub(
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                        mod.i32.const(48),
                    ),
                ),
                mod.br("__sti64_parse", mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                // Pre-multiply overflow guard: acc < INT64_MIN / 10 (-922337203685477580)
                mod.br("__sti64_parse", mod.i64.lt_s(mod.local.get(acc, i64), i64Const(mod, -922337203685477580n))),
                mod.local.set(acc, mod.i64.mul(mod.local.get(acc, i64), i64Const(mod, 10n))),
                mod.local.set(digit64, mod.i64.extend_s.i32(mod.local.get(digit, i32))),
                // Pre-subtract overflow guard: acc - digit < limit  <=>  acc < limit + digit
                mod.br(
                    "__sti64_parse",
                    mod.i64.lt_s(
                        mod.local.get(acc, i64),
                        mod.i64.add(mod.local.get(limit, i64), mod.local.get(digit64, i64)),
                    ),
                ),
                mod.local.set(acc, mod.i64.sub(mod.local.get(acc, i64), mod.local.get(digit64, i64))),
                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                mod.br("__sti64_loop", mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
            ], binaryen.none)),
            mod.if(
                mod.i32.eqz(mod.local.get(neg, i32)),
                mod.local.set(acc, mod.i64.sub(i64Const(mod, 0n), mod.local.get(acc, i64))),
            ),
            mod.local.set(ok, mod.i32.const(1)),
        ], binaryen.none),
        mod.if(
            mod.local.get(ok, i32),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i64.store(8, 0, mod.local.get(resPtr, i32), mod.local.get(acc, i64)),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "stringToInt64",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i64, i64, i64],
        body,
    );
}

/**
 * stringToFloat(s: i32) -> i32 (Option<Float>)
 * Parses trimmed decimal and scientific-notation floating-point numbers
 * (digits, digits.digits, .digits, digits., optional e/E[+-]digits).
 * Rejects empty/malformed strings and overflow to ±Infinity/NaN.
 * Returns Some(v) ([tag=1, f64 at +8], 16B) on success or None ([tag=0], 8B) on failure.
 */
export function generateStringToFloat(mod: binaryen.Module): void {
    // Params: sPtr=0 (i32)
    // Locals:
    //   1..16 (i32): len, start, end, pos, ch, digit, neg, hasDigit,
    //                sigDigits, decExp, expNeg, expVal, expHasDigit, ok, resPtr, p
    //   17    (i64): mant
    //   18..19(f64): val, scale
    const sPtr = 0;
    const len = 1, start = 2, end = 3, pos = 4, ch = 5, digit = 6, neg = 7, hasDigit = 8;
    const sigDigits = 9, decExp = 10, expNeg = 11, expVal = 12, expHasDigit = 13, ok = 14, resPtr = 15, p = 16;
    const mant = 17;
    const val = 18, scale = 19;
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;

    // Exact IEEE-754 power-of-10 factors avoid cumulative squaring error (e.g. 1e308 exact)
    const pow10Factors: readonly [number, number][] = [
        [1, 1e1],
        [2, 1e2],
        [4, 1e4],
        [8, 1e8],
        [16, 1e16],
        [32, 1e32],
        [64, 1e64],
        [128, 1e128],
        [256, 1e256],
    ];
    const emitPow10 = (expExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(scale, mod.f64.const(1.0)),
        mod.local.set(p, expExpr),
        ...pow10Factors.map(([bit, factor]) =>
            mod.if(
                mod.i32.and(mod.local.get(p, i32), mod.i32.const(bit)),
                mod.local.set(scale, mod.f64.mul(mod.local.get(scale, f64), mod.f64.const(factor))),
            ),
        ),
    ], binaryen.none);

    const body = mod.block(null, [
        mod.local.set(ok, mod.i32.const(0)),
        mod.local.set(val, mod.f64.const(0.0)),
        emitTrimAsciiWhitespace(mod, sPtr, len, start, end, ch, "__stf"),
        mod.block("__stf_parse", [
            mod.br("__stf_parse", mod.i32.ge_s(mod.local.get(start, i32), mod.local.get(end, i32))),
            mod.local.set(pos, mod.local.get(start, i32)),
            mod.local.set(neg, mod.i32.const(0)),
            mod.local.set(
                ch,
                mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
            ),
            mod.if(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(45)), // '-'
                mod.block(null, [
                    mod.local.set(neg, mod.i32.const(1)),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                ], binaryen.none),
                mod.if(
                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), // '+'
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                ),
            ),
            mod.br("__stf_parse", mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(end, i32))),

            mod.local.set(hasDigit, mod.i32.const(0)),
            mod.local.set(sigDigits, mod.i32.const(0)),
            mod.local.set(decExp, mod.i32.const(0)),
            mod.local.set(mant, i64Const(mod, 0n)),

            // Integer part digits
            mod.block("__stf_int_done", [
                mod.loop("__stf_int_loop", mod.block(null, [
                    mod.br("__stf_int_done", mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
                    mod.local.set(
                        digit,
                        mod.i32.sub(
                            mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                            mod.i32.const(48),
                        ),
                    ),
                    mod.br("__stf_int_done", mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                    mod.local.set(hasDigit, mod.i32.const(1)),
                    mod.if(
                        mod.i32.lt_s(mod.local.get(sigDigits, i32), mod.i32.const(18)),
                        mod.if(
                            mod.i32.or(
                                mod.i32.gt_s(mod.local.get(sigDigits, i32), mod.i32.const(0)),
                                mod.i32.ne(mod.local.get(digit, i32), mod.i32.const(0)),
                            ),
                            mod.block(null, [
                                mod.local.set(
                                    mant,
                                    mod.i64.add(
                                        mod.i64.mul(mod.local.get(mant, i64), i64Const(mod, 10n)),
                                        mod.i64.extend_s.i32(mod.local.get(digit, i32)),
                                    ),
                                ),
                                mod.local.set(sigDigits, mod.i32.add(mod.local.get(sigDigits, i32), mod.i32.const(1))),
                            ], binaryen.none),
                        ),
                        mod.block(null, [
                            mod.if(
                                mod.i32.eq(mod.local.get(sigDigits, i32), mod.i32.const(18)),
                                mod.block(null, [
                                    mod.if(
                                        mod.i32.ge_s(mod.local.get(digit, i32), mod.i32.const(5)),
                                        mod.local.set(mant, mod.i64.add(mod.local.get(mant, i64), i64Const(mod, 1n))),
                                    ),
                                    mod.local.set(sigDigits, mod.i32.const(19)),
                                ], binaryen.none),
                            ),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(decExp, i32), mod.i32.const(1000000)),
                                mod.local.set(decExp, mod.i32.add(mod.local.get(decExp, i32), mod.i32.const(1))),
                            ),
                        ], binaryen.none),
                    ),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                    mod.br("__stf_int_loop"),
                ], binaryen.none)),
            ], binaryen.none),

            // Optional fractional part: '.' followed by 0+ digits
            mod.if(
                mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                mod.if(
                    mod.i32.eq(
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                        mod.i32.const(46), // '.'
                    ),
                    mod.block(null, [
                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                        mod.block("__stf_frac_done", [
                            mod.loop("__stf_frac_loop", mod.block(null, [
                                mod.br("__stf_frac_done", mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
                                mod.local.set(
                                    digit,
                                    mod.i32.sub(
                                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                                        mod.i32.const(48),
                                    ),
                                ),
                                mod.br("__stf_frac_done", mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                                mod.local.set(hasDigit, mod.i32.const(1)),
                                mod.if(
                                    mod.i32.lt_s(mod.local.get(sigDigits, i32), mod.i32.const(18)),
                                    mod.block(null, [
                                        mod.if(
                                            mod.i32.or(
                                                mod.i32.gt_s(mod.local.get(sigDigits, i32), mod.i32.const(0)),
                                                mod.i32.ne(mod.local.get(digit, i32), mod.i32.const(0)),
                                            ),
                                            mod.block(null, [
                                                mod.local.set(
                                                    mant,
                                                    mod.i64.add(
                                                        mod.i64.mul(mod.local.get(mant, i64), i64Const(mod, 10n)),
                                                        mod.i64.extend_s.i32(mod.local.get(digit, i32)),
                                                    ),
                                                ),
                                                mod.local.set(sigDigits, mod.i32.add(mod.local.get(sigDigits, i32), mod.i32.const(1))),
                                            ], binaryen.none),
                                        ),
                                        mod.if(
                                            mod.i32.gt_s(mod.local.get(decExp, i32), mod.i32.const(-1000000)),
                                            mod.local.set(decExp, mod.i32.sub(mod.local.get(decExp, i32), mod.i32.const(1))),
                                        ),
                                    ], binaryen.none),
                                    mod.if(
                                        mod.i32.eq(mod.local.get(sigDigits, i32), mod.i32.const(18)),
                                        mod.block(null, [
                                            mod.if(
                                                mod.i32.ge_s(mod.local.get(digit, i32), mod.i32.const(5)),
                                                mod.local.set(mant, mod.i64.add(mod.local.get(mant, i64), i64Const(mod, 1n))),
                                            ),
                                            mod.local.set(sigDigits, mod.i32.const(19)),
                                        ], binaryen.none),
                                    ),
                                ),
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                mod.br("__stf_frac_loop"),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),
            ),

            // Must have at least one digit in integer or fractional part
            mod.br("__stf_parse", mod.i32.eqz(mod.local.get(hasDigit, i32))),

            // Optional scientific exponent: ('e' | 'E') ['+' | '-'] digits+
            mod.if(
                mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                mod.block(null, [
                    mod.local.set(
                        ch,
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                    ),
                    mod.if(
                        mod.i32.or(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(101)), // 'e'
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(69)),  // 'E'
                        ),
                        mod.block(null, [
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                            mod.local.set(expNeg, mod.i32.const(0)),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                                mod.block(null, [
                                    mod.local.set(
                                        ch,
                                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                                    ),
                                    mod.if(
                                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(45)), // '-'
                                        mod.block(null, [
                                            mod.local.set(expNeg, mod.i32.const(1)),
                                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                        ], binaryen.none),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), // '+'
                                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                        ),
                                    ),
                                ], binaryen.none),
                            ),
                            mod.local.set(expHasDigit, mod.i32.const(0)),
                            mod.local.set(expVal, mod.i32.const(0)),
                            mod.block("__stf_exp_done", [
                                mod.loop("__stf_exp_loop", mod.block(null, [
                                    mod.br("__stf_exp_done", mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
                                    mod.local.set(
                                        digit,
                                        mod.i32.sub(
                                            mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(pos, i32))),
                                            mod.i32.const(48),
                                        ),
                                    ),
                                    mod.br("__stf_exp_done", mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                                    mod.local.set(expHasDigit, mod.i32.const(1)),
                                    mod.if(
                                        mod.i32.lt_s(mod.local.get(expVal, i32), mod.i32.const(100000)),
                                        mod.local.set(
                                            expVal,
                                            mod.i32.add(
                                                mod.i32.mul(mod.local.get(expVal, i32), mod.i32.const(10)),
                                                mod.local.get(digit, i32),
                                            ),
                                        ),
                                    ),
                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                    mod.br("__stf_exp_loop"),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.br("__stf_parse", mod.i32.eqz(mod.local.get(expHasDigit, i32))),
                            mod.local.set(
                                decExp,
                                mod.if(
                                    mod.local.get(expNeg, i32),
                                    mod.i32.sub(mod.local.get(decExp, i32), mod.local.get(expVal, i32)),
                                    mod.i32.add(mod.local.get(decExp, i32), mod.local.get(expVal, i32)),
                                ),
                            ),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),

            // Reject any trailing unparsed characters
            mod.br("__stf_parse", mod.i32.ne(mod.local.get(pos, i32), mod.local.get(end, i32))),

            // Zero mantissa: exact signed zero regardless of exponent
            mod.if(
                mod.i64.eqz(mod.local.get(mant, i64)),
                mod.block(null, [
                    mod.local.set(
                        val,
                        mod.if(
                            mod.local.get(neg, i32),
                            mod.f64.neg(mod.f64.const(0.0)),
                            mod.f64.const(0.0),
                        ),
                    ),
                    mod.local.set(ok, mod.i32.const(1)),
                    mod.br("__stf_parse"),
                ], binaryen.none),
            ),

            // Scale mantissa by 10^decExp using exact division for negative exponents
            mod.local.set(val, mod.f64.convert_s.i64(mod.local.get(mant, i64))),
            mod.if(
                mod.i32.gt_s(mod.local.get(decExp, i32), mod.i32.const(0)),
                mod.block(null, [
                    mod.br("__stf_parse", mod.i32.gt_s(mod.local.get(decExp, i32), mod.i32.const(308))),
                    emitPow10(mod.local.get(decExp, i32)),
                    mod.local.set(val, mod.f64.mul(mod.local.get(val, f64), mod.local.get(scale, f64))),
                ], binaryen.none),
                mod.if(
                    mod.i32.lt_s(mod.local.get(decExp, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.block("__stf_under_done", [
                            mod.loop("__stf_under_loop", mod.block(null, [
                                mod.br(
                                    "__stf_under_done",
                                    mod.i32.or(
                                        mod.i32.ge_s(mod.local.get(decExp, i32), mod.i32.const(-300)),
                                        mod.f64.eq(mod.local.get(val, f64), mod.f64.const(0.0)),
                                    ),
                                ),
                                mod.local.set(val, mod.f64.div(mod.local.get(val, f64), mod.f64.const(1e300))),
                                mod.local.set(decExp, mod.i32.add(mod.local.get(decExp, i32), mod.i32.const(300))),
                                mod.br("__stf_under_loop"),
                            ], binaryen.none)),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.and(
                                mod.i32.lt_s(mod.local.get(decExp, i32), mod.i32.const(0)),
                                mod.f64.ne(mod.local.get(val, f64), mod.f64.const(0.0)),
                            ),
                            mod.block(null, [
                                emitPow10(mod.i32.sub(mod.i32.const(0), mod.local.get(decExp, i32))),
                                mod.local.set(val, mod.f64.div(mod.local.get(val, f64), mod.local.get(scale, f64))),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                ),
            ),

            mod.if(
                mod.local.get(neg, i32),
                mod.local.set(val, mod.f64.neg(mod.local.get(val, f64))),
            ),
            // Reject overflow to ±Infinity or NaN
            mod.br(
                "__stf_parse",
                mod.f64.ne(mod.f64.sub(mod.local.get(val, f64), mod.local.get(val, f64)), mod.f64.const(0.0)),
            ),
            mod.local.set(ok, mod.i32.const(1)),
        ], binaryen.none),
        mod.if(
            mod.local.get(ok, i32),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.f64.store(8, 0, mod.local.get(resPtr, i32), mod.local.get(val, f64)),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "stringToFloat",
        binaryen.createType([i32]),
        i32,
        [
            i32, i32, i32, i32, i32, i32, i32, i32, // 1..8
            i32, i32, i32, i32, i32, i32, i32, i32, // 9..16
            i64,                                    // 17
            f64, f64,                               // 18..19
        ],
        body,
    );
}

/**
 * floatToInt64(x: f64) -> i64
 * Single-opcode saturating truncation toward zero (NaN -> 0n, out-of-range saturates without trapping).
 */
export function generateFloatToInt64(mod: binaryen.Module): void {
    mod.addFunction(
        "floatToInt64",
        binaryen.createType([binaryen.f64]),
        binaryen.i64,
        [],
        mod.i64.trunc_s_sat.f64(mod.local.get(0, binaryen.f64)),
    );
}

/**
 * roundFloat(x: f64) -> f64
 * Exact ECMA-262 Math.round(x) parity in full 64-bit IEEE-754 precision:
 * half-toward-+Infinity, preserves NaN/±Infinity/-0.0, exact for |x| >= 2^52 and 0.5 - 2^-54.
 */
export function generateRoundFloat(mod: binaryen.Module): void {
    // Params: x=0 (f64); Locals: fl=1 (f64), res=2 (f64)
    const x = 0, fl = 1, res = 2;
    const f64 = binaryen.f64;

    const body = mod.block(null, [
        mod.local.set(res, mod.local.get(x, f64)),
        mod.block("__rf_done", [
            // NaN or ±Infinity -> return x unchanged
            mod.br(
                "__rf_done",
                mod.f64.ne(mod.f64.sub(mod.local.get(x, f64), mod.local.get(x, f64)), mod.f64.const(0.0)),
            ),
            mod.local.set(fl, mod.f64.floor(mod.local.get(x, f64))),
            // Already an integer (includes ±0.0 and all |x| >= 2^52) -> return x unchanged
            mod.br("__rf_done", mod.f64.eq(mod.local.get(fl, f64), mod.local.get(x, f64))),
            mod.if(
                mod.f64.ge(
                    mod.f64.sub(mod.local.get(x, f64), mod.local.get(fl, f64)),
                    mod.f64.const(0.5),
                ),
                mod.block(null, [
                    mod.local.set(res, mod.f64.add(mod.local.get(fl, f64), mod.f64.const(1.0))),
                    // Preserve -0.0 when rounding negative values in [-0.5, 0) up to zero
                    mod.if(
                        mod.i32.and(
                            mod.f64.eq(mod.local.get(res, f64), mod.f64.const(0.0)),
                            mod.f64.lt(mod.local.get(x, f64), mod.f64.const(0.0)),
                        ),
                        mod.local.set(res, mod.f64.neg(mod.f64.const(0.0))),
                    ),
                ], binaryen.none),
                mod.local.set(res, mod.local.get(fl, f64)),
            ),
        ], binaryen.none),
        mod.local.get(res, f64),
    ], f64);

    mod.addFunction(
        "roundFloat",
        binaryen.createType([f64]),
        f64,
        [f64, f64],
        body,
    );
}

/**
 * floorFloat(x: f64) -> f64
 * Single-opcode IEEE-754 64-bit floor returning f64.
 */
export function generateFloorFloat(mod: binaryen.Module): void {
    mod.addFunction(
        "floorFloat",
        binaryen.createType([binaryen.f64]),
        binaryen.f64,
        [],
        mod.f64.floor(mod.local.get(0, binaryen.f64)),
    );
}

/**
 * ceilFloat(x: f64) -> f64
 * Single-opcode IEEE-754 64-bit ceil returning f64.
 */
export function generateCeilFloat(mod: binaryen.Module): void {
    mod.addFunction(
        "ceilFloat",
        binaryen.createType([binaryen.f64]),
        binaryen.f64,
        [],
        mod.f64.ceil(mod.local.get(0, binaryen.f64)),
    );
}

// =============================================================================
// Round 5: Zero-Import ISO-8601 Parsing, String Split, URI Encode & Crypto
// =============================================================================

/** FIPS 180-4 SHA-256 round constants K[0..63]. */
const SHA256_K: readonly number[] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** RFC 1321 MD5 sine-derived table T[0..63]. */
const MD5_T: readonly number[] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/** RFC 1321 MD5 per-round left-rotate shift amounts S[0..63]. */
const MD5_S: readonly number[] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/**
 * datetime_parse_iso(s: i32) -> i32 (Option<Int64>)
 * Pure-WASM RFC 3339 / ISO-8601 date and timestamp parser using Howard Hinnant's
 * exact proleptic Gregorian `days_from_civil` algorithm.
 * Returns Some(epochMs) ([tag=1, i64 at +8], 16B) on valid input, or None ([tag=0], 8B).
 */
export function generateDatetimeParseIso(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const sPtr = 0;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 1 + (locals.push(t) - 1);

    const len = alloc(i32);
    const start = alloc(i32);
    const end = alloc(i32);
    const pos = alloc(i32);
    const ch = alloc(i32);
    const d0 = alloc(i32);
    const d1 = alloc(i32);
    const year = alloc(i32);
    const month = alloc(i32);
    const day = alloc(i32);
    const maxDay = alloc(i32);
    const hour = alloc(i32);
    const min = alloc(i32);
    const sec = alloc(i32);
    const ms = alloc(i32);
    const fracDigits = alloc(i32);
    const tzSign = alloc(i32);
    const tzHour = alloc(i32);
    const tzMin = alloc(i32);
    const tzOffsetSec = alloc(i32);
    const ok = alloc(i32);
    const resPtr = alloc(i32);

    const y64 = alloc(i64);
    const era = alloc(i64);
    const yoe = alloc(i64);
    const mp = alloc(i64);
    const doy = alloc(i64);
    const doe = alloc(i64);
    const days = alloc(i64);
    const epochMs = alloc(i64);

    const byteAt = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), idxExpr));

    // Parse 2 ASCII digits at (baseExpr, baseExpr+1) into targetLocal; branch to failLabel on non-digit.
    const parse2Digits = (
        baseExpr: binaryen.ExpressionRef,
        targetLocal: number,
        failLabel: string,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(d0, mod.i32.sub(byteAt(baseExpr), mod.i32.const(48))),
            mod.br(failLabel, mod.i32.gt_u(mod.local.get(d0, i32), mod.i32.const(9))),
            mod.local.set(d1, mod.i32.sub(byteAt(mod.i32.add(baseExpr, mod.i32.const(1))), mod.i32.const(48))),
            mod.br(failLabel, mod.i32.gt_u(mod.local.get(d1, i32), mod.i32.const(9))),
            mod.local.set(
                targetLocal,
                mod.i32.add(mod.i32.mul(mod.local.get(d0, i32), mod.i32.const(10)), mod.local.get(d1, i32)),
            ),
        ], binaryen.none);

    const isLeapYear = mod.i32.or(
        mod.i32.and(
            mod.i32.eqz(mod.i32.rem_s(mod.local.get(year, i32), mod.i32.const(4))),
            mod.i32.ne(mod.i32.rem_s(mod.local.get(year, i32), mod.i32.const(100)), mod.i32.const(0)),
        ),
        mod.i32.eqz(mod.i32.rem_s(mod.local.get(year, i32), mod.i32.const(400))),
    );

    const body = mod.block(null, [
        mod.local.set(ok, mod.i32.const(0)),
        mod.local.set(epochMs, i64Const(mod, 0n)),
        emitTrimAsciiWhitespace(mod, sPtr, len, start, end, ch, "__dpi"),
        mod.block("__dpi_fail", [
            // Must have at least 10 bytes for YYYY-MM-DD
            mod.br("__dpi_fail", mod.i32.lt_s(mod.i32.sub(mod.local.get(end, i32), mod.local.get(start, i32)), mod.i32.const(10))),
            mod.local.set(pos, mod.local.get(start, i32)),
            // Verify '-' separators at +4 and +7
            mod.br("__dpi_fail", mod.i32.ne(byteAt(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(4))), mod.i32.const(45))),
            mod.br("__dpi_fail", mod.i32.ne(byteAt(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(7))), mod.i32.const(45))),
            // Parse YYYY (two 2-digit chunks)
            parse2Digits(mod.local.get(pos, i32), year, "__dpi_fail"),
            parse2Digits(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2)), maxDay, "__dpi_fail"),
            mod.local.set(year, mod.i32.add(mod.i32.mul(mod.local.get(year, i32), mod.i32.const(100)), mod.local.get(maxDay, i32))),
            // Parse MM and DD
            parse2Digits(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(5)), month, "__dpi_fail"),
            parse2Digits(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(8)), day, "__dpi_fail"),
            // Validate month in 1..12
            mod.br("__dpi_fail", mod.i32.or(
                mod.i32.lt_s(mod.local.get(month, i32), mod.i32.const(1)),
                mod.i32.gt_s(mod.local.get(month, i32), mod.i32.const(12)),
            )),
            // Exact Gregorian max days for month/year
            mod.local.set(
                maxDay,
                mod.if(
                    mod.i32.eq(mod.local.get(month, i32), mod.i32.const(2)),
                    mod.if(isLeapYear, mod.i32.const(29), mod.i32.const(28)),
                    mod.if(
                        mod.i32.or(
                            mod.i32.or(
                                mod.i32.eq(mod.local.get(month, i32), mod.i32.const(4)),
                                mod.i32.eq(mod.local.get(month, i32), mod.i32.const(6)),
                            ),
                            mod.i32.or(
                                mod.i32.eq(mod.local.get(month, i32), mod.i32.const(9)),
                                mod.i32.eq(mod.local.get(month, i32), mod.i32.const(11)),
                            ),
                        ),
                        mod.i32.const(30),
                        mod.i32.const(31),
                    ),
                ),
            ),
            mod.br("__dpi_fail", mod.i32.or(
                mod.i32.lt_s(mod.local.get(day, i32), mod.i32.const(1)),
                mod.i32.gt_s(mod.local.get(day, i32), mod.local.get(maxDay, i32)),
            )),

            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(10))),
            mod.local.set(hour, mod.i32.const(0)),
            mod.local.set(min, mod.i32.const(0)),
            mod.local.set(sec, mod.i32.const(0)),
            mod.local.set(ms, mod.i32.const(0)),
            mod.local.set(tzOffsetSec, mod.i32.const(0)),

            // Optional time component: ('T' | 't' | ' ') HH:mm [:ss [.frac]] [Z | z | (+|-)HH[:?]MM]
            mod.if(
                mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                mod.block(null, [
                    mod.local.set(ch, byteAt(mod.local.get(pos, i32))),
                    mod.br(
                        "__dpi_fail",
                        mod.i32.eqz(mod.i32.or(
                            mod.i32.or(
                                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(84)),  // 'T'
                                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(116)), // 't'
                            ),
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(32)),      // ' '
                        )),
                    ),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                    // Need at least 5 bytes for HH:mm
                    mod.br("__dpi_fail", mod.i32.gt_s(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(5)), mod.local.get(end, i32))),
                    mod.br("__dpi_fail", mod.i32.ne(byteAt(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2))), mod.i32.const(58))),
                    parse2Digits(mod.local.get(pos, i32), hour, "__dpi_fail"),
                    parse2Digits(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(3)), min, "__dpi_fail"),
                    mod.br("__dpi_fail", mod.i32.gt_s(mod.local.get(hour, i32), mod.i32.const(23))),
                    mod.br("__dpi_fail", mod.i32.gt_s(mod.local.get(min, i32), mod.i32.const(59))),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(5))),

                    // Optional seconds (:ss) and fractional seconds (.frac only when :ss is present)
                    mod.if(
                        mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                        mod.if(
                            mod.i32.eq(byteAt(mod.local.get(pos, i32)), mod.i32.const(58)), // ':'
                            mod.block(null, [
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                mod.br("__dpi_fail", mod.i32.gt_s(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2)), mod.local.get(end, i32))),
                                parse2Digits(mod.local.get(pos, i32), sec, "__dpi_fail"),
                                mod.br("__dpi_fail", mod.i32.gt_s(mod.local.get(sec, i32), mod.i32.const(59))),
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2))),

                                // Optional fractional seconds: '.' followed by 1+ ASCII digits
                                mod.if(
                                    mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                                    mod.if(
                                        mod.i32.eq(byteAt(mod.local.get(pos, i32)), mod.i32.const(46)), // '.'
                                        mod.block(null, [
                                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                            mod.local.set(fracDigits, mod.i32.const(0)),
                                            mod.block("__dpi_frac_done", [
                                                mod.loop("__dpi_frac_loop", mod.block(null, [
                                                    mod.br("__dpi_frac_done", mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(end, i32))),
                                                    mod.local.set(d0, mod.i32.sub(byteAt(mod.local.get(pos, i32)), mod.i32.const(48))),
                                                    mod.br("__dpi_frac_done", mod.i32.gt_u(mod.local.get(d0, i32), mod.i32.const(9))),
                                                    mod.if(
                                                        mod.i32.eq(mod.local.get(fracDigits, i32), mod.i32.const(0)),
                                                        mod.local.set(ms, mod.i32.mul(mod.local.get(d0, i32), mod.i32.const(100))),
                                                        mod.if(
                                                            mod.i32.eq(mod.local.get(fracDigits, i32), mod.i32.const(1)),
                                                            mod.local.set(ms, mod.i32.add(mod.local.get(ms, i32), mod.i32.mul(mod.local.get(d0, i32), mod.i32.const(10)))),
                                                            mod.if(
                                                                mod.i32.eq(mod.local.get(fracDigits, i32), mod.i32.const(2)),
                                                                mod.local.set(ms, mod.i32.add(mod.local.get(ms, i32), mod.local.get(d0, i32))),
                                                            ),
                                                        ),
                                                    ),
                                                    mod.local.set(fracDigits, mod.i32.add(mod.local.get(fracDigits, i32), mod.i32.const(1))),
                                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                                    mod.br("__dpi_frac_loop"),
                                                ], binaryen.none)),
                                            ], binaryen.none),
                                            mod.br("__dpi_fail", mod.i32.eqz(mod.local.get(fracDigits, i32))),
                                        ], binaryen.none),
                                    ),
                                ),
                            ], binaryen.none),
                        ),
                    ),

                    // Optional timezone suffix: Z / z / +HH:MM / -HH:MM / +HHMM / -HHMM
                    mod.if(
                        mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                        mod.block(null, [
                            mod.local.set(ch, byteAt(mod.local.get(pos, i32))),
                            mod.if(
                                mod.i32.or(
                                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(90)),  // 'Z'
                                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(122)), // 'z'
                                ),
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                mod.block(null, [
                                    mod.if(
                                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), // '+'
                                        mod.local.set(tzSign, mod.i32.const(1)),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(45)), // '-'
                                            mod.local.set(tzSign, mod.i32.const(-1)),
                                            mod.br("__dpi_fail"),
                                        ),
                                    ),
                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                    mod.br("__dpi_fail", mod.i32.gt_s(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2)), mod.local.get(end, i32))),
                                    parse2Digits(mod.local.get(pos, i32), tzHour, "__dpi_fail"),
                                    mod.br("__dpi_fail", mod.i32.gt_s(mod.local.get(tzHour, i32), mod.i32.const(23))),
                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2))),
                                    mod.if(
                                        mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(end, i32)),
                                        mod.if(
                                            mod.i32.eq(byteAt(mod.local.get(pos, i32)), mod.i32.const(58)), // ':'
                                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                        ),
                                    ),
                                    mod.br("__dpi_fail", mod.i32.gt_s(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2)), mod.local.get(end, i32))),
                                    parse2Digits(mod.local.get(pos, i32), tzMin, "__dpi_fail"),
                                    mod.br("__dpi_fail", mod.i32.gt_s(mod.local.get(tzMin, i32), mod.i32.const(59))),
                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2))),
                                    mod.local.set(
                                        tzOffsetSec,
                                        mod.i32.mul(
                                            mod.local.get(tzSign, i32),
                                            mod.i32.add(
                                                mod.i32.mul(mod.local.get(tzHour, i32), mod.i32.const(3600)),
                                                mod.i32.mul(mod.local.get(tzMin, i32), mod.i32.const(60)),
                                            ),
                                        ),
                                    ),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                    ),
                    // Reject any trailing unparsed bytes
                    mod.br("__dpi_fail", mod.i32.ne(mod.local.get(pos, i32), mod.local.get(end, i32))),
                ], binaryen.none),
            ),

            // Howard Hinnant days_from_civil(year, month, day) in i64
            mod.local.set(
                y64,
                mod.i64.sub(
                    mod.i64.extend_s.i32(mod.local.get(year, i32)),
                    mod.if(
                        mod.i32.le_s(mod.local.get(month, i32), mod.i32.const(2)),
                        i64Const(mod, 1n),
                        i64Const(mod, 0n),
                    ),
                ),
            ),
            mod.local.set(
                era,
                mod.i64.div_s(
                    mod.if(
                        mod.i64.ge_s(mod.local.get(y64, i64), i64Const(mod, 0n)),
                        mod.local.get(y64, i64),
                        mod.i64.sub(mod.local.get(y64, i64), i64Const(mod, 399n)),
                    ),
                    i64Const(mod, 400n),
                ),
            ),
            mod.local.set(yoe, mod.i64.sub(mod.local.get(y64, i64), mod.i64.mul(mod.local.get(era, i64), i64Const(mod, 400n)))),
            mod.local.set(
                mp,
                mod.i64.extend_s.i32(
                    mod.i32.add(
                        mod.local.get(month, i32),
                        mod.if(
                            mod.i32.gt_s(mod.local.get(month, i32), mod.i32.const(2)),
                            mod.i32.const(-3),
                            mod.i32.const(9),
                        ),
                    ),
                ),
            ),
            mod.local.set(
                doy,
                mod.i64.sub(
                    mod.i64.add(
                        mod.i64.div_s(
                            mod.i64.add(mod.i64.mul(i64Const(mod, 153n), mod.local.get(mp, i64)), i64Const(mod, 2n)),
                            i64Const(mod, 5n),
                        ),
                        mod.i64.extend_s.i32(mod.local.get(day, i32)),
                    ),
                    i64Const(mod, 1n),
                ),
            ),
            mod.local.set(
                doe,
                mod.i64.add(
                    mod.i64.sub(
                        mod.i64.add(
                            mod.i64.mul(mod.local.get(yoe, i64), i64Const(mod, 365n)),
                            mod.i64.div_s(mod.local.get(yoe, i64), i64Const(mod, 4n)),
                        ),
                        mod.i64.div_s(mod.local.get(yoe, i64), i64Const(mod, 100n)),
                    ),
                    mod.local.get(doy, i64),
                ),
            ),
            mod.local.set(
                days,
                mod.i64.sub(
                    mod.i64.add(mod.i64.mul(mod.local.get(era, i64), i64Const(mod, 146097n)), mod.local.get(doe, i64)),
                    i64Const(mod, 719468n),
                ),
            ),
            mod.local.set(
                epochMs,
                mod.i64.add(
                    mod.i64.mul(
                        mod.i64.add(
                            mod.i64.mul(mod.local.get(days, i64), i64Const(mod, 86400n)),
                            mod.i64.extend_s.i32(
                                mod.i32.sub(
                                    mod.i32.add(
                                        mod.i32.add(
                                            mod.i32.mul(mod.local.get(hour, i32), mod.i32.const(3600)),
                                            mod.i32.mul(mod.local.get(min, i32), mod.i32.const(60)),
                                        ),
                                        mod.local.get(sec, i32),
                                    ),
                                    mod.local.get(tzOffsetSec, i32),
                                ),
                            ),
                        ),
                        i64Const(mod, 1000n),
                    ),
                    mod.i64.extend_s.i32(mod.local.get(ms, i32)),
                ),
            ),
            mod.local.set(ok, mod.i32.const(1)),
        ], binaryen.none),

        mod.if(
            mod.local.get(ok, i32),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i64.store(8, 0, mod.local.get(resPtr, i32), mod.local.get(epochMs, i64)),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "datetime_parse_iso",
        binaryen.createType([i32]),
        i32,
        locals,
        body,
    );
}

/**
 * string_split(s: i32, delim: i32) -> i32 (Array<String>)
 * Pure-WASM delimiter-based string splitter returning a standard growable
 * Array<String> ([ARRAY_MAGIC][cap][len][strPtr0...]).
 * Non-empty delimiter matches exact UTF-8 byte sequences non-overlappingly;
 * empty delimiter splits into individual UTF-8 code points ('' -> []).
 */
export function generateStringSplit(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const sPtr = 0, dPtr = 1;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 2 + (locals.push(t) - 1);

    const sLen = alloc(i32);
    const dLen = alloc(i32);
    const limit = alloc(i32);
    const count = alloc(i32);
    const i = alloc(i32);
    const j = alloc(i32);
    const matched = alloc(i32);
    const segStart = alloc(i32);
    const segLen = alloc(i32);
    const outIdx = alloc(i32);
    const base = alloc(i32);
    const arrPtr = alloc(i32);
    const elemPtr = alloc(i32);
    const b = alloc(i32);
    const cpLen = alloc(i32);

    const emitCheckMatchAtI = (misLabel: string, inLabel: string): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(matched, mod.i32.const(1)),
            mod.local.set(j, mod.i32.const(0)),
            mod.block(misLabel, [
                mod.loop(inLabel, mod.block(null, [
                    mod.if(
                        mod.i32.ne(
                            mod.i32.load8_u(
                                4, 0,
                                mod.i32.add(mod.local.get(sPtr, i32), mod.i32.add(mod.local.get(i, i32), mod.local.get(j, i32))),
                            ),
                            mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(dPtr, i32), mod.local.get(j, i32))),
                        ),
                        mod.block(null, [
                            mod.local.set(matched, mod.i32.const(0)),
                            mod.br(misLabel),
                        ], binaryen.none),
                    ),
                    mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                    mod.br(inLabel, mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(dLen, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ], binaryen.none);

    const emitUtf8StepLen = (): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(b, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32)))),
            mod.local.set(
                cpLen,
                mod.if(
                    mod.i32.lt_u(mod.local.get(b, i32), mod.i32.const(0x80)),
                    mod.i32.const(1),
                    mod.if(
                        mod.i32.eq(mod.i32.and(mod.local.get(b, i32), mod.i32.const(0xE0)), mod.i32.const(0xC0)),
                        mod.i32.const(2),
                        mod.if(
                            mod.i32.eq(mod.i32.and(mod.local.get(b, i32), mod.i32.const(0xF0)), mod.i32.const(0xE0)),
                            mod.i32.const(3),
                            mod.if(
                                mod.i32.eq(mod.i32.and(mod.local.get(b, i32), mod.i32.const(0xF8)), mod.i32.const(0xF0)),
                                mod.i32.const(4),
                                mod.i32.const(1),
                            ),
                        ),
                    ),
                ),
            ),
            mod.if(
                mod.i32.gt_s(mod.i32.add(mod.local.get(i, i32), mod.local.get(cpLen, i32)), mod.local.get(sLen, i32)),
                mod.local.set(cpLen, mod.i32.sub(mod.local.get(sLen, i32), mod.local.get(i, i32))),
            ),
        ], binaryen.none);

    const emitAllocArray = (lenExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(base, mod.call("__alloc", [
                mod.i32.add(mod.i32.const(12), mod.i32.shl(lenExpr, mod.i32.const(2))),
            ], i32)),
            mod.i32.store(0, 0, mod.local.get(base, i32), mod.i32.const(ARRAY_MAGIC)),
            mod.i32.store(4, 0, mod.local.get(base, i32), lenExpr),
            mod.local.set(arrPtr, mod.i32.add(mod.local.get(base, i32), mod.i32.const(8))),
            mod.i32.store(0, 0, mod.local.get(arrPtr, i32), lenExpr),
        ], binaryen.none);

    const emitPushSlice = (startExpr: binaryen.ExpressionRef, lenExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(segLen, lenExpr),
            mod.local.set(elemPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(segLen, i32))], i32)),
            mod.i32.store(0, 0, mod.local.get(elemPtr, i32), mod.local.get(segLen, i32)),
            mod.if(
                mod.i32.gt_s(mod.local.get(segLen, i32), mod.i32.const(0)),
                mod.mem.copy(
                    mod.i32.add(mod.local.get(elemPtr, i32), mod.i32.const(4)),
                    mod.i32.add(mod.i32.add(mod.local.get(sPtr, i32), mod.i32.const(4)), startExpr),
                    mod.local.get(segLen, i32),
                ),
            ),
            mod.i32.store(
                4, 0,
                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(outIdx, i32), mod.i32.const(2))),
                mod.local.get(elemPtr, i32),
            ),
            mod.local.set(outIdx, mod.i32.add(mod.local.get(outIdx, i32), mod.i32.const(1))),
        ], binaryen.none);

    const body = mod.block(null, [
        mod.local.set(sLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(dLen, mod.i32.load(0, 0, mod.local.get(dPtr, i32))),
        mod.if(
            mod.i32.le_s(mod.local.get(dLen, i32), mod.i32.const(0)),
            // Empty delimiter: split by UTF-8 code points ('' -> [])
            mod.if(
                mod.i32.le_s(mod.local.get(sLen, i32), mod.i32.const(0)),
                emitAllocArray(mod.i32.const(0)),
                mod.block(null, [
                    mod.local.set(count, mod.i32.const(0)),
                    mod.local.set(i, mod.i32.const(0)),
                    mod.loop("__ss_cp_cnt", mod.block(null, [
                        emitUtf8StepLen(),
                        mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.local.get(cpLen, i32))),
                        mod.br("__ss_cp_cnt", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(sLen, i32))),
                    ], binaryen.none)),
                    emitAllocArray(mod.local.get(count, i32)),
                    mod.local.set(i, mod.i32.const(0)),
                    mod.local.set(outIdx, mod.i32.const(0)),
                    mod.loop("__ss_cp_emit", mod.block(null, [
                        emitUtf8StepLen(),
                        emitPushSlice(mod.local.get(i, i32), mod.local.get(cpLen, i32)),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.local.get(cpLen, i32))),
                        mod.br("__ss_cp_emit", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(sLen, i32))),
                    ], binaryen.none)),
                ], binaryen.none),
            ),
            // Non-empty delimiter: 2-pass non-overlapping split
            mod.block(null, [
                mod.local.set(count, mod.i32.const(0)),
                mod.local.set(limit, mod.i32.sub(mod.local.get(sLen, i32), mod.local.get(dLen, i32))),
                mod.if(
                    mod.i32.ge_s(mod.local.get(limit, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(i, mod.i32.const(0)),
                        mod.loop("__ss_cnt", mod.block(null, [
                            emitCheckMatchAtI("__ss_cnt_mis", "__ss_cnt_in"),
                            mod.if(
                                mod.local.get(matched, i32),
                                mod.block(null, [
                                    mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.local.get(dLen, i32))),
                                ], binaryen.none),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            ),
                            mod.br("__ss_cnt", mod.i32.le_s(mod.local.get(i, i32), mod.local.get(limit, i32))),
                        ], binaryen.none)),
                    ], binaryen.none),
                ),
                emitAllocArray(mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                mod.local.set(segStart, mod.i32.const(0)),
                mod.local.set(outIdx, mod.i32.const(0)),
                mod.if(
                    mod.i32.ge_s(mod.local.get(limit, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(i, mod.i32.const(0)),
                        mod.loop("__ss_emit", mod.block(null, [
                            emitCheckMatchAtI("__ss_emit_mis", "__ss_emit_in"),
                            mod.if(
                                mod.local.get(matched, i32),
                                mod.block(null, [
                                    emitPushSlice(
                                        mod.local.get(segStart, i32),
                                        mod.i32.sub(mod.local.get(i, i32), mod.local.get(segStart, i32)),
                                    ),
                                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.local.get(dLen, i32))),
                                    mod.local.set(segStart, mod.local.get(i, i32)),
                                ], binaryen.none),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            ),
                            mod.br("__ss_emit", mod.i32.le_s(mod.local.get(i, i32), mod.local.get(limit, i32))),
                        ], binaryen.none)),
                    ], binaryen.none),
                ),
                // Final trailing segment [segStart, sLen)
                emitPushSlice(
                    mod.local.get(segStart, i32),
                    mod.i32.sub(mod.local.get(sLen, i32), mod.local.get(segStart, i32)),
                ),
            ], binaryen.none),
        ),
        mod.local.get(arrPtr, i32),
    ], i32);

    mod.addFunction(
        "string_split",
        binaryen.createType([i32, i32]),
        i32,
        locals,
        body,
    );
}

/**
 * uri_encode(s: i32) -> i32 (String)
 * Pure-WASM RFC 3986 percent-encoding: unreserved ASCII bytes
 * ('A'-'Z', 'a'-'z', '0'-'9', '-', '_', '.', '~') pass through verbatim;
 * all other bytes encode as '%' followed by two uppercase hex digits.
 */
export function generateUriEncode(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const sPtr = 0;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 1 + (locals.push(t) - 1);

    const len = alloc(i32);
    const outLen = alloc(i32);
    const i = alloc(i32);
    const outPos = alloc(i32);
    const b = alloc(i32);
    const nib = alloc(i32);
    const resPtr = alloc(i32);

    const isUnreserved = (): binaryen.ExpressionRef =>
        mod.i32.or(
            mod.i32.or(
                mod.i32.le_u(mod.i32.sub(mod.local.get(b, i32), mod.i32.const(65)), mod.i32.const(25)), // 'A'-'Z'
                mod.i32.le_u(mod.i32.sub(mod.local.get(b, i32), mod.i32.const(97)), mod.i32.const(25)), // 'a'-'z'
            ),
            mod.i32.or(
                mod.i32.le_u(mod.i32.sub(mod.local.get(b, i32), mod.i32.const(48)), mod.i32.const(9)),  // '0'-'9'
                mod.i32.or(
                    mod.i32.or(
                        mod.i32.eq(mod.local.get(b, i32), mod.i32.const(45)),  // '-'
                        mod.i32.eq(mod.local.get(b, i32), mod.i32.const(95)),  // '_'
                    ),
                    mod.i32.or(
                        mod.i32.eq(mod.local.get(b, i32), mod.i32.const(46)),  // '.'
                        mod.i32.eq(mod.local.get(b, i32), mod.i32.const(126)), // '~'
                    ),
                ),
            ),
        );

    const upperHexChar = (): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.lt_u(mod.local.get(nib, i32), mod.i32.const(10)),
            mod.i32.add(mod.i32.const(48), mod.local.get(nib, i32)),
            mod.i32.add(mod.i32.const(55), mod.local.get(nib, i32)),
        );

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(outLen, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(i, mod.i32.const(0)),
                mod.loop("__ue_cnt", mod.block(null, [
                    mod.local.set(b, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32)))),
                    mod.local.set(
                        outLen,
                        mod.i32.add(
                            mod.local.get(outLen, i32),
                            mod.if(isUnreserved(), mod.i32.const(1), mod.i32.const(3)),
                        ),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__ue_cnt", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outLen, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outLen, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(i, mod.i32.const(0)),
                mod.local.set(outPos, mod.i32.const(0)),
                mod.loop("__ue_out", mod.block(null, [
                    mod.local.set(b, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32)))),
                    mod.if(
                        isUnreserved(),
                        mod.block(null, [
                            mod.i32.store8(4, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(outPos, i32)), mod.local.get(b, i32)),
                            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(1))),
                        ], binaryen.none),
                        mod.block(null, [
                            mod.i32.store8(4, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(outPos, i32)), mod.i32.const(37)), // '%'
                            mod.local.set(nib, mod.i32.and(mod.i32.shr_u(mod.local.get(b, i32), mod.i32.const(4)), mod.i32.const(15))),
                            mod.i32.store8(5, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(outPos, i32)), upperHexChar()),
                            mod.local.set(nib, mod.i32.and(mod.local.get(b, i32), mod.i32.const(15))),
                            mod.i32.store8(6, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(outPos, i32)), upperHexChar()),
                            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(3))),
                        ], binaryen.none),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__ue_out", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "uri_encode",
        binaryen.createType([i32]),
        i32,
        locals,
        body,
    );
}

/**
 * Emit inline lowercase hex encoding of `rawLenExpr` bytes at `rawPtrLocal`
 * into a freshly allocated Edict string pointer stored in `resPtrLocal`.
 */
function emitHexEncodeLower(
    mod: binaryen.Module,
    rawPtrLocal: number,
    rawLenExpr: binaryen.ExpressionRef,
    resPtrLocal: number,
    iLocal: number,
    bLocal: number,
    nibLocal: number,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const lowerHex = (): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.lt_u(mod.local.get(nibLocal, i32), mod.i32.const(10)),
            mod.i32.add(mod.i32.const(48), mod.local.get(nibLocal, i32)),
            mod.i32.add(mod.i32.const(87), mod.local.get(nibLocal, i32)),
        );
    return mod.block(null, [
        mod.local.set(
            resPtrLocal,
            mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.i32.shl(rawLenExpr, mod.i32.const(1)))], i32),
        ),
        mod.i32.store(0, 0, mod.local.get(resPtrLocal, i32), mod.i32.shl(rawLenExpr, mod.i32.const(1))),
        mod.local.set(iLocal, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(rawLenExpr, mod.i32.const(0)),
            mod.loop(`${prefix}_hex`, mod.block(null, [
                mod.local.set(bLocal, mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(rawPtrLocal, i32), mod.local.get(iLocal, i32)))),
                mod.local.set(nibLocal, mod.i32.and(mod.i32.shr_u(mod.local.get(bLocal, i32), mod.i32.const(4)), mod.i32.const(15))),
                mod.i32.store8(
                    4, 0,
                    mod.i32.add(mod.local.get(resPtrLocal, i32), mod.i32.shl(mod.local.get(iLocal, i32), mod.i32.const(1))),
                    lowerHex(),
                ),
                mod.local.set(nibLocal, mod.i32.and(mod.local.get(bLocal, i32), mod.i32.const(15))),
                mod.i32.store8(
                    5, 0,
                    mod.i32.add(mod.local.get(resPtrLocal, i32), mod.i32.shl(mod.local.get(iLocal, i32), mod.i32.const(1))),
                    lowerHex(),
                ),
                mod.local.set(iLocal, mod.i32.add(mod.local.get(iLocal, i32), mod.i32.const(1))),
                mod.br(`${prefix}_hex`, mod.i32.lt_s(mod.local.get(iLocal, i32), rawLenExpr)),
            ], binaryen.none)),
        ),
    ], binaryen.none);
}

/** Emit FIPS 180-4 SHA-256 K[0..63] table initialization at `kBufLocal + 0..255`. */
function emitInitSha256Table(mod: binaryen.Module, kBufLocal: number): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const stmts: binaryen.ExpressionRef[] = [];
    for (let t = 0; t < 64; t++) {
        stmts.push(mod.i32.store(t * 4, 0, mod.local.get(kBufLocal, i32), mod.i32.const(SHA256_K[t]! | 0)));
    }
    return mod.block(null, stmts, binaryen.none);
}

/** Emit RFC 1321 MD5 T[0..63] (+0..255) and S[0..63] (+256..319) table initialization at `tBufLocal`. */
function emitInitMd5Table(mod: binaryen.Module, tBufLocal: number): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const stmts: binaryen.ExpressionRef[] = [];
    for (let t = 0; t < 64; t++) {
        stmts.push(mod.i32.store(t * 4, 0, mod.local.get(tBufLocal, i32), mod.i32.const(MD5_T[t]! | 0)));
    }
    for (let t = 0; t < 64; t++) {
        stmts.push(mod.i32.store8(256 + t, 0, mod.local.get(tBufLocal, i32), mod.i32.const(MD5_S[t]!)));
    }
    return mod.block(null, stmts, binaryen.none);
}

interface Sha256Locals {
    msgPtr: number;
    msgLen: number;
    outPtr: number;
    scratchPtr: number; // 512 bytes: K[0..63] at +0, W[0..63] at +256
    padBuf: number;
    paddedLen: number;
    blkOff: number;
    t: number;
    wAddr: number;
    x: number;
    y: number;
    s0: number;
    s1: number;
    temp1: number;
    temp2: number;
    h0: number;
    h1: number;
    h2: number;
    h3: number;
    h4: number;
    h5: number;
    h6: number;
    h7: number;
    a: number;
    b: number;
    c: number;
    d: number;
    e: number;
    f: number;
    g: number;
    h: number;
}

/**
 * Emit inline FIPS 180-4 SHA-256 over raw byte slice `(L.msgPtr, L.msgLen)`
 * writing 32 raw digest bytes to `L.outPtr`. Assumes `L.scratchPtr + 0..255`
 * already holds `SHA256_K[0..63]` (and uses `+256..511` for message schedule `W`).
 */
function emitSha256Raw(mod: binaryen.Module, L: Sha256Locals, prefix: string): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const rotr = (loc: number, n: number): binaryen.ExpressionRef =>
        mod.i32.or(
            mod.i32.shr_u(mod.local.get(loc, i32), mod.i32.const(n)),
            mod.i32.shl(mod.local.get(loc, i32), mod.i32.const(32 - n)),
        );
    const storeBe32 = (baseExpr: binaryen.ExpressionRef, offset: number, valLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.i32.store8(offset, 0, baseExpr, mod.i32.and(mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(24)), mod.i32.const(255))),
            mod.i32.store8(offset + 1, 0, baseExpr, mod.i32.and(mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(16)), mod.i32.const(255))),
            mod.i32.store8(offset + 2, 0, baseExpr, mod.i32.and(mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(8)), mod.i32.const(255))),
            mod.i32.store8(offset + 3, 0, baseExpr, mod.i32.and(mod.local.get(valLocal, i32), mod.i32.const(255))),
        ], binaryen.none);

    return mod.block(null, [
        // Padded length = ((msgLen + 9) + 63) & ~63 = (msgLen + 72) & -64
        mod.local.set(L.paddedLen, mod.i32.and(mod.i32.add(mod.local.get(L.msgLen, i32), mod.i32.const(72)), mod.i32.const(-64))),
        mod.local.set(L.padBuf, mod.call("__alloc", [mod.local.get(L.paddedLen, i32)], i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(L.msgLen, i32), mod.i32.const(0)),
            mod.mem.copy(mod.local.get(L.padBuf, i32), mod.local.get(L.msgPtr, i32), mod.local.get(L.msgLen, i32)),
        ),
        // Zero padding tail [msgLen .. paddedLen - 1]
        mod.local.set(L.t, mod.local.get(L.msgLen, i32)),
        mod.loop(`${prefix}_zero`, mod.block(null, [
            mod.i32.store8(0, 0, mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.t, i32)), mod.i32.const(0)),
            mod.local.set(L.t, mod.i32.add(mod.local.get(L.t, i32), mod.i32.const(1))),
            mod.br(`${prefix}_zero`, mod.i32.lt_s(mod.local.get(L.t, i32), mod.local.get(L.paddedLen, i32))),
        ], binaryen.none)),
        // Append 0x80 marker and 64-bit big-endian bit length
        mod.i32.store8(0, 0, mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.msgLen, i32)), mod.i32.const(0x80)),
        mod.local.set(L.x, mod.i32.shr_u(mod.local.get(L.msgLen, i32), mod.i32.const(29))),
        mod.local.set(L.y, mod.i32.shl(mod.local.get(L.msgLen, i32), mod.i32.const(3))),
        mod.local.set(L.wAddr, mod.i32.sub(mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.paddedLen, i32)), mod.i32.const(8))),
        storeBe32(mod.local.get(L.wAddr, i32), 0, L.x),
        storeBe32(mod.local.get(L.wAddr, i32), 4, L.y),

        // Initial hash state H0..H7
        mod.local.set(L.h0, mod.i32.const(0x6a09e667 | 0)),
        mod.local.set(L.h1, mod.i32.const(0xbb67ae85 | 0)),
        mod.local.set(L.h2, mod.i32.const(0x3c6ef372 | 0)),
        mod.local.set(L.h3, mod.i32.const(0xa54ff53a | 0)),
        mod.local.set(L.h4, mod.i32.const(0x510e527f | 0)),
        mod.local.set(L.h5, mod.i32.const(0x9b05688c | 0)),
        mod.local.set(L.h6, mod.i32.const(0x1f83d9ab | 0)),
        mod.local.set(L.h7, mod.i32.const(0x5be0cd19 | 0)),

        // Process each 64-byte block
        mod.local.set(L.blkOff, mod.i32.const(0)),
        mod.loop(`${prefix}_blk`, mod.block(null, [
            // Load W[0..15] as big-endian u32
            mod.local.set(L.t, mod.i32.const(0)),
            mod.loop(`${prefix}_w0`, mod.block(null, [
                mod.local.set(
                    L.wAddr,
                    mod.i32.add(
                        mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.blkOff, i32)),
                        mod.i32.shl(mod.local.get(L.t, i32), mod.i32.const(2)),
                    ),
                ),
                mod.i32.store(
                    256, 0,
                    mod.i32.add(mod.local.get(L.scratchPtr, i32), mod.i32.shl(mod.local.get(L.t, i32), mod.i32.const(2))),
                    mod.i32.or(
                        mod.i32.or(
                            mod.i32.shl(mod.i32.load8_u(0, 0, mod.local.get(L.wAddr, i32)), mod.i32.const(24)),
                            mod.i32.shl(mod.i32.load8_u(1, 0, mod.local.get(L.wAddr, i32)), mod.i32.const(16)),
                        ),
                        mod.i32.or(
                            mod.i32.shl(mod.i32.load8_u(2, 0, mod.local.get(L.wAddr, i32)), mod.i32.const(8)),
                            mod.i32.load8_u(3, 0, mod.local.get(L.wAddr, i32)),
                        ),
                    ),
                ),
                mod.local.set(L.t, mod.i32.add(mod.local.get(L.t, i32), mod.i32.const(1))),
                mod.br(`${prefix}_w0`, mod.i32.lt_s(mod.local.get(L.t, i32), mod.i32.const(16))),
            ], binaryen.none)),

            // Expand W[16..63]
            mod.local.set(L.t, mod.i32.const(16)),
            mod.loop(`${prefix}_w1`, mod.block(null, [
                mod.local.set(L.wAddr, mod.i32.add(mod.local.get(L.scratchPtr, i32), mod.i32.shl(mod.local.get(L.t, i32), mod.i32.const(2)))),
                mod.local.set(L.x, mod.i32.load(256 - 60, 0, mod.local.get(L.wAddr, i32))), // W[t-15]
                mod.local.set(L.s0, mod.i32.xor(mod.i32.xor(rotr(L.x, 7), rotr(L.x, 18)), mod.i32.shr_u(mod.local.get(L.x, i32), mod.i32.const(3)))),
                mod.local.set(L.y, mod.i32.load(256 - 8, 0, mod.local.get(L.wAddr, i32))),  // W[t-2]
                mod.local.set(L.s1, mod.i32.xor(mod.i32.xor(rotr(L.y, 17), rotr(L.y, 19)), mod.i32.shr_u(mod.local.get(L.y, i32), mod.i32.const(10)))),
                mod.i32.store(
                    256, 0,
                    mod.local.get(L.wAddr, i32),
                    mod.i32.add(
                        mod.i32.add(mod.i32.load(256 - 64, 0, mod.local.get(L.wAddr, i32)), mod.local.get(L.s0, i32)),
                        mod.i32.add(mod.i32.load(256 - 28, 0, mod.local.get(L.wAddr, i32)), mod.local.get(L.s1, i32)),
                    ),
                ),
                mod.local.set(L.t, mod.i32.add(mod.local.get(L.t, i32), mod.i32.const(1))),
                mod.br(`${prefix}_w1`, mod.i32.lt_s(mod.local.get(L.t, i32), mod.i32.const(64))),
            ], binaryen.none)),

            // Working variables a..h
            mod.local.set(L.a, mod.local.get(L.h0, i32)),
            mod.local.set(L.b, mod.local.get(L.h1, i32)),
            mod.local.set(L.c, mod.local.get(L.h2, i32)),
            mod.local.set(L.d, mod.local.get(L.h3, i32)),
            mod.local.set(L.e, mod.local.get(L.h4, i32)),
            mod.local.set(L.f, mod.local.get(L.h5, i32)),
            mod.local.set(L.g, mod.local.get(L.h6, i32)),
            mod.local.set(L.h, mod.local.get(L.h7, i32)),

            // 64 compression rounds
            mod.local.set(L.t, mod.i32.const(0)),
            mod.loop(`${prefix}_rnd`, mod.block(null, [
                mod.local.set(L.wAddr, mod.i32.add(mod.local.get(L.scratchPtr, i32), mod.i32.shl(mod.local.get(L.t, i32), mod.i32.const(2)))),
                mod.local.set(L.s1, mod.i32.xor(mod.i32.xor(rotr(L.e, 6), rotr(L.e, 11)), rotr(L.e, 25))),
                mod.local.set(
                    L.x, // ch = (e & f) ^ (~e & g)
                    mod.i32.xor(
                        mod.i32.and(mod.local.get(L.e, i32), mod.local.get(L.f, i32)),
                        mod.i32.and(mod.i32.xor(mod.local.get(L.e, i32), mod.i32.const(-1)), mod.local.get(L.g, i32)),
                    ),
                ),
                mod.local.set(
                    L.temp1,
                    mod.i32.add(
                        mod.i32.add(
                            mod.i32.add(mod.local.get(L.h, i32), mod.local.get(L.s1, i32)),
                            mod.local.get(L.x, i32),
                        ),
                        mod.i32.add(
                            mod.i32.load(0, 0, mod.local.get(L.wAddr, i32)),   // K[t]
                            mod.i32.load(256, 0, mod.local.get(L.wAddr, i32)), // W[t]
                        ),
                    ),
                ),
                mod.local.set(L.s0, mod.i32.xor(mod.i32.xor(rotr(L.a, 2), rotr(L.a, 13)), rotr(L.a, 22))),
                mod.local.set(
                    L.y, // maj = (a & b) ^ (a & c) ^ (b & c)
                    mod.i32.xor(
                        mod.i32.xor(
                            mod.i32.and(mod.local.get(L.a, i32), mod.local.get(L.b, i32)),
                            mod.i32.and(mod.local.get(L.a, i32), mod.local.get(L.c, i32)),
                        ),
                        mod.i32.and(mod.local.get(L.b, i32), mod.local.get(L.c, i32)),
                    ),
                ),
                mod.local.set(L.temp2, mod.i32.add(mod.local.get(L.s0, i32), mod.local.get(L.y, i32))),
                mod.local.set(L.h, mod.local.get(L.g, i32)),
                mod.local.set(L.g, mod.local.get(L.f, i32)),
                mod.local.set(L.f, mod.local.get(L.e, i32)),
                mod.local.set(L.e, mod.i32.add(mod.local.get(L.d, i32), mod.local.get(L.temp1, i32))),
                mod.local.set(L.d, mod.local.get(L.c, i32)),
                mod.local.set(L.c, mod.local.get(L.b, i32)),
                mod.local.set(L.b, mod.local.get(L.a, i32)),
                mod.local.set(L.a, mod.i32.add(mod.local.get(L.temp1, i32), mod.local.get(L.temp2, i32))),
                mod.local.set(L.t, mod.i32.add(mod.local.get(L.t, i32), mod.i32.const(1))),
                mod.br(`${prefix}_rnd`, mod.i32.lt_s(mod.local.get(L.t, i32), mod.i32.const(64))),
            ], binaryen.none)),

            mod.local.set(L.h0, mod.i32.add(mod.local.get(L.h0, i32), mod.local.get(L.a, i32))),
            mod.local.set(L.h1, mod.i32.add(mod.local.get(L.h1, i32), mod.local.get(L.b, i32))),
            mod.local.set(L.h2, mod.i32.add(mod.local.get(L.h2, i32), mod.local.get(L.c, i32))),
            mod.local.set(L.h3, mod.i32.add(mod.local.get(L.h3, i32), mod.local.get(L.d, i32))),
            mod.local.set(L.h4, mod.i32.add(mod.local.get(L.h4, i32), mod.local.get(L.e, i32))),
            mod.local.set(L.h5, mod.i32.add(mod.local.get(L.h5, i32), mod.local.get(L.f, i32))),
            mod.local.set(L.h6, mod.i32.add(mod.local.get(L.h6, i32), mod.local.get(L.g, i32))),
            mod.local.set(L.h7, mod.i32.add(mod.local.get(L.h7, i32), mod.local.get(L.h, i32))),

            mod.local.set(L.blkOff, mod.i32.add(mod.local.get(L.blkOff, i32), mod.i32.const(64))),
            mod.br(`${prefix}_blk`, mod.i32.lt_s(mod.local.get(L.blkOff, i32), mod.local.get(L.paddedLen, i32))),
        ], binaryen.none)),

        // Write 32 raw digest bytes in big-endian order
        storeBe32(mod.local.get(L.outPtr, i32), 0, L.h0),
        storeBe32(mod.local.get(L.outPtr, i32), 4, L.h1),
        storeBe32(mod.local.get(L.outPtr, i32), 8, L.h2),
        storeBe32(mod.local.get(L.outPtr, i32), 12, L.h3),
        storeBe32(mod.local.get(L.outPtr, i32), 16, L.h4),
        storeBe32(mod.local.get(L.outPtr, i32), 20, L.h5),
        storeBe32(mod.local.get(L.outPtr, i32), 24, L.h6),
        storeBe32(mod.local.get(L.outPtr, i32), 28, L.h7),
    ], binaryen.none);
}

interface Md5Locals {
    msgPtr: number;
    msgLen: number;
    outPtr: number;
    scratchPtr: number; // 320 bytes: T[0..63] at +0..255, S[0..63] at +256..319
    padBuf: number;
    paddedLen: number;
    blkOff: number;
    t: number;
    fVal: number;
    gIdx: number;
    shift: number;
    rot: number;
    a0: number;
    b0: number;
    c0: number;
    d0: number;
    a: number;
    b: number;
    c: number;
    d: number;
}

/**
 * Emit inline RFC 1321 MD5 over raw byte slice `(L.msgPtr, L.msgLen)`
 * writing 16 raw digest bytes to `L.outPtr`. Assumes `L.scratchPtr` already
 * holds `MD5_T[0..63]` at `+0..255` and `MD5_S[0..63]` at `+256..319`.
 */
function emitMd5Raw(mod: binaryen.Module, L: Md5Locals, prefix: string): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const storeLe32 = (baseExpr: binaryen.ExpressionRef, offset: number, valLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.i32.store8(offset, 0, baseExpr, mod.i32.and(mod.local.get(valLocal, i32), mod.i32.const(255))),
            mod.i32.store8(offset + 1, 0, baseExpr, mod.i32.and(mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(8)), mod.i32.const(255))),
            mod.i32.store8(offset + 2, 0, baseExpr, mod.i32.and(mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(16)), mod.i32.const(255))),
            mod.i32.store8(offset + 3, 0, baseExpr, mod.i32.and(mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(24)), mod.i32.const(255))),
        ], binaryen.none);

    return mod.block(null, [
        mod.local.set(L.paddedLen, mod.i32.and(mod.i32.add(mod.local.get(L.msgLen, i32), mod.i32.const(72)), mod.i32.const(-64))),
        mod.local.set(L.padBuf, mod.call("__alloc", [mod.local.get(L.paddedLen, i32)], i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(L.msgLen, i32), mod.i32.const(0)),
            mod.mem.copy(mod.local.get(L.padBuf, i32), mod.local.get(L.msgPtr, i32), mod.local.get(L.msgLen, i32)),
        ),
        mod.local.set(L.t, mod.local.get(L.msgLen, i32)),
        mod.loop(`${prefix}_zero`, mod.block(null, [
            mod.i32.store8(0, 0, mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.t, i32)), mod.i32.const(0)),
            mod.local.set(L.t, mod.i32.add(mod.local.get(L.t, i32), mod.i32.const(1))),
            mod.br(`${prefix}_zero`, mod.i32.lt_s(mod.local.get(L.t, i32), mod.local.get(L.paddedLen, i32))),
        ], binaryen.none)),
        mod.i32.store8(0, 0, mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.msgLen, i32)), mod.i32.const(0x80)),
        // 64-bit little-endian bit length at paddedLen - 8
        mod.local.set(L.fVal, mod.i32.shl(mod.local.get(L.msgLen, i32), mod.i32.const(3))),
        mod.local.set(L.gIdx, mod.i32.shr_u(mod.local.get(L.msgLen, i32), mod.i32.const(29))),
        mod.i32.store(0, 0, mod.i32.sub(mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.paddedLen, i32)), mod.i32.const(8)), mod.local.get(L.fVal, i32)),
        mod.i32.store(4, 0, mod.i32.sub(mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.paddedLen, i32)), mod.i32.const(8)), mod.local.get(L.gIdx, i32)),

        // Initial MD5 state A, B, C, D
        mod.local.set(L.a0, mod.i32.const(0x67452301 | 0)),
        mod.local.set(L.b0, mod.i32.const(0xefcdab89 | 0)),
        mod.local.set(L.c0, mod.i32.const(0x98badcfe | 0)),
        mod.local.set(L.d0, mod.i32.const(0x10325476 | 0)),

        mod.local.set(L.blkOff, mod.i32.const(0)),
        mod.loop(`${prefix}_blk`, mod.block(null, [
            mod.local.set(L.a, mod.local.get(L.a0, i32)),
            mod.local.set(L.b, mod.local.get(L.b0, i32)),
            mod.local.set(L.c, mod.local.get(L.c0, i32)),
            mod.local.set(L.d, mod.local.get(L.d0, i32)),
            mod.local.set(L.t, mod.i32.const(0)),
            mod.loop(`${prefix}_rnd`, mod.block(null, [
                mod.if(
                    mod.i32.lt_s(mod.local.get(L.t, i32), mod.i32.const(16)),
                    mod.block(null, [
                        mod.local.set(
                            L.fVal,
                            mod.i32.or(
                                mod.i32.and(mod.local.get(L.b, i32), mod.local.get(L.c, i32)),
                                mod.i32.and(mod.i32.xor(mod.local.get(L.b, i32), mod.i32.const(-1)), mod.local.get(L.d, i32)),
                            ),
                        ),
                        mod.local.set(L.gIdx, mod.local.get(L.t, i32)),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.lt_s(mod.local.get(L.t, i32), mod.i32.const(32)),
                        mod.block(null, [
                            mod.local.set(
                                L.fVal,
                                mod.i32.or(
                                    mod.i32.and(mod.local.get(L.d, i32), mod.local.get(L.b, i32)),
                                    mod.i32.and(mod.i32.xor(mod.local.get(L.d, i32), mod.i32.const(-1)), mod.local.get(L.c, i32)),
                                ),
                            ),
                            mod.local.set(
                                L.gIdx,
                                mod.i32.and(
                                    mod.i32.add(mod.i32.mul(mod.local.get(L.t, i32), mod.i32.const(5)), mod.i32.const(1)),
                                    mod.i32.const(15),
                                ),
                            ),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(L.t, i32), mod.i32.const(48)),
                            mod.block(null, [
                                mod.local.set(
                                    L.fVal,
                                    mod.i32.xor(mod.i32.xor(mod.local.get(L.b, i32), mod.local.get(L.c, i32)), mod.local.get(L.d, i32)),
                                ),
                                mod.local.set(
                                    L.gIdx,
                                    mod.i32.and(
                                        mod.i32.add(mod.i32.mul(mod.local.get(L.t, i32), mod.i32.const(3)), mod.i32.const(5)),
                                        mod.i32.const(15),
                                    ),
                                ),
                            ], binaryen.none),
                            mod.block(null, [
                                mod.local.set(
                                    L.fVal,
                                    mod.i32.xor(
                                        mod.local.get(L.c, i32),
                                        mod.i32.or(mod.local.get(L.b, i32), mod.i32.xor(mod.local.get(L.d, i32), mod.i32.const(-1))),
                                    ),
                                ),
                                mod.local.set(L.gIdx, mod.i32.and(mod.i32.mul(mod.local.get(L.t, i32), mod.i32.const(7)), mod.i32.const(15))),
                            ], binaryen.none),
                        ),
                    ),
                ),
                mod.local.set(
                    L.fVal,
                    mod.i32.add(
                        mod.i32.add(mod.local.get(L.fVal, i32), mod.local.get(L.a, i32)),
                        mod.i32.add(
                            mod.i32.load(0, 0, mod.i32.add(mod.local.get(L.scratchPtr, i32), mod.i32.shl(mod.local.get(L.t, i32), mod.i32.const(2)))),
                            mod.i32.load(
                                0, 0,
                                mod.i32.add(
                                    mod.i32.add(mod.local.get(L.padBuf, i32), mod.local.get(L.blkOff, i32)),
                                    mod.i32.shl(mod.local.get(L.gIdx, i32), mod.i32.const(2)),
                                ),
                            ),
                        ),
                    ),
                ),
                mod.local.set(L.shift, mod.i32.load8_u(256, 0, mod.i32.add(mod.local.get(L.scratchPtr, i32), mod.local.get(L.t, i32)))),
                mod.local.set(
                    L.rot,
                    mod.i32.or(
                        mod.i32.shl(mod.local.get(L.fVal, i32), mod.local.get(L.shift, i32)),
                        mod.i32.shr_u(mod.local.get(L.fVal, i32), mod.i32.sub(mod.i32.const(32), mod.local.get(L.shift, i32))),
                    ),
                ),
                mod.local.set(L.a, mod.local.get(L.d, i32)),
                mod.local.set(L.d, mod.local.get(L.c, i32)),
                mod.local.set(L.c, mod.local.get(L.b, i32)),
                mod.local.set(L.b, mod.i32.add(mod.local.get(L.b, i32), mod.local.get(L.rot, i32))),
                mod.local.set(L.t, mod.i32.add(mod.local.get(L.t, i32), mod.i32.const(1))),
                mod.br(`${prefix}_rnd`, mod.i32.lt_s(mod.local.get(L.t, i32), mod.i32.const(64))),
            ], binaryen.none)),

            mod.local.set(L.a0, mod.i32.add(mod.local.get(L.a0, i32), mod.local.get(L.a, i32))),
            mod.local.set(L.b0, mod.i32.add(mod.local.get(L.b0, i32), mod.local.get(L.b, i32))),
            mod.local.set(L.c0, mod.i32.add(mod.local.get(L.c0, i32), mod.local.get(L.c, i32))),
            mod.local.set(L.d0, mod.i32.add(mod.local.get(L.d0, i32), mod.local.get(L.d, i32))),

            mod.local.set(L.blkOff, mod.i32.add(mod.local.get(L.blkOff, i32), mod.i32.const(64))),
            mod.br(`${prefix}_blk`, mod.i32.lt_s(mod.local.get(L.blkOff, i32), mod.local.get(L.paddedLen, i32))),
        ], binaryen.none)),

        // Write 16 raw digest bytes in little-endian order
        storeLe32(mod.local.get(L.outPtr, i32), 0, L.a0),
        storeLe32(mod.local.get(L.outPtr, i32), 4, L.b0),
        storeLe32(mod.local.get(L.outPtr, i32), 8, L.c0),
        storeLe32(mod.local.get(L.outPtr, i32), 12, L.d0),
    ], binaryen.none);
}

const emittedSha256Raw = new WeakSet<binaryen.Module>();
const emittedSha256Compress = new WeakSet<binaryen.Module>();
const emittedMd5Raw = new WeakSet<binaryen.Module>();
const emittedHmacCore = new WeakSet<binaryen.Module>();

/**
 * Check whether a helper function is already defined or imported on `mod`.
 * Allows Stage 2 sentinel extraction to import helpers and extract thin
 * wrappers independently without re-emitting helper bodies.
 */
function hasModuleFunctionOrImport(mod: binaryen.Module, name: string): boolean {
    const internal = mod as unknown as {
        functions?: ReadonlyArray<{ name: string }>;
        imports?: ReadonlyArray<{ name: string }>;
    };
    return (
        Boolean(internal.imports?.some(imp => imp.name === name)) ||
        Boolean(internal.functions?.some(fn => fn.name === name))
    );
}

/**
 * Internal helper: `__sha256_raw(dataPtr: i32, dataLen: i32, outPtr: i32) -> i32`
 * Self-contained (`__alloc`-only) FIPS 180-4 SHA-256 over `memory[dataPtr..dataPtr+dataLen]`.
 * Writes the 32 raw digest bytes to `outPtr` and returns `outPtr`. Idempotent per module.
 */
export function generateSha256Raw(mod: binaryen.Module): void {
    if (emittedSha256Raw.has(mod) || hasModuleFunctionOrImport(mod, "__sha256_raw")) return;
    emittedSha256Raw.add(mod);

    const i32 = binaryen.i32;
    const dataPtr = 0, dataLen = 1, outPtr = 2;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 3 + (locals.push(t) - 1);

    const L: Sha256Locals = {
        msgPtr: dataPtr,
        msgLen: dataLen,
        outPtr,
        scratchPtr: alloc(i32),
        padBuf: alloc(i32),
        paddedLen: alloc(i32),
        blkOff: alloc(i32),
        t: alloc(i32),
        wAddr: alloc(i32),
        x: alloc(i32),
        y: alloc(i32),
        s0: alloc(i32),
        s1: alloc(i32),
        temp1: alloc(i32),
        temp2: alloc(i32),
        h0: alloc(i32),
        h1: alloc(i32),
        h2: alloc(i32),
        h3: alloc(i32),
        h4: alloc(i32),
        h5: alloc(i32),
        h6: alloc(i32),
        h7: alloc(i32),
        a: alloc(i32),
        b: alloc(i32),
        c: alloc(i32),
        d: alloc(i32),
        e: alloc(i32),
        f: alloc(i32),
        g: alloc(i32),
        h: alloc(i32),
    };

    const body = mod.block(null, [
        mod.local.set(L.scratchPtr, mod.call("__alloc", [mod.i32.const(512)], i32)),
        emitInitSha256Table(mod, L.scratchPtr),
        emitSha256Raw(mod, L, "__sha256_raw"),
        mod.local.get(outPtr, i32),
    ], i32);

    mod.addFunction(
        "__sha256_raw",
        binaryen.createType([i32, i32, i32]),
        i32,
        locals,
        body,
    );
}

/**
 * Internal helper: `__md5_raw(dataPtr: i32, dataLen: i32, outPtr: i32) -> i32`
 * Self-contained (`__alloc`-only) RFC 1321 MD5 over `memory[dataPtr..dataPtr+dataLen]`.
 * Writes the 16 raw digest bytes to `outPtr` and returns `outPtr`. Idempotent per module.
 */
export function generateMd5Raw(mod: binaryen.Module): void {
    if (emittedMd5Raw.has(mod) || hasModuleFunctionOrImport(mod, "__md5_raw")) return;
    emittedMd5Raw.add(mod);

    const i32 = binaryen.i32;
    const dataPtr = 0, dataLen = 1, outPtr = 2;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 3 + (locals.push(t) - 1);

    const L: Md5Locals = {
        msgPtr: dataPtr,
        msgLen: dataLen,
        outPtr,
        scratchPtr: alloc(i32),
        padBuf: alloc(i32),
        paddedLen: alloc(i32),
        blkOff: alloc(i32),
        t: alloc(i32),
        fVal: alloc(i32),
        gIdx: alloc(i32),
        shift: alloc(i32),
        rot: alloc(i32),
        a0: alloc(i32),
        b0: alloc(i32),
        c0: alloc(i32),
        d0: alloc(i32),
        a: alloc(i32),
        b: alloc(i32),
        c: alloc(i32),
        d: alloc(i32),
    };

    const body = mod.block(null, [
        mod.local.set(L.scratchPtr, mod.call("__alloc", [mod.i32.const(320)], i32)),
        emitInitMd5Table(mod, L.scratchPtr),
        emitMd5Raw(mod, L, "__md5_raw"),
        mod.local.get(outPtr, i32),
    ], i32);

    mod.addFunction(
        "__md5_raw",
        binaryen.createType([i32, i32, i32]),
        i32,
        locals,
        body,
    );
}

/**
 * Emit inline ASCII hex nibble decoding (`'0'-'9'`, `'a'-'f'`, `'A'-'F'`).
 * Stores decoded value `0..15` into `dstLocal`, or sets `validLocal = 0` and
 * branches to `failLabel` on any non-hex byte.
 */
function emitDecodeHexNibble(
    mod: binaryen.Module,
    byteExpr: binaryen.ExpressionRef,
    dstLocal: number,
    tmpLocal: number,
    validLocal: number,
    failLabel: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(dstLocal, byteExpr),
        mod.local.set(tmpLocal, mod.i32.sub(mod.local.get(dstLocal, i32), mod.i32.const(48))),
        mod.if(
            mod.i32.le_u(mod.local.get(tmpLocal, i32), mod.i32.const(9)),
            mod.local.set(dstLocal, mod.local.get(tmpLocal, i32)),
            mod.block(null, [
                mod.local.set(
                    tmpLocal,
                    mod.i32.sub(mod.i32.or(mod.local.get(dstLocal, i32), mod.i32.const(0x20)), mod.i32.const(97)),
                ),
                mod.if(
                    mod.i32.le_u(mod.local.get(tmpLocal, i32), mod.i32.const(5)),
                    mod.local.set(dstLocal, mod.i32.add(mod.local.get(tmpLocal, i32), mod.i32.const(10))),
                    mod.block(null, [
                        mod.local.set(validLocal, mod.i32.const(0)),
                        mod.br(failLabel),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
    ], binaryen.none);
}

/**
 * Build the shared RFC 2104 HMAC body computing SHA-256 or MD5 MAC over raw key
 * `(keyBytesPtrExpr, keyLenExpr)` and `[len][bytes...]` `dataPtrLocal`.
 * When `rawBytesOutput` is `false`, returns a lowercase hex Edict String (or `""`).
 * When `rawBytesOutput` is `true`, returns raw digest `Bytes` (32B SHA-256, 16B MD5, or empty `[0]`).
 */
function emitHmacBody(
    mod: binaryen.Module,
    algoPtrLocal: number,
    keyBytesPtrExpr: binaryen.ExpressionRef,
    keyLenLocal: number,
    dataPtrLocal: number,
    allocLocal: (t: binaryen.Type) => number,
    rawBytesOutput: boolean,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const algoLen = allocLocal(i32);
    const algoId = allocLocal(i32); // 0 = invalid, 1 = sha256, 2 = md5
    const digestLen = allocLocal(i32);
    const dataLen = allocLocal(i32);
    const hmacState = allocLocal(i32); // +0: kBlock(64), +64: innerDigest(32), +96: outerDigest(32), +128: outerMsg(96)
    const innerMsg = allocLocal(i32);
    const outPtr = allocLocal(i32);
    const t = allocLocal(i32);
    const x = allocLocal(i32);
    const y = allocLocal(i32);
    const resPtr = allocLocal(i32);

    const algoLowerByte = (idx: number): binaryen.ExpressionRef => {
        const raw = mod.i32.load8_u(4 + idx, 0, mod.local.get(algoPtrLocal, i32));
        return mod.i32.or(raw, mod.i32.const(0x20));
    };

    const eqAlgoAscii = (expectedLower: string): binaryen.ExpressionRef => {
        let cmpChain: binaryen.ExpressionRef = mod.i32.const(1);
        for (let k = 0; k < expectedLower.length; k++) {
            const code = expectedLower.charCodeAt(k);
            // Digits & '-' must match exact byte (no 0x20 OR); letters a-z match via (raw | 0x20)
            const cmp = (code >= 97 && code <= 122)
                ? mod.i32.eq(algoLowerByte(k), mod.i32.const(code))
                : mod.i32.eq(mod.i32.load8_u(4 + k, 0, mod.local.get(algoPtrLocal, i32)), mod.i32.const(code));
            cmpChain = k === 0 ? cmp : mod.i32.and(cmpChain, cmp);
        }
        return mod.if(
            mod.i32.eq(mod.local.get(algoLen, i32), mod.i32.const(expectedLower.length)),
            cmpChain,
            mod.i32.const(0),
        );
    };

    const callHash = (
        msgPtrExpr: binaryen.ExpressionRef,
        msgLenExpr: binaryen.ExpressionRef,
        dstPtrExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.drop(
            mod.if(
                mod.i32.eq(mod.local.get(algoId, i32), mod.i32.const(1)),
                mod.call("__sha256_raw", [msgPtrExpr, msgLenExpr, dstPtrExpr], i32),
                mod.call("__md5_raw", [msgPtrExpr, msgLenExpr, dstPtrExpr], i32),
            ),
        );

    const emitEmptyResult = (): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
        ], binaryen.none);

    const emitOuterOutput = rawBytesOutput
        ? [
            mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(digestLen, i32))], i32)),
            mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(digestLen, i32)),
            callHash(
                mod.i32.add(mod.local.get(hmacState, i32), mod.i32.const(128)),
                mod.i32.add(mod.i32.const(64), mod.local.get(digestLen, i32)),
                mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
            ),
        ]
        : [
            mod.local.set(outPtr, mod.i32.add(mod.local.get(hmacState, i32), mod.i32.const(96))),
            callHash(
                mod.i32.add(mod.local.get(hmacState, i32), mod.i32.const(128)),
                mod.i32.add(mod.i32.const(64), mod.local.get(digestLen, i32)),
                mod.local.get(outPtr, i32),
            ),
            // Hex-encode outerDigest into lowercase Edict String
            emitHexEncodeLower(mod, outPtr, mod.local.get(digestLen, i32), resPtr, t, x, y, prefix),
        ];

    return mod.block(null, [
        mod.local.set(algoLen, mod.i32.load(0, 0, mod.local.get(algoPtrLocal, i32))),
        mod.local.set(algoId, mod.i32.const(0)),
        mod.if(
            mod.i32.or(eqAlgoAscii("sha256"), eqAlgoAscii("sha-256")),
            mod.block(null, [
                mod.local.set(algoId, mod.i32.const(1)),
                mod.local.set(digestLen, mod.i32.const(32)),
            ], binaryen.none),
            mod.if(
                eqAlgoAscii("md5"),
                mod.block(null, [
                    mod.local.set(algoId, mod.i32.const(2)),
                    mod.local.set(digestLen, mod.i32.const(16)),
                ], binaryen.none),
            ),
        ),
        mod.if(
            mod.i32.eqz(mod.local.get(algoId, i32)),
            emitEmptyResult(),
            mod.block(null, [
                mod.local.set(dataLen, mod.i32.load(0, 0, mod.local.get(dataPtrLocal, i32))),
                mod.local.set(hmacState, mod.call("__alloc", [mod.i32.const(224)], i32)),
                mod.local.set(innerMsg, mod.call("__alloc", [mod.i32.add(mod.i32.const(64), mod.local.get(dataLen, i32))], i32)),

                // Zero kBlock[0..63]
                mod.local.set(t, mod.i32.const(0)),
                mod.loop(`${prefix}_zk`, mod.block(null, [
                    mod.i32.store(0, 0, mod.i32.add(mod.local.get(hmacState, i32), mod.local.get(t, i32)), mod.i32.const(0)),
                    mod.local.set(t, mod.i32.add(mod.local.get(t, i32), mod.i32.const(4))),
                    mod.br(`${prefix}_zk`, mod.i32.lt_s(mod.local.get(t, i32), mod.i32.const(64))),
                ], binaryen.none)),

                // Prepare 64-byte key block: pre-hash if keyLen > 64, else copy raw bytes
                mod.if(
                    mod.i32.gt_s(mod.local.get(keyLenLocal, i32), mod.i32.const(64)),
                    callHash(
                        keyBytesPtrExpr,
                        mod.local.get(keyLenLocal, i32),
                        mod.local.get(hmacState, i32),
                    ),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(keyLenLocal, i32), mod.i32.const(0)),
                        mod.mem.copy(
                            mod.local.get(hmacState, i32),
                            keyBytesPtrExpr,
                            mod.local.get(keyLenLocal, i32),
                        ),
                    ),
                ),

                // Fill innerMsg[0..63] = kBlock ^ 0x36 and outerMsg[0..63] (hmacState+128) = kBlock ^ 0x5C
                mod.local.set(t, mod.i32.const(0)),
                mod.loop(`${prefix}_pad`, mod.block(null, [
                    mod.local.set(x, mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(hmacState, i32), mod.local.get(t, i32)))),
                    mod.i32.store8(
                        0, 0,
                        mod.i32.add(mod.local.get(innerMsg, i32), mod.local.get(t, i32)),
                        mod.i32.xor(mod.local.get(x, i32), mod.i32.const(0x36)),
                    ),
                    mod.i32.store8(
                        128, 0,
                        mod.i32.add(mod.local.get(hmacState, i32), mod.local.get(t, i32)),
                        mod.i32.xor(mod.local.get(x, i32), mod.i32.const(0x5C)),
                    ),
                    mod.local.set(t, mod.i32.add(mod.local.get(t, i32), mod.i32.const(1))),
                    mod.br(`${prefix}_pad`, mod.i32.lt_s(mod.local.get(t, i32), mod.i32.const(64))),
                ], binaryen.none)),

                // Copy message data after ipad and compute innerDigest at hmacState + 64
                mod.if(
                    mod.i32.gt_s(mod.local.get(dataLen, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(innerMsg, i32), mod.i32.const(64)),
                        mod.i32.add(mod.local.get(dataPtrLocal, i32), mod.i32.const(4)),
                        mod.local.get(dataLen, i32),
                    ),
                ),
                callHash(
                    mod.local.get(innerMsg, i32),
                    mod.i32.add(mod.i32.const(64), mod.local.get(dataLen, i32)),
                    mod.i32.add(mod.local.get(hmacState, i32), mod.i32.const(64)),
                ),

                // Copy innerDigest after opad (hmacState + 192) and compute outer digest
                mod.mem.copy(
                    mod.i32.add(mod.local.get(hmacState, i32), mod.i32.const(192)),
                    mod.i32.add(mod.local.get(hmacState, i32), mod.i32.const(64)),
                    mod.local.get(digestLen, i32),
                ),
                ...emitOuterOutput,
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);
}

/**
 * Internal helper: `__hmac_core(algoPtr: i32, keyBytesPtr: i32, keyLen: i32, dataPtr: i32) -> i32`
 * Shared pure-WASM RFC 2104 HMAC over raw key bytes `memory[keyBytesPtr..keyBytesPtr+keyLen]`.
 * Calls only `__alloc`, `__sha256_raw`, and `__md5_raw`. Returns a lowercase hex Edict String
 * or `""` for unknown algorithms. Handles empty, `<= 64`-byte, and `> 64`-byte keys.
 */
export function generateHmacCore(mod: binaryen.Module, skipHelpers = false): void {
    if (emittedHmacCore.has(mod) || hasModuleFunctionOrImport(mod, "__hmac_core")) return;
    if (!skipHelpers) {
        generateSha256Raw(mod);
        generateMd5Raw(mod);
    }
    emittedHmacCore.add(mod);

    const i32 = binaryen.i32;
    const algoPtr = 0, keyBytesPtr = 1, keyLen = 2, dataPtr = 3;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 4 + (locals.push(t) - 1);

    const body = emitHmacBody(
        mod,
        algoPtr,
        mod.local.get(keyBytesPtr, i32),
        keyLen,
        dataPtr,
        alloc,
        false,
        "__hmac",
    );

    mod.addFunction(
        "__hmac_core",
        binaryen.createType([i32, i32, i32, i32]),
        i32,
        locals,
        body,
    );
}

/** Shared thin wrapper generator for `sha256` (String) and `sha256_bytes` (Bytes). */
function generateSha256Wrapper(mod: binaryen.Module, fnName: string, prefix: string, skipHelpers = false): void {
    if (!skipHelpers) {
        generateSha256Raw(mod);
    }
    const i32 = binaryen.i32;
    const sPtr = 0, digestBuf = 1, resPtr = 2, i = 3, b = 4, nib = 5;

    const body = mod.block(null, [
        mod.local.set(digestBuf, mod.call("__alloc", [mod.i32.const(32)], i32)),
        mod.drop(
            mod.call(
                "__sha256_raw",
                [
                    mod.i32.add(mod.local.get(sPtr, i32), mod.i32.const(4)),
                    mod.i32.load(0, 0, mod.local.get(sPtr, i32)),
                    mod.local.get(digestBuf, i32),
                ],
                i32,
            ),
        ),
        emitHexEncodeLower(mod, digestBuf, mod.i32.const(32), resPtr, i, b, nib, prefix),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        fnName,
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * sha256(s: i32) -> i32 (String)
 * Pure-WASM FIPS 180-4 SHA-256 over the string's UTF-8 bytes, returning
 * a 64-character lowercase hex string with zero host imports.
 * Delegates core hashing to shared internal helper `__sha256_raw`.
 */
export function generateSha256(mod: binaryen.Module, skipHelpers = false): void {
    generateSha256Wrapper(mod, "sha256", "__sha256", skipHelpers);
}

/**
 * sha256_bytes(data: i32) -> i32 (String)
 * Pure-WASM FIPS 180-4 SHA-256 over raw `Bytes`, returning a 64-character
 * lowercase hex string with zero host imports.
 * Delegates core hashing to shared internal helper `__sha256_raw`.
 */
export function generateSha256Bytes(mod: binaryen.Module, skipHelpers = false): void {
    generateSha256Wrapper(mod, "sha256_bytes", "__sha256b", skipHelpers);
}

/**
 * md5(s: i32) -> i32 (String)
 * Pure-WASM RFC 1321 MD5 over the string's UTF-8 bytes, returning
 * a 32-character lowercase hex string with zero host imports.
 * Delegates core hashing to shared internal helper `__md5_raw`.
 */
export function generateMd5(mod: binaryen.Module, skipHelpers = false): void {
    if (!skipHelpers) {
        generateMd5Raw(mod);
    }
    const i32 = binaryen.i32;
    const sPtr = 0, digestBuf = 1, resPtr = 2, i = 3, b = 4, nib = 5;

    const body = mod.block(null, [
        mod.local.set(digestBuf, mod.call("__alloc", [mod.i32.const(16)], i32)),
        mod.drop(
            mod.call(
                "__md5_raw",
                [
                    mod.i32.add(mod.local.get(sPtr, i32), mod.i32.const(4)),
                    mod.i32.load(0, 0, mod.local.get(sPtr, i32)),
                    mod.local.get(digestBuf, i32),
                ],
                i32,
            ),
        ),
        emitHexEncodeLower(mod, digestBuf, mod.i32.const(16), resPtr, i, b, nib, "__md5"),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "md5",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32],
        body,
    );
}

/** Shared thin wrapper generator for `hmac` (String) and `hmac_bytes` (Bytes). */
function generateHmacWrapper(mod: binaryen.Module, fnName: string, skipHelpers = false): void {
    if (!skipHelpers) {
        generateHmacCore(mod);
    }
    const i32 = binaryen.i32;
    const algoPtr = 0, keyPtr = 1, dataPtr = 2;

    const body = mod.call(
        "__hmac_core",
        [
            mod.local.get(algoPtr, i32),
            mod.i32.add(mod.local.get(keyPtr, i32), mod.i32.const(4)),
            mod.i32.load(0, 0, mod.local.get(keyPtr, i32)),
            mod.local.get(dataPtr, i32),
        ],
        i32,
    );

    mod.addFunction(
        fnName,
        binaryen.createType([i32, i32, i32]),
        i32,
        [],
        body,
    );
}

/**
 * hmac(algo: i32, key: i32, data: i32) -> i32 (String)
 * Pure-WASM RFC 2104 HMAC supporting SHA-256 ('sha256' / 'SHA256' / 'sha-256')
 * and MD5 ('md5' / 'MD5'), returning lowercase hex or '' for unsupported algorithms.
 * Thin wrapper delegating to shared internal helper `__hmac_core`.
 */
export function generateHmac(mod: binaryen.Module, skipHelpers = false): void {
    generateHmacWrapper(mod, "hmac", skipHelpers);
}

/**
 * hmac_bytes(algo: i32, key: i32, data: i32) -> i32 (String)
 * Pure-WASM RFC 2104 HMAC over binary `Bytes` key and data, supporting SHA-256
 * and MD5, returning lowercase hex or '' for unsupported algorithms.
 * Thin wrapper delegating to shared internal helper `__hmac_core`.
 */
export function generateHmacBytes(mod: binaryen.Module, skipHelpers = false): void {
    generateHmacWrapper(mod, "hmac_bytes", skipHelpers);
}

/**
 * hmac_bytes_raw(algo: i32, key: i32, data: i32) -> i32 (Bytes)
 * Pure-WASM RFC 2104 HMAC over binary `Bytes` key and data, returning raw digest
 * `Bytes` (32 bytes for SHA-256, 16 bytes for MD5, empty `Bytes` `[0]` for unknown algo).
 * Reuses shared internal helpers `__sha256_raw` and `__md5_raw` with zero host imports.
 */
export function generateHmacBytesRaw(mod: binaryen.Module, skipHelpers = false): void {
    if (!skipHelpers) {
        generateSha256Raw(mod);
        generateMd5Raw(mod);
    }
    const i32 = binaryen.i32;
    const algoPtr = 0, keyPtr = 1, dataPtr = 2;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 3 + (locals.push(t) - 1);
    const keyLen = alloc(i32);

    const hmacExpr = emitHmacBody(
        mod,
        algoPtr,
        mod.i32.add(mod.local.get(keyPtr, i32), mod.i32.const(4)),
        keyLen,
        dataPtr,
        alloc,
        true,
        "__hbr",
    );

    const body = mod.block(null, [
        mod.local.set(keyLen, mod.i32.load(0, 0, mod.local.get(keyPtr, i32))),
        hmacExpr,
    ], i32);

    mod.addFunction(
        "hmac_bytes_raw",
        binaryen.createType([i32, i32, i32]),
        i32,
        locals,
        body,
    );
}

/**
 * hmac_hex_key(algo: i32, keyHex: i32, data: i32) -> i32 (String)
 * Pure-WASM RFC 2104 HMAC with a hex-encoded binary key (for chained key
 * derivations such as HKDF or AWS Signature V4), supporting SHA-256 and MD5.
 * Returns lowercase hex, or '' on invalid hex (odd length or non-hex byte)
 * or unsupported algorithm, with zero host imports.
 * Thin wrapper decoding hex bytes and delegating to shared internal helper `__hmac_core`.
 */
export function generateHmacHexKey(mod: binaryen.Module, skipHelpers = false): void {
    if (!skipHelpers) {
        generateHmacCore(mod);
    }
    const i32 = binaryen.i32;
    const algoPtr = 0, keyHexPtr = 1, dataPtr = 2;
    const hexLen = 3, rawLen = 4, rawBuf = 5, hexValid = 6, t = 7, hi = 8, lo = 9, tmp = 10, resPtr = 11;

    const body = mod.block(null, [
        mod.local.set(hexLen, mod.i32.load(0, 0, mod.local.get(keyHexPtr, i32))),
        mod.local.set(hexValid, mod.i32.const(1)),
        mod.local.set(rawBuf, mod.i32.const(0)),
        mod.local.set(rawLen, mod.i32.const(0)),
        mod.if(
            mod.i32.and(mod.local.get(hexLen, i32), mod.i32.const(1)),
            mod.local.set(hexValid, mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(rawLen, mod.i32.shr_u(mod.local.get(hexLen, i32), mod.i32.const(1))),
                mod.if(
                    mod.i32.gt_s(mod.local.get(rawLen, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(rawBuf, mod.call("__alloc", [mod.local.get(rawLen, i32)], i32)),
                        mod.local.set(t, mod.i32.const(0)),
                        mod.block("__hhk_hex_done", [
                            mod.loop("__hhk_hex_loop", mod.block(null, [
                                emitDecodeHexNibble(
                                    mod,
                                    mod.i32.load8_u(
                                        4, 0,
                                        mod.i32.add(mod.local.get(keyHexPtr, i32), mod.i32.shl(mod.local.get(t, i32), mod.i32.const(1))),
                                    ),
                                    hi,
                                    tmp,
                                    hexValid,
                                    "__hhk_hex_done",
                                ),
                                emitDecodeHexNibble(
                                    mod,
                                    mod.i32.load8_u(
                                        5, 0,
                                        mod.i32.add(mod.local.get(keyHexPtr, i32), mod.i32.shl(mod.local.get(t, i32), mod.i32.const(1))),
                                    ),
                                    lo,
                                    tmp,
                                    hexValid,
                                    "__hhk_hex_done",
                                ),
                                mod.i32.store8(
                                    0, 0,
                                    mod.i32.add(mod.local.get(rawBuf, i32), mod.local.get(t, i32)),
                                    mod.i32.or(mod.i32.shl(mod.local.get(hi, i32), mod.i32.const(4)), mod.local.get(lo, i32)),
                                ),
                                mod.local.set(t, mod.i32.add(mod.local.get(t, i32), mod.i32.const(1))),
                                mod.br("__hhk_hex_loop", mod.i32.lt_s(mod.local.get(t, i32), mod.local.get(rawLen, i32))),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        mod.if(
            mod.i32.eqz(mod.local.get(hexValid, i32)),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
            mod.local.set(
                resPtr,
                mod.call(
                    "__hmac_core",
                    [
                        mod.local.get(algoPtr, i32),
                        mod.local.get(rawBuf, i32),
                        mod.local.get(rawLen, i32),
                        mod.local.get(dataPtr, i32),
                    ],
                    i32,
                ),
            ),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "hmac_hex_key",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/** FIPS 180-4 SHA-256 initial hash values H0..H7. */
const SHA256_IV: readonly number[] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/** Emit an inline 32-bit byte-swap expression on `valLocal` (BE <-> LE). */
function emitBswap32Local(mod: binaryen.Module, valLocal: number): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.i32.or(
        mod.i32.or(
            mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(24)),
            mod.i32.and(mod.i32.shr_u(mod.local.get(valLocal, i32), mod.i32.const(8)), mod.i32.const(0xff00)),
        ),
        mod.i32.or(
            mod.i32.and(mod.i32.shl(mod.local.get(valLocal, i32), mod.i32.const(8)), mod.i32.const(0xff0000)),
            mod.i32.shl(mod.local.get(valLocal, i32), mod.i32.const(24)),
        ),
    );
}

/** Emit 8 `i32.store`s initializing SHA-256 IV (`H0..H7`) at `baseExpr + baseOffset`. */
function emitStoreSha256Iv(
    mod: binaryen.Module,
    baseLocal: number,
    baseOffset: number,
): binaryen.ExpressionRef[] {
    const i32 = binaryen.i32;
    const stmts: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 8; k++) {
        stmts.push(
            mod.i32.store(baseOffset + k * 4, 0, mod.local.get(baseLocal, i32), mod.i32.const(SHA256_IV[k]! | 0)),
        );
    }
    return stmts;
}

/** Emit 8 `i64.store(0)`s zeroing a 64-byte block at `baseLocal + baseOffset`. */
function emitZero64(
    mod: binaryen.Module,
    baseLocal: number,
    baseOffset: number,
): binaryen.ExpressionRef[] {
    const i32 = binaryen.i32;
    const stmts: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 8; k++) {
        stmts.push(
            mod.i64.store(baseOffset + k * 8, 0, mod.local.get(baseLocal, i32), mod.i64.const(0, 0)),
        );
    }
    return stmts;
}

/**
 * Internal helper: `__sha256_compress(statePtr: i32, blockPtr: i32) -> i32`
 * Zero-allocation, register-resident FIPS 180-4 single-block SHA-256 compression.
 * Reads 8 x u32 LE state from `statePtr[0..31]` and 64 raw bytes from `blockPtr[0..63]`,
 * executes all 64 rounds in WASM locals with compile-time register rotation and inline
 * `SHA256_K` constants (zero memory traffic during compression), adds back into
 * `statePtr[0..31]`, and returns `statePtr`. Pure leaf (0 calls, idempotent per module).
 */
export function generateSha256Compress(mod: binaryen.Module): void {
    if (emittedSha256Compress.has(mod) || hasModuleFunctionOrImport(mod, "__sha256_compress")) return;
    emittedSha256Compress.add(mod);

    const i32 = binaryen.i32;
    const statePtr = 0, blockPtr = 1;
    // Locals: 8 working state regs (2..9), 16 message schedule words w0..w15 (10..25), t1=26, tmp=27
    const locals: binaryen.Type[] = [];
    const alloc = (): number => 2 + (locals.push(i32) - 1);

    let regs: number[] = [alloc(), alloc(), alloc(), alloc(), alloc(), alloc(), alloc(), alloc()];
    const w: number[] = [];
    for (let i = 0; i < 16; i++) w.push(alloc());
    const t1 = alloc();
    const tmp = alloc();

    const rotr = (loc: number, n: number): binaryen.ExpressionRef =>
        mod.i32.or(
            mod.i32.shr_u(mod.local.get(loc, i32), mod.i32.const(n)),
            mod.i32.shl(mod.local.get(loc, i32), mod.i32.const(32 - n)),
        );

    const stmts: binaryen.ExpressionRef[] = [];

    // Load initial state h0..h7 into working locals a..h
    for (let k = 0; k < 8; k++) {
        stmts.push(mod.local.set(regs[k]!, mod.i32.load(k * 4, 0, mod.local.get(statePtr, i32))));
    }

    // Load 16 big-endian 32-bit message words from blockPtr[0..63]
    for (let k = 0; k < 16; k++) {
        stmts.push(mod.local.set(tmp, mod.i32.load(k * 4, 0, mod.local.get(blockPtr, i32))));
        stmts.push(mod.local.set(w[k]!, emitBswap32Local(mod, tmp)));
    }

    // 64 unrolled rounds with compile-time register rotation and 16-word circular schedule
    for (let t = 0; t < 64; t++) {
        const wi = w[t & 15]!;
        if (t >= 16) {
            const w15 = w[(t - 15) & 15]!;
            const w7 = w[(t - 7) & 15]!;
            const w2 = w[(t - 2) & 15]!;
            const s0 = mod.i32.xor(
                mod.i32.xor(rotr(w15, 7), rotr(w15, 18)),
                mod.i32.shr_u(mod.local.get(w15, i32), mod.i32.const(3)),
            );
            const s1 = mod.i32.xor(
                mod.i32.xor(rotr(w2, 17), rotr(w2, 19)),
                mod.i32.shr_u(mod.local.get(w2, i32), mod.i32.const(10)),
            );
            stmts.push(
                mod.local.set(
                    wi,
                    mod.i32.add(
                        mod.i32.add(mod.local.get(wi, i32), s0),
                        mod.i32.add(mod.local.get(w7, i32), s1),
                    ),
                ),
            );
        }

        const [ra, rb, rc, rd, re, rf, rg, rh] = regs as [
            number, number, number, number, number, number, number, number,
        ];
        const capS1 = mod.i32.xor(mod.i32.xor(rotr(re, 6), rotr(re, 11)), rotr(re, 25));
        // Ch(e, f, g) = g ^ (e & (f ^ g))
        const ch = mod.i32.xor(
            mod.local.get(rg, i32),
            mod.i32.and(
                mod.local.get(re, i32),
                mod.i32.xor(mod.local.get(rf, i32), mod.local.get(rg, i32)),
            ),
        );
        stmts.push(
            mod.local.set(
                t1,
                mod.i32.add(
                    mod.i32.add(
                        mod.i32.add(mod.local.get(rh, i32), capS1),
                        ch,
                    ),
                    mod.i32.add(mod.i32.const(SHA256_K[t]! | 0), mod.local.get(wi, i32)),
                ),
            ),
        );
        const capS0 = mod.i32.xor(mod.i32.xor(rotr(ra, 2), rotr(ra, 13)), rotr(ra, 22));
        // Maj(a, b, c) = (a & b) | (c & (a | b))
        const maj = mod.i32.or(
            mod.i32.and(mod.local.get(ra, i32), mod.local.get(rb, i32)),
            mod.i32.and(
                mod.local.get(rc, i32),
                mod.i32.or(mod.local.get(ra, i32), mod.local.get(rb, i32)),
            ),
        );
        stmts.push(mod.local.set(rd, mod.i32.add(mod.local.get(rd, i32), mod.local.get(t1, i32))));
        stmts.push(mod.local.set(rh, mod.i32.add(mod.local.get(t1, i32), mod.i32.add(capS0, maj))));
        regs = [rh, ra, rb, rc, rd, re, rf, rg];
    }

    // Add working variables back into statePtr[0..31]
    for (let k = 0; k < 8; k++) {
        stmts.push(
            mod.i32.store(
                k * 4,
                0,
                mod.local.get(statePtr, i32),
                mod.i32.add(
                    mod.i32.load(k * 4, 0, mod.local.get(statePtr, i32)),
                    mod.local.get(regs[k]!, i32),
                ),
            ),
        );
    }

    stmts.push(mod.local.get(statePtr, i32));

    mod.addFunction(
        "__sha256_compress",
        binaryen.createType([i32, i32]),
        i32,
        locals,
        mod.block(null, stmts, i32),
    );
}

/**
 * hmac_sha256_prepare(key: i32) -> i32 (Bytes)
 * Precomputes the SHA-256 compression midstates of the 64-byte `ipad` (`K' ^ 0x36`)
 * and 64-byte `opad` (`K' ^ 0x5C`) key blocks per RFC 2104 (`K' = sha256(key)` if
 * `key.length > 64`, else zero-padded to 64 bytes). Returns a 64-byte `Bytes` value
 * `[len=64][ipad_state: 8 x u32 LE][opad_state: 8 x u32 LE]`, zeroes all temporary
 * key/pad scratch memory, and rewinds `__heap_ptr` so raw key bytes never linger.
 */
export function generateHmacSha256Prepare(mod: binaryen.Module, skipHelpers = false): void {
    if (!skipHelpers) {
        generateSha256Compress(mod);
    }
    const i32 = binaryen.i32;
    const keyPtr = 0;
    const keyLen = 1, resPtr = 2, savedHeap = 3, scratch = 4, off = 5, rem = 6, tmp = 7;

    // scratch layout (160 bytes):
    //   +0..63   : kBlock (64B padded K')
    //   +64..127 : blkBuf (64B working block for ipad/opad or long-key tail)
    //   +128..159: tmpState (32B SHA-256 state for keyLen > 64)
    const storeTmpStateBeToKBlock: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 8; k++) {
        storeTmpStateBeToKBlock.push(
            mod.local.set(tmp, mod.i32.load(128 + k * 4, 0, mod.local.get(scratch, i32))),
            mod.i32.store(k * 4, 0, mod.local.get(scratch, i32), emitBswap32Local(mod, tmp)),
        );
    }

    const xorIpadToBlkBuf: binaryen.ExpressionRef[] = [];
    const xorOpadToBlkBuf: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 8; k++) {
        xorIpadToBlkBuf.push(
            mod.i64.store(
                64 + k * 8,
                0,
                mod.local.get(scratch, i32),
                mod.i64.xor(
                    mod.i64.load(k * 8, 0, mod.local.get(scratch, i32)),
                    mod.i64.const(0x36363636, 0x36363636),
                ),
            ),
        );
        xorOpadToBlkBuf.push(
            mod.i64.store(
                64 + k * 8,
                0,
                mod.local.get(scratch, i32),
                mod.i64.xor(
                    mod.i64.load(k * 8, 0, mod.local.get(scratch, i32)),
                    mod.i64.const(0x5c5c5c5c, 0x5c5c5c5c),
                ),
            ),
        );
    }

    const zeroAllScratch: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 20; k++) {
        zeroAllScratch.push(
            mod.i64.store(k * 8, 0, mod.local.get(scratch, i32), mod.i64.const(0, 0)),
        );
    }

    const body = mod.block(null, [
        mod.local.set(keyLen, mod.i32.load(0, 0, mod.local.get(keyPtr, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(68)], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(64)),

        mod.local.set(savedHeap, mod.global.get("__heap_ptr", i32)),
        mod.local.set(scratch, mod.call("__alloc", [mod.i32.const(160)], i32)),

        // Zero kBlock[0..63]
        ...emitZero64(mod, scratch, 0),

        // Prepare 64-byte K': hash key via __sha256_compress if keyLen > 64, else copy directly
        mod.if(
            mod.i32.gt_s(mod.local.get(keyLen, i32), mod.i32.const(64)),
            mod.block(null, [
                ...emitStoreSha256Iv(mod, scratch, 128),
                mod.local.set(off, mod.i32.const(0)),
                mod.loop("__hsp_kblk", mod.block(null, [
                    mod.drop(
                        mod.call(
                            "__sha256_compress",
                            [
                                mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(128)),
                                mod.i32.add(
                                    mod.i32.add(mod.local.get(keyPtr, i32), mod.i32.const(4)),
                                    mod.local.get(off, i32),
                                ),
                            ],
                            i32,
                        ),
                    ),
                    mod.local.set(off, mod.i32.add(mod.local.get(off, i32), mod.i32.const(64))),
                    mod.br(
                        "__hsp_kblk",
                        mod.i32.le_s(mod.i32.add(mod.local.get(off, i32), mod.i32.const(64)), mod.local.get(keyLen, i32)),
                    ),
                ], binaryen.none)),
                mod.local.set(rem, mod.i32.sub(mod.local.get(keyLen, i32), mod.local.get(off, i32))),
                ...emitZero64(mod, scratch, 64),
                mod.if(
                    mod.i32.gt_s(mod.local.get(rem, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(64)),
                        mod.i32.add(
                            mod.i32.add(mod.local.get(keyPtr, i32), mod.i32.const(4)),
                            mod.local.get(off, i32),
                        ),
                        mod.local.get(rem, i32),
                    ),
                ),
                mod.i32.store8(64, 0, mod.i32.add(mod.local.get(scratch, i32), mod.local.get(rem, i32)), mod.i32.const(0x80)),
                mod.if(
                    mod.i32.ge_s(mod.local.get(rem, i32), mod.i32.const(56)),
                    mod.block(null, [
                        mod.drop(
                            mod.call(
                                "__sha256_compress",
                                [
                                    mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(128)),
                                    mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(64)),
                                ],
                                i32,
                            ),
                        ),
                        ...emitZero64(mod, scratch, 64),
                    ], binaryen.none),
                ),
                // 64-bit big-endian bit length = keyLen * 8 at blkBuf + 56..63
                mod.local.set(tmp, mod.i32.shr_u(mod.local.get(keyLen, i32), mod.i32.const(29))),
                mod.i32.store(64 + 56, 0, mod.local.get(scratch, i32), emitBswap32Local(mod, tmp)),
                mod.local.set(tmp, mod.i32.shl(mod.local.get(keyLen, i32), mod.i32.const(3))),
                mod.i32.store(64 + 60, 0, mod.local.get(scratch, i32), emitBswap32Local(mod, tmp)),
                mod.drop(
                    mod.call(
                        "__sha256_compress",
                        [
                            mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(128)),
                            mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(64)),
                        ],
                        i32,
                    ),
                ),
                ...storeTmpStateBeToKBlock,
            ], binaryen.none),
            mod.if(
                mod.i32.gt_s(mod.local.get(keyLen, i32), mod.i32.const(0)),
                mod.mem.copy(
                    mod.local.get(scratch, i32),
                    mod.i32.add(mod.local.get(keyPtr, i32), mod.i32.const(4)),
                    mod.local.get(keyLen, i32),
                ),
            ),
        ),

        // Compute ipad_state directly into resPtr + 4..35
        ...emitStoreSha256Iv(mod, resPtr, 4),
        ...xorIpadToBlkBuf,
        mod.drop(
            mod.call(
                "__sha256_compress",
                [
                    mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
                    mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(64)),
                ],
                i32,
            ),
        ),

        // Compute opad_state directly into resPtr + 36..67
        ...emitStoreSha256Iv(mod, resPtr, 36),
        ...xorOpadToBlkBuf,
        mod.drop(
            mod.call(
                "__sha256_compress",
                [
                    mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(36)),
                    mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(64)),
                ],
                i32,
            ),
        ),

        // Wipe temporary key/pad scratch and rewind heap pointer
        ...zeroAllScratch,
        mod.global.set("__heap_ptr", mod.local.get(savedHeap, i32)),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "hmac_sha256_prepare",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * Shared generator for `hmac_sha256_sign` (`Bytes`) and `hmac_sha256_sign_str` (`String`).
 * Both `Bytes` and `String` share the identical `[len: i32 (LE)][utf8/raw bytes...]`
 * linear-memory layout, so UTF-8 string signing runs with zero copy and calls only
 * `__alloc` and `__sha256_compress`.
 */
function generateHmacSha256SignImpl(
    mod: binaryen.Module,
    fnName: string,
    skipHelpers = false,
): void {
    if (!skipHelpers) {
        generateSha256Compress(mod);
    }
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const prepPtr = 0, msgPtr = 1;
    const resPtr = 2, savedHeap = 3, scratch = 4, msgLen = 5, msgData = 6, off = 7, rem = 8, tmp = 9, bits64 = 10;

    // scratch layout (96 bytes):
    //   +0..31 : working SHA-256 state (8 x u32 LE)
    //   +32..95: 64-byte tail/outer block buffer
    const copyIpadState: binaryen.ExpressionRef[] = [];
    const copyOpadState: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 4; k++) {
        copyIpadState.push(
            mod.i64.store(
                k * 8,
                0,
                mod.local.get(scratch, i32),
                mod.i64.load(4 + k * 8, 0, mod.local.get(prepPtr, i32)),
            ),
        );
        copyOpadState.push(
            mod.i64.store(
                k * 8,
                0,
                mod.local.get(scratch, i32),
                mod.i64.load(36 + k * 8, 0, mod.local.get(prepPtr, i32)),
            ),
        );
    }

    const storeInnerHashToBlkBuf: binaryen.ExpressionRef[] = [];
    const storeFinalDigestToRes: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 8; k++) {
        storeInnerHashToBlkBuf.push(
            mod.local.set(tmp, mod.i32.load(k * 4, 0, mod.local.get(scratch, i32))),
            mod.i32.store(32 + k * 4, 0, mod.local.get(scratch, i32), emitBswap32Local(mod, tmp)),
        );
        storeFinalDigestToRes.push(
            mod.local.set(tmp, mod.i32.load(k * 4, 0, mod.local.get(scratch, i32))),
            mod.i32.store(4 + k * 4, 0, mod.local.get(resPtr, i32), emitBswap32Local(mod, tmp)),
        );
    }

    const zeroScratch96: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 12; k++) {
        zeroScratch96.push(
            mod.i64.store(k * 8, 0, mod.local.get(scratch, i32), mod.i64.const(0, 0)),
        );
    }

    const body = mod.block(null, [
        mod.if(
            mod.i32.ne(mod.i32.load(0, 0, mod.local.get(prepPtr, i32)), mod.i32.const(64)),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(36)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(32)),

                mod.local.set(savedHeap, mod.global.get("__heap_ptr", i32)),
                mod.local.set(scratch, mod.call("__alloc", [mod.i32.const(96)], i32)),

                // Inner pass: resume from ipad_state (initialTotalBytes = 64)
                ...copyIpadState,
                mod.local.set(msgLen, mod.i32.load(0, 0, mod.local.get(msgPtr, i32))),
                mod.local.set(msgData, mod.i32.add(mod.local.get(msgPtr, i32), mod.i32.const(4))),
                mod.local.set(off, mod.i32.const(0)),
                mod.if(
                    mod.i32.ge_s(mod.local.get(msgLen, i32), mod.i32.const(64)),
                    mod.loop("__hss_blk", mod.block(null, [
                        mod.drop(
                            mod.call(
                                "__sha256_compress",
                                [
                                    mod.local.get(scratch, i32),
                                    mod.i32.add(mod.local.get(msgData, i32), mod.local.get(off, i32)),
                                ],
                                i32,
                            ),
                        ),
                        mod.local.set(off, mod.i32.add(mod.local.get(off, i32), mod.i32.const(64))),
                        mod.br(
                            "__hss_blk",
                            mod.i32.le_s(mod.i32.add(mod.local.get(off, i32), mod.i32.const(64)), mod.local.get(msgLen, i32)),
                        ),
                    ], binaryen.none)),
                ),
                mod.local.set(rem, mod.i32.sub(mod.local.get(msgLen, i32), mod.local.get(off, i32))),
                ...emitZero64(mod, scratch, 32),
                mod.if(
                    mod.i32.gt_s(mod.local.get(rem, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(32)),
                        mod.i32.add(mod.local.get(msgData, i32), mod.local.get(off, i32)),
                        mod.local.get(rem, i32),
                    ),
                ),
                mod.i32.store8(32, 0, mod.i32.add(mod.local.get(scratch, i32), mod.local.get(rem, i32)), mod.i32.const(0x80)),
                mod.if(
                    mod.i32.ge_s(mod.local.get(rem, i32), mod.i32.const(56)),
                    mod.block(null, [
                        mod.drop(
                            mod.call(
                                "__sha256_compress",
                                [
                                    mod.local.get(scratch, i32),
                                    mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(32)),
                                ],
                                i32,
                            ),
                        ),
                        ...emitZero64(mod, scratch, 32),
                    ], binaryen.none),
                ),
                // 64-bit big-endian bit length = (64 + msgLen) * 8 at blkBuf + 56..63
                mod.local.set(
                    bits64,
                    mod.i64.shl(
                        mod.i64.add(
                            mod.i64.extend_u.i32(mod.local.get(msgLen, i32)),
                            mod.i64.const(64, 0),
                        ),
                        mod.i64.const(3, 0),
                    ),
                ),
                mod.local.set(
                    tmp,
                    mod.i32.wrap.i64(mod.i64.shr_u(mod.local.get(bits64, i64), mod.i64.const(32, 0))),
                ),
                mod.i32.store(32 + 56, 0, mod.local.get(scratch, i32), emitBswap32Local(mod, tmp)),
                mod.local.set(tmp, mod.i32.wrap.i64(mod.local.get(bits64, i64))),
                mod.i32.store(32 + 60, 0, mod.local.get(scratch, i32), emitBswap32Local(mod, tmp)),
                mod.drop(
                    mod.call(
                        "__sha256_compress",
                        [
                            mod.local.get(scratch, i32),
                            mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(32)),
                        ],
                        i32,
                    ),
                ),

                // Outer pass: single 64-byte block = innerHash(32B) || 0x80 || 0x00*23 || BE64(768)
                ...storeInnerHashToBlkBuf,
                mod.i32.store(32 + 32, 0, mod.local.get(scratch, i32), mod.i32.const(0x00000080)),
                mod.i32.store(32 + 36, 0, mod.local.get(scratch, i32), mod.i32.const(0)),
                mod.i64.store(32 + 40, 0, mod.local.get(scratch, i32), mod.i64.const(0, 0)),
                mod.i64.store(32 + 48, 0, mod.local.get(scratch, i32), mod.i64.const(0, 0)),
                mod.i32.store(32 + 56, 0, mod.local.get(scratch, i32), mod.i32.const(0)),
                // 768 = 0x00000300 big-endian == 0x00030000 little-endian
                mod.i32.store(32 + 60, 0, mod.local.get(scratch, i32), mod.i32.const(0x00030000)),
                ...copyOpadState,
                mod.drop(
                    mod.call(
                        "__sha256_compress",
                        [
                            mod.local.get(scratch, i32),
                            mod.i32.add(mod.local.get(scratch, i32), mod.i32.const(32)),
                        ],
                        i32,
                    ),
                ),

                // Write 32-byte raw digest into resPtr + 4..35
                ...storeFinalDigestToRes,

                // Wipe temporary working state and rewind heap pointer
                ...zeroScratch96,
                mod.global.set("__heap_ptr", mod.local.get(savedHeap, i32)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        fnName,
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i64],
        body,
    );
}

/**
 * hmac_sha256_sign(preparedKey: i32, msg: i32) -> i32 (Bytes)
 * Computes a 32-byte raw RFC 2104 HMAC-SHA256 digest from a 64-byte prepared
 * key state produced by `hmac_sha256_prepare` without re-hashing the ipad/opad
 * key blocks. Returns an empty 0-byte `Bytes` if `bytes_length(preparedKey) != 64`.
 * Zeroes its own temporary scratch and rewinds `__heap_ptr` so only the 36-byte
 * output buffer remains allocated.
 */
export function generateHmacSha256Sign(mod: binaryen.Module, skipHelpers = false): void {
    generateHmacSha256SignImpl(mod, "hmac_sha256_sign", skipHelpers);
}

/**
 * hmac_sha256_sign_str(preparedKey: i32, msg: i32) -> i32 (Bytes)
 * Computes a 32-byte raw RFC 2104 HMAC-SHA256 digest directly over a UTF-8
 * `String` using a 64-byte prepared key state produced by `hmac_sha256_prepare`
 * with zero intermediate `string_to_bytes` copy. Returns an empty 0-byte `Bytes`
 * if `bytes_length(preparedKey) != 64`.
 */
export function generateHmacSha256SignStr(mod: binaryen.Module, skipHelpers = false): void {
    generateHmacSha256SignImpl(mod, "hmac_sha256_sign_str", skipHelpers);
}

/**
 * bytes_ct_eq(a: i32, b: i32) -> i32 (Bool)
 * Constant-time equality comparison for two `Bytes` buffers (`0` calls, `0` allocations).
 * Returns `0` immediately when `lenA != lenB`; otherwise accumulates XOR differences
 * across all 8-byte `i64` words, optional 4-byte `i32` tail, and remaining bytes with
 * zero early exit on mismatch, returning `i64.eqz(diff)`.
 */
export function generateBytesCtEq(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const aPtr = 0, bPtr = 1;
    const len = 2, aBase = 3, bBase = 4, i = 5, diff = 6;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
        mod.if(
            mod.i32.ne(mod.local.get(len, i32), mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
            mod.i32.const(0),
            mod.block(null, [
                mod.local.set(diff, mod.i64.const(0, 0)),
                mod.if(
                    mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(aBase, mod.i32.add(mod.local.get(aPtr, i32), mod.i32.const(4))),
                        mod.local.set(bBase, mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4))),
                        mod.local.set(i, mod.i32.const(0)),
                        mod.if(
                            mod.i32.le_s(mod.i32.const(8), mod.local.get(len, i32)),
                            mod.loop("__bct_q", mod.block(null, [
                                mod.local.set(
                                    diff,
                                    mod.i64.or(
                                        mod.local.get(diff, i64),
                                        mod.i64.xor(
                                            mod.i64.load(0, 0, mod.i32.add(mod.local.get(aBase, i32), mod.local.get(i, i32))),
                                            mod.i64.load(0, 0, mod.i32.add(mod.local.get(bBase, i32), mod.local.get(i, i32))),
                                        ),
                                    ),
                                ),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(8))),
                                mod.br(
                                    "__bct_q",
                                    mod.i32.le_s(
                                        mod.i32.add(mod.local.get(i, i32), mod.i32.const(8)),
                                        mod.local.get(len, i32),
                                    ),
                                ),
                            ], binaryen.none)),
                        ),
                        mod.if(
                            mod.i32.le_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(4)), mod.local.get(len, i32)),
                            mod.block(null, [
                                mod.local.set(
                                    diff,
                                    mod.i64.or(
                                        mod.local.get(diff, i64),
                                        mod.i64.extend_u.i32(
                                            mod.i32.xor(
                                                mod.i32.load(0, 0, mod.i32.add(mod.local.get(aBase, i32), mod.local.get(i, i32))),
                                                mod.i32.load(0, 0, mod.i32.add(mod.local.get(bBase, i32), mod.local.get(i, i32))),
                                            ),
                                        ),
                                    ),
                                ),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
                            ], binaryen.none),
                        ),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32)),
                            mod.loop("__bct_b", mod.block(null, [
                                mod.local.set(
                                    diff,
                                    mod.i64.or(
                                        mod.local.get(diff, i64),
                                        mod.i64.extend_u.i32(
                                            mod.i32.xor(
                                                mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(aBase, i32), mod.local.get(i, i32))),
                                                mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(bBase, i32), mod.local.get(i, i32))),
                                            ),
                                        ),
                                    ),
                                ),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br(
                                    "__bct_b",
                                    mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32)),
                                ),
                            ], binaryen.none)),
                        ),
                    ], binaryen.none),
                ),
                mod.i64.eqz(mod.local.get(diff, i64)),
            ], i32),
        ),
    ], i32);

    mod.addFunction(
        "bytes_ct_eq",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i64],
        body,
    );
}

/**
 * bytes_zero(b: i32) -> none (Void)
 * Zeroes all `len` payload bytes of `b` (`memory[b+4 .. b+4+len-1]`) in place
 * using 8-byte `i64.store`, 4-byte `i32.store`, and 1-byte `i32.store8` tail passes.
 * Preserves the length header at `b+0`, never traps on empty buffers, and makes 0 calls.
 */
export function generateBytesZero(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, len = 1, base = 2, i = 3;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(base, mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4))),
                mod.local.set(i, mod.i32.const(0)),
                mod.if(
                    mod.i32.le_s(mod.i32.const(8), mod.local.get(len, i32)),
                    mod.loop("__bz_q", mod.block(null, [
                        mod.i64.store(
                            0,
                            0,
                            mod.i32.add(mod.local.get(base, i32), mod.local.get(i, i32)),
                            mod.i64.const(0, 0),
                        ),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(8))),
                        mod.br(
                            "__bz_q",
                            mod.i32.le_s(
                                mod.i32.add(mod.local.get(i, i32), mod.i32.const(8)),
                                mod.local.get(len, i32),
                            ),
                        ),
                    ], binaryen.none)),
                ),
                mod.if(
                    mod.i32.le_s(mod.i32.add(mod.local.get(i, i32), mod.i32.const(4)), mod.local.get(len, i32)),
                    mod.block(null, [
                        mod.i32.store(
                            0,
                            0,
                            mod.i32.add(mod.local.get(base, i32), mod.local.get(i, i32)),
                            mod.i32.const(0),
                        ),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
                    ], binaryen.none),
                ),
                mod.if(
                    mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32)),
                    mod.loop("__bz_b", mod.block(null, [
                        mod.i32.store8(
                            0,
                            0,
                            mod.i32.add(mod.local.get(base, i32), mod.local.get(i, i32)),
                            mod.i32.const(0),
                        ),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                        mod.br(
                            "__bz_b",
                            mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32)),
                        ),
                    ], binaryen.none)),
                ),
            ], binaryen.none),
        ),
    ], binaryen.none);

    mod.addFunction(
        "bytes_zero",
        binaryen.createType([i32]),
        binaryen.none,
        [i32, i32, i32],
        body,
    );
}

// =============================================================================
// WASM-Native Bytes Primitive Builtins (Zero Host Imports)
// =============================================================================
// Layout: [len: i32 (LE)][raw bytes...] — identical to Edict String linear
// memory layout without any UTF-8 validation or conversion overhead.

/**
 * Emit an inline 4-byte word loop + tail byte loop copying `lenLocal` bytes
 * from `srcBaseLocal` to `dstBaseLocal`. Safe when `lenLocal <= 0`.
 */
function emitCopyBytesWordAndTail(
    mod: binaryen.Module,
    dstBaseLocal: number,
    srcBaseLocal: number,
    lenLocal: number,
    iLocal: number,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(iLocal, mod.i32.const(0)),
        mod.if(
            mod.i32.le_s(mod.i32.const(4), mod.local.get(lenLocal, i32)),
            mod.loop(`${prefix}_w`, mod.block(null, [
                mod.i32.store(
                    0, 0,
                    mod.i32.add(mod.local.get(dstBaseLocal, i32), mod.local.get(iLocal, i32)),
                    mod.i32.load(
                        0, 0,
                        mod.i32.add(mod.local.get(srcBaseLocal, i32), mod.local.get(iLocal, i32)),
                    ),
                ),
                mod.local.set(iLocal, mod.i32.add(mod.local.get(iLocal, i32), mod.i32.const(4))),
                mod.br(
                    `${prefix}_w`,
                    mod.i32.le_s(
                        mod.i32.add(mod.local.get(iLocal, i32), mod.i32.const(4)),
                        mod.local.get(lenLocal, i32),
                    ),
                ),
            ], binaryen.none)),
        ),
        mod.if(
            mod.i32.lt_s(mod.local.get(iLocal, i32), mod.local.get(lenLocal, i32)),
            mod.loop(`${prefix}_b`, mod.block(null, [
                mod.i32.store8(
                    0, 0,
                    mod.i32.add(mod.local.get(dstBaseLocal, i32), mod.local.get(iLocal, i32)),
                    mod.i32.load8_u(
                        0, 0,
                        mod.i32.add(mod.local.get(srcBaseLocal, i32), mod.local.get(iLocal, i32)),
                    ),
                ),
                mod.local.set(iLocal, mod.i32.add(mod.local.get(iLocal, i32), mod.i32.const(1))),
                mod.br(
                    `${prefix}_b`,
                    mod.i32.lt_s(mod.local.get(iLocal, i32), mod.local.get(lenLocal, i32)),
                ),
            ], binaryen.none)),
        ),
    ], binaryen.none);
}

/**
 * Shared generator for immutable `[len: i32][bytes...]` buffer cloning
 * (`bytes_from_string` and `bytes_to_string`).
 */
function generateBytesCloneImpl(mod: binaryen.Module, fnName: string, prefix: string): void {
    const i32 = binaryen.i32;
    const inPtr = 0, len = 1, resPtr = 2, dst = 3, src = 4, i = 5;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(inPtr, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(len, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(len, i32)),
        mod.local.set(dst, mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4))),
        mod.local.set(src, mod.i32.add(mod.local.get(inPtr, i32), mod.i32.const(4))),
        emitCopyBytesWordAndTail(mod, dst, src, len, i, prefix),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        fnName,
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * bytes_length(bPtr: i32) -> i32
 * Loads the byte count stored at `bPtr` (0 allocations, zero host imports).
 * When `extLensPtr >= 0`, negative handles (`h < 0`) resolve their byte length
 * from the 64-slot static sidecar table at linear memory offset `extLensPtr`
 * (`slot = (-h) - 1`, returning `0` if `slot >= 64`).
 */
export function generateBytesLength(mod: binaryen.Module, extLensPtr: number = -1): void {
    const i32 = binaryen.i32;
    const h = () => mod.local.get(0, i32);
    const body = extLensPtr >= 0
        ? mod.if(
            mod.i32.lt_s(h(), mod.i32.const(0)),
            mod.if(
                mod.i32.lt_u(mod.i32.sub(mod.i32.const(-1), h()), mod.i32.const(64)),
                mod.i32.load(
                    extLensPtr,
                    0,
                    mod.i32.shl(mod.i32.sub(mod.i32.const(-1), h()), mod.i32.const(2)),
                ),
                mod.i32.const(0),
            ),
            mod.i32.load(0, 0, h()),
        )
        : mod.i32.load(0, 0, h());
    mod.addFunction(
        "bytes_length",
        binaryen.createType([i32]),
        i32,
        [],
        body,
    );
}

/**
 * bytes_from_string(sPtr: i32) -> i32 (Bytes)
 * Allocates a fresh immutable `[len: i32][utf8 bytes...]` copy of `sPtr`'s UTF-8 bytes.
 */
export function generateBytesFromString(mod: binaryen.Module): void {
    generateBytesCloneImpl(mod, "bytes_from_string", "__bfs");
}

/**
 * bytes_to_string(bPtr: i32) -> i32 (String)
 * Allocates a fresh immutable `[len: i32][bytes...]` String copy of `bPtr`'s bytes.
 */
export function generateBytesToString(mod: binaryen.Module): void {
    generateBytesCloneImpl(mod, "bytes_to_string", "__bts");
}

/**
 * string_to_bytes(sPtr: i32) -> i32 (Bytes)
 * Allocates a fresh immutable `[len: i32][utf8 bytes...]` `Bytes` buffer copy of `sPtr`.
 */
export function generateStringToBytes(mod: binaryen.Module): void {
    generateBytesCloneImpl(mod, "string_to_bytes", "__stb");
}

function generateBytesConcatImpl(mod: binaryen.Module, fnName: string): void {
    const i32 = binaryen.i32;
    const aPtr = 0, bPtr = 1;
    const lenA = 2, lenB = 3, totalLen = 4, resPtr = 5, dst = 6, src = 7, i = 8;

    const body = mod.block(null, [
        mod.local.set(lenA, mod.i32.load(0, 0, mod.local.get(aPtr, i32))),
        mod.local.set(lenB, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(totalLen, mod.i32.add(mod.local.get(lenA, i32), mod.local.get(lenB, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(totalLen, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(totalLen, i32)),
        mod.local.set(dst, mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4))),
        mod.local.set(src, mod.i32.add(mod.local.get(aPtr, i32), mod.i32.const(4))),
        emitCopyBytesWordAndTail(mod, dst, src, lenA, i, "__bca"),
        mod.local.set(
            dst,
            mod.i32.add(
                mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4)),
                mod.local.get(lenA, i32),
            ),
        ),
        mod.local.set(src, mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4))),
        emitCopyBytesWordAndTail(mod, dst, src, lenB, i, "__bcb"),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        fnName,
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * bytes_concat(aPtr: i32, bPtr: i32) -> i32 (Bytes)
 * Allocates `[lenA + lenB][bytesA...][bytesB...]`, copying bytes with a
 * 4-byte word loop + tail byte loop (zero host imports).
 */
export function generateBytesConcat(mod: binaryen.Module): void {
    generateBytesConcatImpl(mod, "bytes_concat");
}

/**
 * bytes_append(aPtr: i32, bPtr: i32) -> i32 (Bytes)
 * Concatenates two immutable `Bytes` buffers (`[len: i32][raw bytes...]`), zero host imports.
 */
export function generateBytesAppend(mod: binaryen.Module): void {
    generateBytesConcatImpl(mod, "bytes_append");
}

/**
 * bytes_slice(bPtr: i32, start: i32, end: i32) -> i32 (Bytes)
 * Clamps `start` and `end` to `[0, len]`, returning an empty `[0]` buffer when
 * `start >= end`, and copies `memory[bPtr + 4 + start .. bPtr + 4 + end]` into
 * a fresh `[sliceLen][bytes...]` buffer (zero host imports).
 */
export function generateBytesSlice(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, start = 1, end = 2;
    const len = 3, s = 4, e = 5, sliceLen = 6, resPtr = 7, dst = 8, src = 9, i = 10;

    const clampToLen = (inLocal: number): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.lt_s(mod.local.get(inLocal, i32), mod.i32.const(0)),
            mod.i32.const(0),
            mod.if(
                mod.i32.gt_s(mod.local.get(inLocal, i32), mod.local.get(len, i32)),
                mod.local.get(len, i32),
                mod.local.get(inLocal, i32),
            ),
        );

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(s, clampToLen(start)),
        mod.local.set(e, clampToLen(end)),
        mod.local.set(
            sliceLen,
            mod.if(
                mod.i32.ge_s(mod.local.get(s, i32), mod.local.get(e, i32)),
                mod.i32.const(0),
                mod.i32.sub(mod.local.get(e, i32), mod.local.get(s, i32)),
            ),
        ),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(sliceLen, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(sliceLen, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(sliceLen, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(dst, mod.i32.add(mod.local.get(resPtr, i32), mod.i32.const(4))),
                mod.local.set(
                    src,
                    mod.i32.add(
                        mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4)),
                        mod.local.get(s, i32),
                    ),
                ),
                emitCopyBytesWordAndTail(mod, dst, src, sliceLen, i, "__bsl"),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "bytes_slice",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * bytes_empty() -> i32 (Bytes)
 * Allocates an empty `[0]` `Bytes` buffer with zero host imports.
 */
export function generateBytesEmpty(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const resPtr = 0;
    const body = mod.block(null, [
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
        mod.local.get(resPtr, i32),
    ], i32);
    mod.addFunction("bytes_empty", binaryen.none, i32, [i32], body);
}

/**
 * bytes_byte_at(bPtr: i32, idx: i32) -> i32
 * Returns the unsigned byte `0..255` at `idx`, or `-1` if `idx < 0 || idx >= len`.
 * Zero allocations and zero host imports.
 */
export function generateBytesByteAt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, idx = 1;
    const body = mod.if(
        mod.i32.lt_u(mod.local.get(idx, i32), mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(idx, i32))),
        mod.i32.const(-1),
    );
    mod.addFunction("bytes_byte_at", binaryen.createType([i32, i32]), i32, [], body);
}

/**
 * bytes_from_array(arrPtr: i32) -> i32 (Bytes)
 * Reads `Array<Int>` (`[len][elem0, elem1, ...]`), allocates `[len][bytes...]`,
 * and stores `arr[i] & 0xFF` for each element (zero host imports).
 */
export function generateBytesFromArray(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const arrPtr = 0, len = 1, resPtr = 2, i = 3;
    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(arrPtr, i32))),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(len, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(len, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(i, mod.i32.const(0)),
                mod.loop("__bfa_loop", mod.block(null, [
                    mod.i32.store8(
                        4, 0,
                        mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(i, i32)),
                        mod.i32.load(
                            4, 0,
                            mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                        ),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__bfa_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);
    mod.addFunction("bytes_from_array", binaryen.createType([i32]), i32, [i32, i32, i32], body);
}

/**
 * bytes_to_array(bPtr: i32) -> i32 (Array<Int>)
 * Allocates a growable Edict `Array<Int>` (`[ARRAY_MAGIC][cap=len][len][b0, b1, ...]`,
 * returned pointer points to `[len]`) storing each unsigned byte `0..255` as `i32`.
 */
export function generateBytesToArray(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, len = 1, base = 2, arrPtr = 3, i = 4;
    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(
            base,
            mod.call("__alloc", [mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(len, i32), mod.i32.const(2)))], i32),
        ),
        mod.i32.store(0, 0, mod.local.get(base, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(base, i32), mod.local.get(len, i32)),
        mod.local.set(arrPtr, mod.i32.add(mod.local.get(base, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(arrPtr, i32), mod.local.get(len, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(i, mod.i32.const(0)),
                mod.loop("__bta_loop", mod.block(null, [
                    mod.i32.store(
                        4, 0,
                        mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32))),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__bta_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(len, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ),
        mod.local.get(arrPtr, i32),
    ], i32);
    mod.addFunction("bytes_to_array", binaryen.createType([i32]), i32, [i32, i32, i32, i32], body);
}

/**
 * bytes_to_hex(bPtr: i32) -> i32 (String)
 * Encodes `Bytes` into a lowercase ASCII hexadecimal `String` (`2 * len` bytes).
 */
export function generateBytesToHex(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, len = 1, rawPtr = 2, resPtr = 3, i = 4, b = 5, nib = 6;
    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(rawPtr, mod.i32.add(mod.local.get(bPtr, i32), mod.i32.const(4))),
        emitHexEncodeLower(mod, rawPtr, mod.local.get(len, i32), resPtr, i, b, nib, "__bth"),
        mod.local.get(resPtr, i32),
    ], i32);
    mod.addFunction("bytes_to_hex", binaryen.createType([i32]), i32, [i32, i32, i32, i32, i32, i32], body);
}

/**
 * bytes_from_hex(hexPtr: i32) -> i32 (Option<Bytes>)
 * Decodes a case-insensitive ASCII hexadecimal string into `Some(Bytes)`
 * (`[tag=1, pad, ptr]`, 16B) or `None` (`[tag=0]`, 8B) on odd length or invalid hex char.
 */
export function generateBytesFromHex(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const hexPtr = 0;
    const hexLen = 1, rawLen = 2, bytesPtr = 3, valid = 4, t = 5, hi = 6, lo = 7, tmp = 8, optPtr = 9;

    const body = mod.block(null, [
        mod.local.set(hexLen, mod.i32.load(0, 0, mod.local.get(hexPtr, i32))),
        mod.local.set(valid, mod.i32.const(1)),
        mod.local.set(bytesPtr, mod.i32.const(0)),
        mod.if(
            mod.i32.and(mod.local.get(hexLen, i32), mod.i32.const(1)),
            mod.local.set(valid, mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(rawLen, mod.i32.shr_u(mod.local.get(hexLen, i32), mod.i32.const(1))),
                mod.local.set(bytesPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(rawLen, i32))], i32)),
                mod.i32.store(0, 0, mod.local.get(bytesPtr, i32), mod.local.get(rawLen, i32)),
                mod.if(
                    mod.i32.gt_s(mod.local.get(rawLen, i32), mod.i32.const(0)),
                    mod.block("__bfh_done", [
                        mod.local.set(t, mod.i32.const(0)),
                        mod.loop("__bfh_loop", mod.block(null, [
                            emitDecodeHexNibble(
                                mod,
                                mod.i32.load8_u(
                                    4, 0,
                                    mod.i32.add(mod.local.get(hexPtr, i32), mod.i32.shl(mod.local.get(t, i32), mod.i32.const(1))),
                                ),
                                hi,
                                tmp,
                                valid,
                                "__bfh_done",
                            ),
                            emitDecodeHexNibble(
                                mod,
                                mod.i32.load8_u(
                                    5, 0,
                                    mod.i32.add(mod.local.get(hexPtr, i32), mod.i32.shl(mod.local.get(t, i32), mod.i32.const(1))),
                                ),
                                lo,
                                tmp,
                                valid,
                                "__bfh_done",
                            ),
                            mod.i32.store8(
                                4, 0,
                                mod.i32.add(mod.local.get(bytesPtr, i32), mod.local.get(t, i32)),
                                mod.i32.or(mod.i32.shl(mod.local.get(hi, i32), mod.i32.const(4)), mod.local.get(lo, i32)),
                            ),
                            mod.local.set(t, mod.i32.add(mod.local.get(t, i32), mod.i32.const(1))),
                            mod.br("__bfh_loop", mod.i32.lt_s(mod.local.get(t, i32), mod.local.get(rawLen, i32))),
                        ], binaryen.none)),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        mod.if(
            mod.local.get(valid, i32),
            mod.block(null, [
                mod.local.set(optPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(optPtr, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(optPtr, i32), mod.local.get(bytesPtr, i32)),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(optPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(optPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(optPtr, i32),
    ], i32);

    mod.addFunction("bytes_from_hex", binaryen.createType([i32]), i32, [i32, i32, i32, i32, i32, i32, i32, i32, i32], body);
}

const RFC4648_B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * bytes_encode_base64(bPtr: i32) -> i32 (String)
 * Pure-WASM RFC 4648 standard Base64 encoder with `=` padding and zero host imports.
 */
export function generateBytesEncodeBase64(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0;
    const len = 1, outLen = 2, resPtr = 3, tbl = 4, rem = 5, fullEnd = 6, i = 7, o = 8, triple = 9, b0 = 10, b1 = 11;

    const initTblStmts: binaryen.ExpressionRef[] = [];
    for (let k = 0; k < 64; k += 4) {
        const word =
            RFC4648_B64_ALPHABET.charCodeAt(k) |
            (RFC4648_B64_ALPHABET.charCodeAt(k + 1) << 8) |
            (RFC4648_B64_ALPHABET.charCodeAt(k + 2) << 16) |
            (RFC4648_B64_ALPHABET.charCodeAt(k + 3) << 24);
        initTblStmts.push(mod.i32.store(k, 0, mod.local.get(tbl, i32), mod.i32.const(word | 0)));
    }

    const b64Char = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(tbl, i32), idxExpr));

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.local.set(
            outLen,
            mod.i32.shl(mod.i32.div_s(mod.i32.add(mod.local.get(len, i32), mod.i32.const(2)), mod.i32.const(3)), mod.i32.const(2)),
        ),
        mod.local.set(resPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outLen, i32))], i32)),
        mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.local.get(outLen, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(len, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(tbl, mod.call("__alloc", [mod.i32.const(64)], i32)),
                ...initTblStmts,
                mod.local.set(rem, mod.i32.rem_s(mod.local.get(len, i32), mod.i32.const(3))),
                mod.local.set(fullEnd, mod.i32.sub(mod.local.get(len, i32), mod.local.get(rem, i32))),
                mod.local.set(i, mod.i32.const(0)),
                mod.local.set(o, mod.i32.const(0)),
                mod.if(
                    mod.i32.gt_s(mod.local.get(fullEnd, i32), mod.i32.const(0)),
                    mod.loop("__b64e_loop", mod.block(null, [
                        mod.local.set(
                            triple,
                            mod.i32.or(
                                mod.i32.or(
                                    mod.i32.shl(
                                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32))),
                                        mod.i32.const(16),
                                    ),
                                    mod.i32.shl(
                                        mod.i32.load8_u(5, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32))),
                                        mod.i32.const(8),
                                    ),
                                ),
                                mod.i32.load8_u(6, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32))),
                            ),
                        ),
                        mod.i32.store8(
                            4, 0,
                            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                            b64Char(mod.i32.and(mod.i32.shr_u(mod.local.get(triple, i32), mod.i32.const(18)), mod.i32.const(63))),
                        ),
                        mod.i32.store8(
                            5, 0,
                            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                            b64Char(mod.i32.and(mod.i32.shr_u(mod.local.get(triple, i32), mod.i32.const(12)), mod.i32.const(63))),
                        ),
                        mod.i32.store8(
                            6, 0,
                            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                            b64Char(mod.i32.and(mod.i32.shr_u(mod.local.get(triple, i32), mod.i32.const(6)), mod.i32.const(63))),
                        ),
                        mod.i32.store8(
                            7, 0,
                            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                            b64Char(mod.i32.and(mod.local.get(triple, i32), mod.i32.const(63))),
                        ),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(3))),
                        mod.local.set(o, mod.i32.add(mod.local.get(o, i32), mod.i32.const(4))),
                        mod.br("__b64e_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(fullEnd, i32))),
                    ], binaryen.none)),
                ),
                mod.if(
                    mod.i32.eq(mod.local.get(rem, i32), mod.i32.const(1)),
                    mod.block(null, [
                        mod.local.set(b0, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32)))),
                        mod.i32.store8(
                            4, 0,
                            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                            b64Char(mod.i32.shr_u(mod.local.get(b0, i32), mod.i32.const(2))),
                        ),
                        mod.i32.store8(
                            5, 0,
                            mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                            b64Char(mod.i32.shl(mod.i32.and(mod.local.get(b0, i32), mod.i32.const(3)), mod.i32.const(4))),
                        ),
                        mod.i32.store8(6, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)), mod.i32.const(61)),
                        mod.i32.store8(7, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)), mod.i32.const(61)),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.eq(mod.local.get(rem, i32), mod.i32.const(2)),
                        mod.block(null, [
                            mod.local.set(b0, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32)))),
                            mod.local.set(b1, mod.i32.load8_u(5, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(i, i32)))),
                            mod.i32.store8(
                                4, 0,
                                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                                b64Char(mod.i32.shr_u(mod.local.get(b0, i32), mod.i32.const(2))),
                            ),
                            mod.i32.store8(
                                5, 0,
                                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                                b64Char(
                                    mod.i32.or(
                                        mod.i32.shl(mod.i32.and(mod.local.get(b0, i32), mod.i32.const(3)), mod.i32.const(4)),
                                        mod.i32.shr_u(mod.local.get(b1, i32), mod.i32.const(4)),
                                    ),
                                ),
                            ),
                            mod.i32.store8(
                                6, 0,
                                mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)),
                                b64Char(mod.i32.shl(mod.i32.and(mod.local.get(b1, i32), mod.i32.const(15)), mod.i32.const(2))),
                            ),
                            mod.i32.store8(7, 0, mod.i32.add(mod.local.get(resPtr, i32), mod.local.get(o, i32)), mod.i32.const(61)),
                        ], binaryen.none),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction(
        "bytes_encode_base64",
        binaryen.createType([i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * bytes_decode_base64(sPtr: i32) -> i32 (Option<Bytes>)
 * Pure-WASM RFC 4648 standard Base64 decoder ignoring ASCII whitespace (` `, `\t`, `\n`, `\r`),
 * accepting standard padded and unpadded inputs, rejecting invalid characters, malformed padding,
 * or invalid lengths (`% 4 === 1`) with `None` (`[tag=0]`, 8B), and returning `Some(Bytes)`
 * (`[tag=1, pad, ptr]`, 16B) on valid input (zero host imports).
 */
export function generateBytesDecodeBase64(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const sPtr = 0;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 1 + (locals.push(t) - 1);

    const inLen = alloc(i32);
    const valsBuf = alloc(i32);
    const dataCount = alloc(i32);
    const padCount = alloc(i32);
    const valid = alloc(i32);
    const i = alloc(i32);
    const ch = alloc(i32);
    const val = alloc(i32);
    const rem = alloc(i32);
    const fullGroups = alloc(i32);
    const fullEnd = alloc(i32);
    const outLen = alloc(i32);
    const bytesPtr = alloc(i32);
    const o = alloc(i32);
    const v0 = alloc(i32);
    const v1 = alloc(i32);
    const v2 = alloc(i32);
    const v3 = alloc(i32);
    const optPtr = alloc(i32);

    const isAsciiWs = (): binaryen.ExpressionRef =>
        mod.i32.or(
            mod.i32.or(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(32)), // ' '
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(10)), // '\n'
            ),
            mod.i32.or(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(13)), // '\r'
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(9)),  // '\t'
            ),
        );

    const body = mod.block(null, [
        mod.local.set(inLen, mod.i32.load(0, 0, mod.local.get(sPtr, i32))),
        mod.local.set(valsBuf, mod.i32.const(0)),
        mod.local.set(dataCount, mod.i32.const(0)),
        mod.local.set(padCount, mod.i32.const(0)),
        mod.local.set(valid, mod.i32.const(1)),
        mod.if(
            mod.i32.gt_s(mod.local.get(inLen, i32), mod.i32.const(0)),
            mod.block("__b64d_scan_done", [
                mod.local.set(valsBuf, mod.call("__alloc", [mod.local.get(inLen, i32)], i32)),
                mod.local.set(i, mod.i32.const(0)),
                mod.loop("__b64d_scan", mod.block(null, [
                    mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(sPtr, i32), mod.local.get(i, i32)))),
                    mod.if(
                        isAsciiWs(),
                        mod.nop(),
                        mod.if(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(61)), // '='
                            mod.block(null, [
                                mod.local.set(padCount, mod.i32.add(mod.local.get(padCount, i32), mod.i32.const(1))),
                                mod.if(
                                    mod.i32.gt_s(mod.local.get(padCount, i32), mod.i32.const(2)),
                                    mod.block(null, [
                                        mod.local.set(valid, mod.i32.const(0)),
                                        mod.br("__b64d_scan_done"),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                            mod.block(null, [
                                mod.if(
                                    mod.i32.gt_s(mod.local.get(padCount, i32), mod.i32.const(0)),
                                    mod.block(null, [
                                        mod.local.set(valid, mod.i32.const(0)),
                                        mod.br("__b64d_scan_done"),
                                    ], binaryen.none),
                                ),
                                mod.if(
                                    mod.i32.le_u(mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(65)), mod.i32.const(25)),
                                    mod.local.set(val, mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(65))),
                                    mod.if(
                                        mod.i32.le_u(mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(97)), mod.i32.const(25)),
                                        mod.local.set(val, mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(71))),
                                        mod.if(
                                            mod.i32.le_u(mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(48)), mod.i32.const(9)),
                                            mod.local.set(val, mod.i32.add(mod.local.get(ch, i32), mod.i32.const(4))),
                                            mod.if(
                                                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), // '+'
                                                mod.local.set(val, mod.i32.const(62)),
                                                mod.if(
                                                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(47)), // '/'
                                                    mod.local.set(val, mod.i32.const(63)),
                                                    mod.block(null, [
                                                        mod.local.set(valid, mod.i32.const(0)),
                                                        mod.br("__b64d_scan_done"),
                                                    ], binaryen.none),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                                mod.i32.store8(
                                    0, 0,
                                    mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(dataCount, i32)),
                                    mod.local.get(val, i32),
                                ),
                                mod.local.set(dataCount, mod.i32.add(mod.local.get(dataCount, i32), mod.i32.const(1))),
                            ], binaryen.none),
                        ),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__b64d_scan", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(inLen, i32))),
                ], binaryen.none)),
            ], binaryen.none),
        ),
        // Validate dataCount & padding alignment
        mod.local.set(rem, mod.i32.and(mod.local.get(dataCount, i32), mod.i32.const(3))),
        mod.if(
            mod.i32.or(
                mod.i32.eq(mod.local.get(rem, i32), mod.i32.const(1)),
                mod.i32.and(
                    mod.i32.gt_s(mod.local.get(padCount, i32), mod.i32.const(0)),
                    mod.i32.ne(
                        mod.i32.and(
                            mod.i32.add(mod.local.get(dataCount, i32), mod.local.get(padCount, i32)),
                            mod.i32.const(3),
                        ),
                        mod.i32.const(0),
                    ),
                ),
            ),
            mod.local.set(valid, mod.i32.const(0)),
        ),
        mod.if(
            mod.local.get(valid, i32),
            mod.block(null, [
                mod.local.set(fullGroups, mod.i32.shr_u(mod.local.get(dataCount, i32), mod.i32.const(2))),
                mod.local.set(
                    outLen,
                    mod.i32.add(
                        mod.i32.mul(mod.local.get(fullGroups, i32), mod.i32.const(3)),
                        mod.if(
                            mod.i32.eqz(mod.local.get(rem, i32)),
                            mod.i32.const(0),
                            mod.i32.sub(mod.local.get(rem, i32), mod.i32.const(1)),
                        ),
                    ),
                ),
                mod.local.set(bytesPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outLen, i32))], i32)),
                mod.i32.store(0, 0, mod.local.get(bytesPtr, i32), mod.local.get(outLen, i32)),
                mod.local.set(fullEnd, mod.i32.shl(mod.local.get(fullGroups, i32), mod.i32.const(2))),
                mod.local.set(i, mod.i32.const(0)),
                mod.local.set(o, mod.i32.const(0)),
                mod.if(
                    mod.i32.gt_s(mod.local.get(fullEnd, i32), mod.i32.const(0)),
                    mod.loop("__b64d_pack", mod.block(null, [
                        mod.local.set(v0, mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(i, i32)))),
                        mod.local.set(v1, mod.i32.load8_u(1, 0, mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(i, i32)))),
                        mod.local.set(v2, mod.i32.load8_u(2, 0, mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(i, i32)))),
                        mod.local.set(v3, mod.i32.load8_u(3, 0, mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(i, i32)))),
                        mod.i32.store8(
                            4, 0,
                            mod.i32.add(mod.local.get(bytesPtr, i32), mod.local.get(o, i32)),
                            mod.i32.or(
                                mod.i32.shl(mod.local.get(v0, i32), mod.i32.const(2)),
                                mod.i32.shr_u(mod.local.get(v1, i32), mod.i32.const(4)),
                            ),
                        ),
                        mod.i32.store8(
                            5, 0,
                            mod.i32.add(mod.local.get(bytesPtr, i32), mod.local.get(o, i32)),
                            mod.i32.or(
                                mod.i32.shl(mod.i32.and(mod.local.get(v1, i32), mod.i32.const(15)), mod.i32.const(4)),
                                mod.i32.shr_u(mod.local.get(v2, i32), mod.i32.const(2)),
                            ),
                        ),
                        mod.i32.store8(
                            6, 0,
                            mod.i32.add(mod.local.get(bytesPtr, i32), mod.local.get(o, i32)),
                            mod.i32.or(
                                mod.i32.shl(mod.i32.and(mod.local.get(v2, i32), mod.i32.const(3)), mod.i32.const(6)),
                                mod.local.get(v3, i32),
                            ),
                        ),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(4))),
                        mod.local.set(o, mod.i32.add(mod.local.get(o, i32), mod.i32.const(3))),
                        mod.br("__b64d_pack", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(fullEnd, i32))),
                    ], binaryen.none)),
                ),
                mod.if(
                    mod.i32.ge_s(mod.local.get(rem, i32), mod.i32.const(2)),
                    mod.block(null, [
                        mod.local.set(v0, mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(i, i32)))),
                        mod.local.set(v1, mod.i32.load8_u(1, 0, mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(i, i32)))),
                        mod.i32.store8(
                            4, 0,
                            mod.i32.add(mod.local.get(bytesPtr, i32), mod.local.get(o, i32)),
                            mod.i32.or(
                                mod.i32.shl(mod.local.get(v0, i32), mod.i32.const(2)),
                                mod.i32.shr_u(mod.local.get(v1, i32), mod.i32.const(4)),
                            ),
                        ),
                        mod.if(
                            mod.i32.eq(mod.local.get(rem, i32), mod.i32.const(3)),
                            mod.block(null, [
                                mod.local.set(v2, mod.i32.load8_u(2, 0, mod.i32.add(mod.local.get(valsBuf, i32), mod.local.get(i, i32)))),
                                mod.i32.store8(
                                    5, 0,
                                    mod.i32.add(mod.local.get(bytesPtr, i32), mod.local.get(o, i32)),
                                    mod.i32.or(
                                        mod.i32.shl(mod.i32.and(mod.local.get(v1, i32), mod.i32.const(15)), mod.i32.const(4)),
                                        mod.i32.shr_u(mod.local.get(v2, i32), mod.i32.const(2)),
                                    ),
                                ),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                ),
                mod.local.set(optPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(optPtr, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(optPtr, i32), mod.local.get(bytesPtr, i32)),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(optPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(optPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(optPtr, i32),
    ], i32);

    mod.addFunction("bytes_decode_base64", binaryen.createType([i32]), i32, locals, body);
}

/**
 * bytes_read_u16_le(bPtr: i32, offset: i32) -> i32 (Option<Int>)
 * Reads an unsigned 16-bit little-endian integer (`0..65535`) at `offset`,
 * returning `Some(v)` (`[tag=1, i32 at +8]`, 16B) or `None` (`[tag=0]`, 8B)
 * if `offset < 0 || offset + 2 > len`.
 */
export function generateBytesReadU16Le(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, resPtr = 3, addr = 4;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            mod.i32.and(
                mod.i32.ge_s(mod.local.get(offset, i32), mod.i32.const(0)),
                mod.i32.le_s(mod.local.get(offset, i32), mod.i32.sub(mod.local.get(len, i32), mod.i32.const(2))),
            ),
            mod.block(null, [
                mod.local.set(addr, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i32.store(
                    8, 0,
                    mod.local.get(resPtr, i32),
                    mod.i32.or(
                        mod.i32.load8_u(4, 0, mod.local.get(addr, i32)),
                        mod.i32.shl(mod.i32.load8_u(5, 0, mod.local.get(addr, i32)), mod.i32.const(8)),
                    ),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("bytes_read_u16_le", binaryen.createType([i32, i32]), i32, [i32, i32, i32], body);
}

/**
 * bytes_read_u32_le(bPtr: i32, offset: i32) -> i32 (Option<Int>)
 * Reads a 32-bit little-endian integer (all 32 bits preserved as WASM `i32`)
 * at `offset`, returning `Some(v)` (`[tag=1, i32 at +8]`, 16B) or `None`
 * (`[tag=0]`, 8B) if `offset < 0 || offset + 4 > len`.
 */
export function generateBytesReadU32Le(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, resPtr = 3;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            mod.i32.and(
                mod.i32.ge_s(mod.local.get(offset, i32), mod.i32.const(0)),
                mod.i32.le_s(mod.local.get(offset, i32), mod.i32.sub(mod.local.get(len, i32), mod.i32.const(4))),
            ),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i32.store(
                    8, 0,
                    mod.local.get(resPtr, i32),
                    mod.i32.load(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("bytes_read_u32_le", binaryen.createType([i32, i32]), i32, [i32, i32], body);
}

/**
 * Emit an overflow-safe bounds check for reading `width` bytes at `offset` from
 * a `Bytes` buffer of length `len`: `len >= width && (offset >>> 0) <= (len - width)`.
 * Rejects negative offsets, `offset + width > len`, and `offset = INT32_MAX` without overflow.
 */
function emitBytesBoundsCheck(
    mod: binaryen.Module,
    lenLocal: number,
    offsetLocal: number,
    width: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.i32.and(
        mod.i32.ge_s(mod.local.get(lenLocal, i32), mod.i32.const(width)),
        mod.i32.le_u(
            mod.local.get(offsetLocal, i32),
            mod.i32.sub(mod.local.get(lenLocal, i32), mod.i32.const(width)),
        ),
    );
}

/** Emit a 4-byte big-endian i32 load at `addrLocal + memOffset` (4 bytes starting at `memOffset`). */
function emitLoadU32Be(
    mod: binaryen.Module,
    addrLocal: number,
    memOffset: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.i32.or(
        mod.i32.or(
            mod.i32.shl(mod.i32.load8_u(memOffset, 0, mod.local.get(addrLocal, i32)), mod.i32.const(24)),
            mod.i32.shl(mod.i32.load8_u(memOffset + 1, 0, mod.local.get(addrLocal, i32)), mod.i32.const(16)),
        ),
        mod.i32.or(
            mod.i32.shl(mod.i32.load8_u(memOffset + 2, 0, mod.local.get(addrLocal, i32)), mod.i32.const(8)),
            mod.i32.load8_u(memOffset + 3, 0, mod.local.get(addrLocal, i32)),
        ),
    );
}

/**
 * bytes_read_u32_le_i64(bPtr: i32, offset: i32) -> i32 (Option<Int64>)
 * Reads an unsigned 32-bit little-endian integer widened via `i64.extend_i32_u`
 * (`0..4294967295`, never negative) at `offset`, returning `Some(v)` (`[tag=1, i64 at +8]`, 16B)
 * or `None` (`[tag=0]`, 8B) on out-of-bounds.
 */
export function generateBytesReadU32LeI64(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, resPtr = 3;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 4),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i64.store(
                    8, 0,
                    mod.local.get(resPtr, i32),
                    mod.i64.extend_u.i32(
                        mod.i32.load(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                    ),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("bytes_read_u32_le_i64", binaryen.createType([i32, i32]), i32, [i32, i32], body);
}

/**
 * bytes_read_u16_be(bPtr: i32, offset: i32) -> i32 (Option<Int>)
 * Reads an unsigned 16-bit big-endian integer (`0..65535`) at `offset`,
 * returning `Some(v)` (`[tag=1, i32 at +8]`, 16B) or `None` (`[tag=0]`, 8B) on out-of-bounds.
 */
export function generateBytesReadU16Be(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, resPtr = 3, addr = 4;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 2),
            mod.block(null, [
                mod.local.set(addr, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i32.store(
                    8, 0,
                    mod.local.get(resPtr, i32),
                    mod.i32.or(
                        mod.i32.shl(mod.i32.load8_u(4, 0, mod.local.get(addr, i32)), mod.i32.const(8)),
                        mod.i32.load8_u(5, 0, mod.local.get(addr, i32)),
                    ),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("bytes_read_u16_be", binaryen.createType([i32, i32]), i32, [i32, i32, i32], body);
}

/**
 * bytes_read_u32_be_i64(bPtr: i32, offset: i32) -> i32 (Option<Int64>)
 * Reads an unsigned 32-bit big-endian integer widened via `i64.extend_i32_u`
 * (`0..4294967295`, never negative) at `offset`, returning `Some(v)` (`[tag=1, i64 at +8]`, 16B)
 * or `None` (`[tag=0]`, 8B) on out-of-bounds.
 */
export function generateBytesReadU32BeI64(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, resPtr = 3, addr = 4;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 4),
            mod.block(null, [
                mod.local.set(addr, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i64.store(
                    8, 0,
                    mod.local.get(resPtr, i32),
                    mod.i64.extend_u.i32(emitLoadU32Be(mod, addr, 4)),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("bytes_read_u32_be_i64", binaryen.createType([i32, i32]), i32, [i32, i32, i32], body);
}

/**
 * bytes_read_u64_le(bPtr: i32, offset: i32) -> i32 (Option<Int64>)
 * Reads 8 little-endian bytes into a 64-bit integer (`i64`) at `offset`,
 * returning `Some(v)` (`[tag=1, i64 at +8]`, 16B) or `None` (`[tag=0]`, 8B) on out-of-bounds.
 */
export function generateBytesReadU64Le(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, resPtr = 3;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 8),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i64.store(
                    8, 0,
                    mod.local.get(resPtr, i32),
                    mod.i64.load(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("bytes_read_u64_le", binaryen.createType([i32, i32]), i32, [i32, i32], body);
}

/**
 * bytes_read_u64_be(bPtr: i32, offset: i32) -> i32 (Option<Int64>)
 * Reads 8 big-endian bytes into a 64-bit integer (`i64`) at `offset`,
 * returning `Some(v)` (`[tag=1, i64 at +8]`, 16B) or `None` (`[tag=0]`, 8B) on out-of-bounds.
 */
export function generateBytesReadU64Be(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, resPtr = 3, addr = 4;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 8),
            mod.block(null, [
                mod.local.set(addr, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i64.store(
                    8, 0,
                    mod.local.get(resPtr, i32),
                    mod.i64.or(
                        mod.i64.shl(mod.i64.extend_u.i32(emitLoadU32Be(mod, addr, 4)), i64Const(mod, 32n)),
                        mod.i64.extend_u.i32(emitLoadU32Be(mod, addr, 8)),
                    ),
                ),
            ], binaryen.none),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(8)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("bytes_read_u64_be", binaryen.createType([i32, i32]), i32, [i32, i32, i32], body);
}

/**
 * bytes_u16_le_at(bPtr: i32, offset: i32) -> i32
 * Zero-allocation unsigned 16-bit little-endian read (`0..65535`), returning `-1` on out-of-bounds.
 */
export function generateBytesU16LeAt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, addr = 3;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 2),
            mod.block(null, [
                mod.local.set(addr, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                mod.i32.or(
                    mod.i32.load8_u(4, 0, mod.local.get(addr, i32)),
                    mod.i32.shl(mod.i32.load8_u(5, 0, mod.local.get(addr, i32)), mod.i32.const(8)),
                ),
            ], i32),
            mod.i32.const(-1),
        ),
    ], i32);

    mod.addFunction("bytes_u16_le_at", binaryen.createType([i32, i32]), i32, [i32, i32], body);
}

/**
 * bytes_u32_le_at(bPtr: i32, offset: i32) -> i64
 * Zero-allocation unsigned 32-bit little-endian read widened via `i64.extend_i32_u`
 * (`0..4294967295`, never negative), returning `-1n` on out-of-bounds.
 */
export function generateBytesU32LeAt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const bPtr = 0, offset = 1, len = 2;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 4),
            mod.i64.extend_u.i32(
                mod.i32.load(4, 0, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
            ),
            i64Const(mod, -1n),
        ),
    ], i64);

    mod.addFunction("bytes_u32_le_at", binaryen.createType([i32, i32]), i64, [i32], body);
}

/**
 * bytes_u16_be_at(bPtr: i32, offset: i32) -> i32
 * Zero-allocation unsigned 16-bit big-endian read (`0..65535`), returning `-1` on out-of-bounds.
 */
export function generateBytesU16BeAt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const bPtr = 0, offset = 1, len = 2, addr = 3;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 2),
            mod.block(null, [
                mod.local.set(addr, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                mod.i32.or(
                    mod.i32.shl(mod.i32.load8_u(4, 0, mod.local.get(addr, i32)), mod.i32.const(8)),
                    mod.i32.load8_u(5, 0, mod.local.get(addr, i32)),
                ),
            ], i32),
            mod.i32.const(-1),
        ),
    ], i32);

    mod.addFunction("bytes_u16_be_at", binaryen.createType([i32, i32]), i32, [i32, i32], body);
}

/**
 * bytes_u32_be_at(bPtr: i32, offset: i32) -> i64
 * Zero-allocation unsigned 32-bit big-endian read widened via `i64.extend_i32_u`
 * (`0..4294967295`, never negative), returning `-1n` on out-of-bounds.
 */
export function generateBytesU32BeAt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const bPtr = 0, offset = 1, len = 2, addr = 3;

    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(bPtr, i32))),
        mod.if(
            emitBytesBoundsCheck(mod, len, offset, 4),
            mod.block(null, [
                mod.local.set(addr, mod.i32.add(mod.local.get(bPtr, i32), mod.local.get(offset, i32))),
                mod.i64.extend_u.i32(emitLoadU32Be(mod, addr, 4)),
            ], i64),
            i64Const(mod, -1n),
        ),
    ], i64);

    mod.addFunction("bytes_u32_be_at", binaryen.createType([i32, i32]), i64, [i32, i32], body);
}

// =============================================================================
// Round 15: Zero-import, zero-allocation pure-WASM IEEE-754 f64 transcendents
// (`float_exp`, `float_log`, `float_pow`) and RFC 4648 Base64 validator
// (`bytes_is_valid_base64`). All 4 are self-contained single-body leaf functions
// with 0 calls, 0 imports, and 0 __alloc sites (Stage 2 sentinel extractable).
// =============================================================================

/** Construct a bit-exact IEEE-754 f64 constant from high/low 32-bit halves. */
function f64FromBits(hi: number, lo: number): number {
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint32(0, lo >>> 0, true);
    dv.setUint32(4, hi >>> 0, true);
    return dv.getFloat64(0, true);
}

/** Emit a non-negative 64-bit integer constant from a bigint literal. */
function i64ConstBig(mod: binaryen.Module, v: bigint): binaryen.ExpressionRef {
    return mod.i64.const(Number(v & 0xffffffffn), Number((v >> 32n) & 0xffffffffn));
}

// IEEE-754 f64 constants shared by float_exp, float_log, and float_pow
const F64_LN2_CODY_HI = f64FromBits(0x3fe62e42, 0xfee00000); // 33-bit hi half of ln(2)
const F64_LN2_CODY_LO = f64FromBits(0x3dea39ef, 0x35793c76); // trailing lo half of ln(2)
const F64_LN2_FULL_HI = f64FromBits(0x3fe62e42, 0xfefa39ef); // 53-bit Math.LN2
const F64_LN2_FULL_LO = f64FromBits(0x3c7abc9e, 0x3b39803f); // 106-bit tail of ln(2)
const F64_INV_LN2 = f64FromBits(0x3ff71547, 0x652b82fe);     // 1 / ln(2)
const F64_EXP_OVF = f64FromBits(0x40862e42, 0xfefa39ef);     // largest finite x with finite exp(x)
const F64_EXP_UNF = f64FromBits(0xc0874910, 0xd52d3052);     // -745.1332191019412 (exp == 0.0)
const F64_SQRT2 = f64FromBits(0x3ff6a09e, 0x667f3bcd);       // sqrt(2)
const F64_TWO_POW_54 = 18014398509481984.0;                  // 2^54 (subnormal normalizer)
const F64_TWO_POW_53 = 9007199254740992.0;                   // 2^53 (odd-integer bound)
const F64_TWO_POW_64 = 1.8446744073709552e19;                // 2^64 (pow overflow/underflow guard)
const F64_VELTKAMP_SPLIT = 134217729.0;                      // 2^27 + 1 (Dekker/Veltkamp split)
const F64_C2_3_HI = f64FromBits(0x3fe55555, 0x55555555);     // hi 53 bits of 2/3
const F64_C2_3_LO = f64FromBits(0x3c855555, 0x55555555);     // lo 53 bits of 2/3

// FDLIBM rational minimax coefficients for exp(r) on |r| <= ln(2)/2
const EXP_P1 = 1.66666666666666019037e-01;
const EXP_P2 = -2.77777777770155933842e-03;
const EXP_P3 = 6.61375632143793436117e-05;
const EXP_P4 = -1.65339022054652515390e-06;
const EXP_P5 = 4.13813679705723846039e-08;

// FDLIBM minimax coefficients for log(1 + f) on [sqrt(0.5), sqrt(2)]
const LOG_L1 = 6.666666666666735130e-01;
const LOG_L2 = 3.999999999940941908e-01;
const LOG_L3 = 2.857142874366239149e-01;
const LOG_L4 = 2.222219843214978396e-01;
const LOG_L5 = 1.818357216161805012e-01;
const LOG_L6 = 1.531383769920937332e-01;
const LOG_L7 = 1.479819860511658591e-01;

/** Emit `2^n` as f64 for any valid normal exponent `-1022 <= n <= 1023`. */
function emitPow2F64(mod: binaryen.Module, nExpr: binaryen.ExpressionRef): binaryen.ExpressionRef {
    return mod.f64.reinterpret.i64(
        mod.i64.shl(
            mod.i64.extend_s.i32(mod.i32.add(nExpr, mod.i32.const(1023))),
            mod.i64.const(52, 0),
        ),
    );
}

/**
 * float_exp(x: f64) -> f64
 * Zero-import, zero-allocation pure-WASM IEEE-754 natural exponential (`e^x`).
 * Handles NaN, ±Infinity, ±0.0, overflow (`> 709.7827...`), underflow (`<= -745.1332...`),
 * and exact subnormal/near-DBL_MAX two-step `2^k` scaling within `<= 1 ULP` of `Math.exp`.
 */
export function generateFloatExp(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;
    const x = 0;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 1 + (locals.push(t) - 1);

    const res = alloc(f64);
    const kf = alloc(f64);
    const k = alloc(i32);
    const hi = alloc(f64);
    const lo = alloc(f64);
    const r = alloc(f64);
    const t = alloc(f64);
    const c = alloc(f64);
    const y = alloc(f64);

    const g = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, f64);
    const gi = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i32);

    const body = mod.block(null, [
        mod.block("__fexp_done", [
            // NaN -> NaN
            mod.if(
                mod.f64.ne(g(x), g(x)),
                mod.block(null, [
                    mod.local.set(res, g(x)),
                    mod.br("__fexp_done"),
                ], binaryen.none),
            ),
            // ±0.0 -> 1.0
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(0.0)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(1.0)),
                    mod.br("__fexp_done"),
                ], binaryen.none),
            ),
            // x > ln(DBL_MAX) (includes +Inf) -> +Inf
            mod.if(
                mod.f64.gt(g(x), mod.f64.const(F64_EXP_OVF)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(Infinity)),
                    mod.br("__fexp_done"),
                ], binaryen.none),
            ),
            // x <= ln(2^-1075) (includes -Inf) -> 0.0
            mod.if(
                mod.f64.le(g(x), mod.f64.const(F64_EXP_UNF)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(0.0)),
                    mod.br("__fexp_done"),
                ], binaryen.none),
            ),
            // Range reduction: k = nearest(x / ln(2)), Cody-Waite split
            mod.local.set(kf, mod.f64.nearest(mod.f64.mul(g(x), mod.f64.const(F64_INV_LN2)))),
            mod.local.set(k, mod.i32.trunc_s_sat.f64(g(kf))),
            mod.local.set(hi, mod.f64.sub(g(x), mod.f64.mul(g(kf), mod.f64.const(F64_LN2_CODY_HI)))),
            mod.local.set(lo, mod.f64.mul(g(kf), mod.f64.const(F64_LN2_CODY_LO))),
            mod.local.set(r, mod.f64.sub(g(hi), g(lo))),
            // FDLIBM rational minimax on |r| <= ln(2)/2
            mod.local.set(t, mod.f64.mul(g(r), g(r))),
            mod.local.set(
                c,
                mod.f64.sub(
                    g(r),
                    mod.f64.mul(
                        g(t),
                        mod.f64.add(
                            mod.f64.const(EXP_P1),
                            mod.f64.mul(
                                g(t),
                                mod.f64.add(
                                    mod.f64.const(EXP_P2),
                                    mod.f64.mul(
                                        g(t),
                                        mod.f64.add(
                                            mod.f64.const(EXP_P3),
                                            mod.f64.mul(
                                                g(t),
                                                mod.f64.add(
                                                    mod.f64.const(EXP_P4),
                                                    mod.f64.mul(g(t), mod.f64.const(EXP_P5)),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
            mod.local.set(
                y,
                mod.f64.sub(
                    mod.f64.const(1.0),
                    mod.f64.sub(
                        mod.f64.sub(
                            g(lo),
                            mod.f64.div(mod.f64.mul(g(r), g(c)), mod.f64.sub(mod.f64.const(2.0), g(c))),
                        ),
                        g(hi),
                    ),
                ),
            ),
            // Scale y by 2^k (two-step scaling for k > 1023 or k < -1022)
            mod.if(
                mod.i32.gt_s(gi(k), mod.i32.const(1023)),
                mod.local.set(
                    res,
                    mod.f64.mul(
                        mod.f64.mul(g(y), emitPow2F64(mod, mod.i32.const(512))),
                        emitPow2F64(mod, mod.i32.sub(gi(k), mod.i32.const(512))),
                    ),
                ),
                mod.if(
                    mod.i32.lt_s(gi(k), mod.i32.const(-1022)),
                    mod.local.set(
                        res,
                        mod.f64.mul(
                            mod.f64.mul(g(y), emitPow2F64(mod, mod.i32.const(-512))),
                            emitPow2F64(mod, mod.i32.add(gi(k), mod.i32.const(512))),
                        ),
                    ),
                    mod.local.set(res, mod.f64.mul(g(y), emitPow2F64(mod, gi(k)))),
                ),
            ),
        ], binaryen.none),
        g(res),
    ], f64);

    mod.addFunction("float_exp", binaryen.createType([f64]), f64, locals, body);
}

/**
 * float_log(x: f64) -> f64
 * Zero-import, zero-allocation pure-WASM IEEE-754 natural logarithm (`ln(x)`).
 * Handles NaN, negatives (`-> NaN`), ±0.0 (`-> -Inf`), 1.0 (`-> 0.0`), +Inf (`-> +Inf`),
 * and subnormal inputs down to `2^-1074` within `<= 1 ULP` of `Math.log`.
 */
export function generateFloatLog(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;
    const x = 0;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 1 + (locals.push(t) - 1);

    const res = alloc(f64);
    const mx = alloc(f64);
    const bits = alloc(i64);
    const expBits = alloc(i32);
    const e = alloc(i32);
    const m = alloc(f64);
    const f = alloc(f64);
    const hfsq = alloc(f64);
    const s = alloc(f64);
    const z = alloc(f64);
    const w = alloc(f64);
    const poly = alloc(f64);
    const ef = alloc(f64);

    const g = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, f64);
    const gi = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i32);
    const gl = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i64);

    const body = mod.block(null, [
        mod.block("__flog_done", [
            // NaN or negative -> NaN
            mod.if(
                mod.i32.or(mod.f64.ne(g(x), g(x)), mod.f64.lt(g(x), mod.f64.const(0.0))),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(NaN)),
                    mod.br("__flog_done"),
                ], binaryen.none),
            ),
            // ±0.0 -> -Inf
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(0.0)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(-Infinity)),
                    mod.br("__flog_done"),
                ], binaryen.none),
            ),
            // +Inf -> +Inf
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(Infinity)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(Infinity)),
                    mod.br("__flog_done"),
                ], binaryen.none),
            ),
            // 1.0 -> +0.0
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(1.0)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(0.0)),
                    mod.br("__flog_done"),
                ], binaryen.none),
            ),
            // Normalize subnormals and extract exponent e and mantissa m in [1, 2)
            mod.local.set(mx, g(x)),
            mod.local.set(bits, mod.i64.reinterpret.f64(g(mx))),
            mod.local.set(expBits, mod.i32.wrap.i64(mod.i64.shr_u(gl(bits), mod.i64.const(52, 0)))),
            mod.if(
                mod.i32.eqz(gi(expBits)),
                mod.block(null, [
                    mod.local.set(mx, mod.f64.mul(g(mx), mod.f64.const(F64_TWO_POW_54))),
                    mod.local.set(bits, mod.i64.reinterpret.f64(g(mx))),
                    mod.local.set(
                        e,
                        mod.i32.sub(
                            mod.i32.wrap.i64(mod.i64.shr_u(gl(bits), mod.i64.const(52, 0))),
                            mod.i32.const(1077),
                        ),
                    ),
                ], binaryen.none),
                mod.local.set(e, mod.i32.sub(gi(expBits), mod.i32.const(1023))),
            ),
            mod.local.set(
                m,
                mod.f64.reinterpret.i64(
                    mod.i64.or(
                        mod.i64.and(gl(bits), i64ConstBig(mod, 0x000fffffffffffffn)),
                        i64ConstBig(mod, 0x3ff0000000000000n),
                    ),
                ),
            ),
            // Center mantissa into [sqrt(0.5), sqrt(2)]
            mod.if(
                mod.f64.gt(g(m), mod.f64.const(F64_SQRT2)),
                mod.block(null, [
                    mod.local.set(m, mod.f64.mul(g(m), mod.f64.const(0.5))),
                    mod.local.set(e, mod.i32.add(gi(e), mod.i32.const(1))),
                ], binaryen.none),
            ),
            // FDLIBM polynomial for ln(1 + f)
            mod.local.set(f, mod.f64.sub(g(m), mod.f64.const(1.0))),
            mod.local.set(hfsq, mod.f64.mul(mod.f64.const(0.5), mod.f64.mul(g(f), g(f)))),
            mod.local.set(s, mod.f64.div(g(f), mod.f64.add(mod.f64.const(2.0), g(f)))),
            mod.local.set(z, mod.f64.mul(g(s), g(s))),
            mod.local.set(w, mod.f64.mul(g(z), g(z))),
            mod.local.set(
                poly,
                mod.f64.add(
                    mod.f64.mul(
                        g(z),
                        mod.f64.add(
                            mod.f64.const(LOG_L1),
                            mod.f64.mul(
                                g(w),
                                mod.f64.add(
                                    mod.f64.const(LOG_L3),
                                    mod.f64.mul(
                                        g(w),
                                        mod.f64.add(
                                            mod.f64.const(LOG_L5),
                                            mod.f64.mul(g(w), mod.f64.const(LOG_L7)),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                    mod.f64.mul(
                        g(w),
                        mod.f64.add(
                            mod.f64.const(LOG_L2),
                            mod.f64.mul(
                                g(w),
                                mod.f64.add(
                                    mod.f64.const(LOG_L4),
                                    mod.f64.mul(g(w), mod.f64.const(LOG_L6)),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
            mod.local.set(ef, mod.f64.convert_s.i32(gi(e))),
            mod.local.set(
                res,
                mod.f64.sub(
                    mod.f64.mul(g(ef), mod.f64.const(F64_LN2_CODY_HI)),
                    mod.f64.sub(
                        mod.f64.sub(
                            g(hfsq),
                            mod.f64.add(
                                mod.f64.mul(g(ef), mod.f64.const(F64_LN2_CODY_LO)),
                                mod.f64.mul(g(s), mod.f64.add(g(hfsq), g(poly))),
                            ),
                        ),
                        g(f),
                    ),
                ),
            ),
        ], binaryen.none),
        g(res),
    ], f64);

    mod.addFunction("float_log", binaryen.createType([f64]), f64, locals, body);
}

/**
 * float_pow(base: f64, exponent: f64) -> f64
 * Self-contained, zero-import, zero-allocation pure-WASM IEEE-754 exponentiation (`base^exponent`).
 * Matches ECMAScript `Math.pow(x, y)` on all IEEE-754 special cases (NaN, ±0.0, ±1.0, ±Inf,
 * negative base with odd/even/non-integer exponents), and uses double-double `exp(y * ln(|x|))`
 * with Dekker/Veltkamp `TwoProd` + Knuth `TwoSum` for general exponents within `<= 2 ULP` of `Math.pow`.
 */
export function generateFloatPow(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;
    const x = 0;
    const y = 1;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 2 + (locals.push(t) - 1);

    const res = alloc(f64);
    const ax = alloc(f64);
    const ay = alloc(f64);
    const yIsInt = alloc(i32);
    const yIsOddInt = alloc(i32);
    const negRes = alloc(i32);

    // Double-double scratch locals for inline TwoSum & TwoProd
    const aTmp = alloc(f64);
    const bTmp = alloc(f64);
    const tsS = alloc(f64);
    const tsBb = alloc(f64);
    const tpP = alloc(f64);
    const tpCa = alloc(f64);
    const tpAHi = alloc(f64);
    const tpALo = alloc(f64);
    const tpCb = alloc(f64);
    const tpBHi = alloc(f64);
    const tpBLo = alloc(f64);
    const splitC = alloc(f64);

    // Log-exp working locals
    const pH = alloc(f64);
    const pL = alloc(f64);

    const mx = alloc(f64);
    const bits = alloc(i64);
    const expBits = alloc(i32);
    const e = alloc(i32);
    const m = alloc(f64);
    const f = alloc(f64);
    const vHi = alloc(f64);
    const vLo = alloc(f64);
    const sHi = alloc(f64);
    const sLo = alloc(f64);
    const zH = alloc(f64);
    const zL = alloc(f64);
    const s3H = alloc(f64);
    const s3L = alloc(f64);
    const t3H = alloc(f64);
    const t3L = alloc(f64);
    const polyRest = alloc(f64);
    const lmH = alloc(f64);
    const lmL = alloc(f64);
    const elH = alloc(f64);
    const elL = alloc(f64);
    const logH = alloc(f64);
    const logL = alloc(f64);
    const wH = alloc(f64);
    const wL = alloc(f64);
    const ef = alloc(f64);
    const kf = alloc(f64);
    const k = alloc(i32);
    const hi = alloc(f64);
    const lo = alloc(f64);
    const r = alloc(f64);
    const t = alloc(f64);
    const c = alloc(f64);
    const ey = alloc(f64);

    const g = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, f64);
    const gi = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i32);
    const gl = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i64);

    /** Inline Knuth TwoSum: `(dstHi, dstLo) = a + b` exact to 106 bits. */
    const emitTwoSum = (
        dstHi: number,
        dstLo: number,
        aExpr: binaryen.ExpressionRef,
        bExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(aTmp, aExpr),
            mod.local.set(bTmp, bExpr),
            mod.local.set(tsS, mod.f64.add(g(aTmp), g(bTmp))),
            mod.local.set(tsBb, mod.f64.sub(g(tsS), g(aTmp))),
            mod.local.set(dstHi, g(tsS)),
            mod.local.set(
                dstLo,
                mod.f64.add(
                    mod.f64.sub(g(aTmp), mod.f64.sub(g(tsS), g(tsBb))),
                    mod.f64.sub(g(bTmp), g(tsBb)),
                ),
            ),
        ], binaryen.none);

    /** Inline Dekker/Veltkamp TwoProd: `(dstHi, dstLo) = a * b` exact to 106 bits (no FMA). */
    const emitTwoProd = (
        dstHi: number,
        dstLo: number,
        aExpr: binaryen.ExpressionRef,
        bExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(aTmp, aExpr),
            mod.local.set(bTmp, bExpr),
            mod.local.set(tpP, mod.f64.mul(g(aTmp), g(bTmp))),
            mod.local.set(tpCa, mod.f64.mul(g(splitC), g(aTmp))),
            mod.local.set(tpAHi, mod.f64.sub(g(tpCa), mod.f64.sub(g(tpCa), g(aTmp)))),
            mod.local.set(tpALo, mod.f64.sub(g(aTmp), g(tpAHi))),
            mod.local.set(tpCb, mod.f64.mul(g(splitC), g(bTmp))),
            mod.local.set(tpBHi, mod.f64.sub(g(tpCb), mod.f64.sub(g(tpCb), g(bTmp)))),
            mod.local.set(tpBLo, mod.f64.sub(g(bTmp), g(tpBHi))),
            mod.local.set(dstHi, g(tpP)),
            mod.local.set(
                dstLo,
                mod.f64.add(
                    mod.f64.add(
                        mod.f64.add(
                            mod.f64.sub(mod.f64.mul(g(tpAHi), g(tpBHi)), g(tpP)),
                            mod.f64.mul(g(tpAHi), g(tpBLo)),
                        ),
                        mod.f64.mul(g(tpALo), g(tpBHi)),
                    ),
                    mod.f64.mul(g(tpALo), g(tpBLo)),
                ),
            ),
        ], binaryen.none);

    /** Inline Dekker/Veltkamp TwoSquare: `(dstHi, dstLo) = a * a` with a single split. */
    const emitTwoSquare = (
        dstHi: number,
        dstLo: number,
        aExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(aTmp, aExpr),
            mod.local.set(tpP, mod.f64.mul(g(aTmp), g(aTmp))),
            mod.local.set(tpCa, mod.f64.mul(g(splitC), g(aTmp))),
            mod.local.set(tpAHi, mod.f64.sub(g(tpCa), mod.f64.sub(g(tpCa), g(aTmp)))),
            mod.local.set(tpALo, mod.f64.sub(g(aTmp), g(tpAHi))),
            mod.local.set(dstHi, g(tpP)),
            mod.local.set(
                dstLo,
                mod.f64.add(
                    mod.f64.add(
                        mod.f64.sub(mod.f64.mul(g(tpAHi), g(tpAHi)), g(tpP)),
                        mod.f64.mul(mod.f64.const(2.0), mod.f64.mul(g(tpAHi), g(tpALo))),
                    ),
                    mod.f64.mul(g(tpALo), g(tpALo)),
                ),
            ),
        ], binaryen.none);

    /** Apply `negRes` sign flip to `res` and exit `__fpow_done`. */
    const emitSignedReturn = (magExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(
                res,
                mod.if(gi(negRes), mod.f64.neg(magExpr), magExpr),
            ),
            mod.br("__fpow_done"),
        ], binaryen.none);

    // Horner polynomial for 2 * s * z^2 * (1/5 + z/7 + ... + z^9/23)
    const polyTailCoeffs = [
        1 / 5, 1 / 7, 1 / 9, 1 / 11, 1 / 13, 1 / 15, 1 / 17, 1 / 19, 1 / 21, 1 / 23,
    ];
    let polyHorner: binaryen.ExpressionRef = mod.f64.const(polyTailCoeffs[polyTailCoeffs.length - 1]!);
    for (let idx = polyTailCoeffs.length - 2; idx >= 0; idx--) {
        polyHorner = mod.f64.add(mod.f64.const(polyTailCoeffs[idx]!), mod.f64.mul(g(zH), polyHorner));
    }

    const body = mod.block(null, [
        mod.block("__fpow_done", [
            // 1. y == ±0.0 -> 1.0 (even when x is NaN)
            mod.if(
                mod.f64.eq(g(y), mod.f64.const(0.0)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(1.0)),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 2. NaN in either operand -> NaN
            mod.if(
                mod.i32.or(mod.f64.ne(g(x), g(x)), mod.f64.ne(g(y), g(y))),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(NaN)),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            mod.local.set(ax, mod.f64.abs(g(x))),
            mod.local.set(ay, mod.f64.abs(g(y))),
            // 3. y == +Infinity
            mod.if(
                mod.f64.eq(g(y), mod.f64.const(Infinity)),
                mod.block(null, [
                    mod.local.set(
                        res,
                        mod.if(
                            mod.f64.gt(g(ax), mod.f64.const(1.0)),
                            mod.f64.const(Infinity),
                            mod.if(
                                mod.f64.eq(g(ax), mod.f64.const(1.0)),
                                mod.f64.const(NaN),
                                mod.f64.const(0.0),
                            ),
                        ),
                    ),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 4. y == -Infinity
            mod.if(
                mod.f64.eq(g(y), mod.f64.const(-Infinity)),
                mod.block(null, [
                    mod.local.set(
                        res,
                        mod.if(
                            mod.f64.gt(g(ax), mod.f64.const(1.0)),
                            mod.f64.const(0.0),
                            mod.if(
                                mod.f64.eq(g(ax), mod.f64.const(1.0)),
                                mod.f64.const(NaN),
                                mod.f64.const(Infinity),
                            ),
                        ),
                    ),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 5. Classify finite non-zero y as integer / odd integer
            mod.local.set(yIsInt, mod.f64.eq(mod.f64.trunc(g(y)), g(y))),
            mod.local.set(
                yIsOddInt,
                mod.i32.and(
                    gi(yIsInt),
                    mod.i32.and(
                        mod.f64.lt(g(ay), mod.f64.const(F64_TWO_POW_53)),
                        mod.i64.ne(
                            mod.i64.and(mod.i64.trunc_s_sat.f64(g(y)), mod.i64.const(1, 0)),
                            mod.i64.const(0, 0),
                        ),
                    ),
                ),
            ),
            // 6. x == +Infinity
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(Infinity)),
                mod.block(null, [
                    mod.local.set(
                        res,
                        mod.if(
                            mod.f64.gt(g(y), mod.f64.const(0.0)),
                            mod.f64.const(Infinity),
                            mod.f64.const(0.0),
                        ),
                    ),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 7. x == -Infinity
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(-Infinity)),
                mod.block(null, [
                    mod.local.set(
                        res,
                        mod.if(
                            mod.f64.gt(g(y), mod.f64.const(0.0)),
                            mod.if(gi(yIsOddInt), mod.f64.const(-Infinity), mod.f64.const(Infinity)),
                            mod.if(gi(yIsOddInt), mod.f64.neg(mod.f64.const(0.0)), mod.f64.const(0.0)),
                        ),
                    ),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 8. x == ±0.0
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(0.0)),
                mod.block(null, [
                    mod.local.set(
                        negRes,
                        mod.i32.and(
                            mod.i64.lt_s(mod.i64.reinterpret.f64(g(x)), mod.i64.const(0, 0)),
                            gi(yIsOddInt),
                        ),
                    ),
                    mod.local.set(
                        res,
                        mod.if(
                            mod.f64.gt(g(y), mod.f64.const(0.0)),
                            mod.if(gi(negRes), mod.f64.neg(mod.f64.const(0.0)), mod.f64.const(0.0)),
                            mod.if(gi(negRes), mod.f64.const(-Infinity), mod.f64.const(Infinity)),
                        ),
                    ),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 9. x == 1.0 -> 1.0; x == -1.0 -> ±1.0 (int y) or NaN
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(1.0)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.const(1.0)),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            mod.if(
                mod.f64.eq(g(x), mod.f64.const(-1.0)),
                mod.block(null, [
                    mod.local.set(
                        res,
                        mod.if(
                            gi(yIsInt),
                            mod.if(gi(yIsOddInt), mod.f64.const(-1.0), mod.f64.const(1.0)),
                            mod.f64.const(NaN),
                        ),
                    ),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 10. Fast exact shortcuts: y == 1.0, y == 2.0, y == 0.5 (for x > 0)
            mod.if(
                mod.f64.eq(g(y), mod.f64.const(1.0)),
                mod.block(null, [
                    mod.local.set(res, g(x)),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            mod.if(
                mod.f64.eq(g(y), mod.f64.const(2.0)),
                mod.block(null, [
                    mod.local.set(res, mod.f64.mul(g(x), g(x))),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            mod.if(
                mod.i32.and(mod.f64.eq(g(y), mod.f64.const(0.5)), mod.f64.gt(g(x), mod.f64.const(0.0))),
                mod.block(null, [
                    mod.local.set(res, mod.f64.sqrt(g(x))),
                    mod.br("__fpow_done"),
                ], binaryen.none),
            ),
            // 11. Negative base: non-integer exponent -> NaN, else record sign
            mod.local.set(negRes, mod.i32.const(0)),
            mod.if(
                mod.f64.lt(g(x), mod.f64.const(0.0)),
                mod.block(null, [
                    mod.if(
                        mod.i32.eqz(gi(yIsInt)),
                        mod.block(null, [
                            mod.local.set(res, mod.f64.const(NaN)),
                            mod.br("__fpow_done"),
                        ], binaryen.none),
                    ),
                    mod.local.set(negRes, gi(yIsOddInt)),
                ], binaryen.none),
            ),
            // 12. Huge |y| > 2^64 guard (|ln(ax)| >= 2^-53 => guaranteed overflow or underflow)
            mod.if(
                mod.f64.gt(g(ay), mod.f64.const(F64_TWO_POW_64)),
                emitSignedReturn(
                    mod.if(
                        mod.i32.eq(
                            mod.f64.gt(g(ax), mod.f64.const(1.0)),
                            mod.f64.gt(g(y), mod.f64.const(0.0)),
                        ),
                        mod.f64.const(Infinity),
                        mod.f64.const(0.0),
                    ),
                ),
            ),
            // 13. General extended-precision exp(y * ln(ax))
            mod.local.set(splitC, mod.f64.const(F64_VELTKAMP_SPLIT)),
            mod.local.set(mx, g(ax)),
            mod.local.set(bits, mod.i64.reinterpret.f64(g(mx))),
            mod.local.set(expBits, mod.i32.wrap.i64(mod.i64.shr_u(gl(bits), mod.i64.const(52, 0)))),
            mod.if(
                mod.i32.eqz(gi(expBits)),
                mod.block(null, [
                    mod.local.set(mx, mod.f64.mul(g(mx), mod.f64.const(F64_TWO_POW_54))),
                    mod.local.set(bits, mod.i64.reinterpret.f64(g(mx))),
                    mod.local.set(
                        e,
                        mod.i32.sub(
                            mod.i32.wrap.i64(mod.i64.shr_u(gl(bits), mod.i64.const(52, 0))),
                            mod.i32.const(1077),
                        ),
                    ),
                ], binaryen.none),
                mod.local.set(e, mod.i32.sub(gi(expBits), mod.i32.const(1023))),
            ),
            mod.local.set(
                m,
                mod.f64.reinterpret.i64(
                    mod.i64.or(
                        mod.i64.and(gl(bits), i64ConstBig(mod, 0x000fffffffffffffn)),
                        i64ConstBig(mod, 0x3ff0000000000000n),
                    ),
                ),
            ),
            mod.if(
                mod.f64.gt(g(m), mod.f64.const(F64_SQRT2)),
                mod.block(null, [
                    mod.local.set(m, mod.f64.mul(g(m), mod.f64.const(0.5))),
                    mod.local.set(e, mod.i32.add(gi(e), mod.i32.const(1))),
                ], binaryen.none),
            ),
            // Double-double s = (m - 1) / (m + 1)
            mod.local.set(f, mod.f64.sub(g(m), mod.f64.const(1.0))),
            emitTwoSum(vHi, vLo, mod.f64.const(1.0), g(m)),
            mod.local.set(sHi, mod.f64.div(g(f), g(vHi))),
            emitTwoProd(pH, pL, g(sHi), g(vHi)),
            mod.local.set(
                sLo,
                mod.f64.div(
                    mod.f64.sub(
                        mod.f64.sub(mod.f64.sub(g(f), g(pH)), g(pL)),
                        mod.f64.mul(g(sHi), g(vLo)),
                    ),
                    g(vHi),
                ),
            ),
            // z = s^2 (double-double)
            emitTwoSquare(zH, zL, g(sHi)),
            mod.local.set(zL, mod.f64.add(g(zL), mod.f64.mul(mod.f64.const(2.0), mod.f64.mul(g(sHi), g(sLo))))),
            // s^3 = s * z (double-double)
            emitTwoProd(s3H, s3L, g(sHi), g(zH)),
            mod.local.set(
                s3L,
                mod.f64.add(mod.f64.add(g(s3L), mod.f64.mul(g(sHi), g(zL))), mod.f64.mul(g(sLo), g(zH))),
            ),
            // t3 = (2/3) * s^3 (double-double)
            emitTwoProd(t3H, t3L, mod.f64.const(F64_C2_3_HI), g(s3H)),
            mod.local.set(
                t3L,
                mod.f64.add(
                    mod.f64.add(g(t3L), mod.f64.mul(mod.f64.const(F64_C2_3_HI), g(s3L))),
                    mod.f64.mul(mod.f64.const(F64_C2_3_LO), g(s3H)),
                ),
            ),
            // Remaining odd series terms 2 * s * z^2 * (1/5 + ... + z^10/25)
            mod.local.set(
                polyRest,
                mod.f64.mul(
                    mod.f64.mul(mod.f64.mul(mod.f64.const(2.0), g(sHi)), mod.f64.mul(g(zH), g(zH))),
                    polyHorner,
                ),
            ),
            // ln(m) = (2*sHi, 2*sLo) + (t3H, t3L + polyRest)
            emitTwoSum(lmH, lmL, mod.f64.mul(mod.f64.const(2.0), g(sHi)), g(t3H)),
            emitTwoSum(
                lmH,
                lmL,
                g(lmH),
                mod.f64.add(
                    mod.f64.add(g(lmL), mod.f64.mul(mod.f64.const(2.0), g(sLo))),
                    mod.f64.add(g(t3L), g(polyRest)),
                ),
            ),
            // Add e * ln(2) in double-double precision
            mod.local.set(ef, mod.f64.convert_s.i32(gi(e))),
            emitTwoProd(elH, elL, g(ef), mod.f64.const(F64_LN2_FULL_HI)),
            mod.local.set(elL, mod.f64.add(g(elL), mod.f64.mul(g(ef), mod.f64.const(F64_LN2_FULL_LO)))),
            emitTwoSum(logH, logL, g(elH), g(lmH)),
            emitTwoSum(logH, logL, g(logH), mod.f64.add(g(logL), mod.f64.add(g(elL), g(lmL)))),
            // Multiply y * (logH + logL) -> (wH, wL)
            emitTwoProd(wH, wL, g(y), g(logH)),
            emitTwoSum(wH, wL, g(wH), mod.f64.add(g(wL), mod.f64.mul(g(y), g(logL)))),
            // Overflow / underflow check on wH
            mod.if(
                mod.f64.gt(g(wH), mod.f64.const(F64_EXP_OVF)),
                emitSignedReturn(mod.f64.const(Infinity)),
            ),
            mod.if(
                mod.f64.lt(g(wH), mod.f64.const(F64_EXP_UNF)),
                emitSignedReturn(mod.f64.const(0.0)),
            ),
            // exp(wH + wL) using FDLIBM rational minimax + two-step 2^k scaling
            mod.local.set(kf, mod.f64.nearest(mod.f64.mul(g(wH), mod.f64.const(F64_INV_LN2)))),
            mod.local.set(k, mod.i32.trunc_s_sat.f64(g(kf))),
            mod.local.set(hi, mod.f64.sub(g(wH), mod.f64.mul(g(kf), mod.f64.const(F64_LN2_CODY_HI)))),
            mod.local.set(lo, mod.f64.sub(mod.f64.mul(g(kf), mod.f64.const(F64_LN2_CODY_LO)), g(wL))),
            mod.local.set(r, mod.f64.sub(g(hi), g(lo))),
            mod.local.set(t, mod.f64.mul(g(r), g(r))),
            mod.local.set(
                c,
                mod.f64.sub(
                    g(r),
                    mod.f64.mul(
                        g(t),
                        mod.f64.add(
                            mod.f64.const(EXP_P1),
                            mod.f64.mul(
                                g(t),
                                mod.f64.add(
                                    mod.f64.const(EXP_P2),
                                    mod.f64.mul(
                                        g(t),
                                        mod.f64.add(
                                            mod.f64.const(EXP_P3),
                                            mod.f64.mul(
                                                g(t),
                                                mod.f64.add(
                                                    mod.f64.const(EXP_P4),
                                                    mod.f64.mul(g(t), mod.f64.const(EXP_P5)),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
            mod.local.set(
                ey,
                mod.f64.sub(
                    mod.f64.const(1.0),
                    mod.f64.sub(
                        mod.f64.sub(
                            g(lo),
                            mod.f64.div(mod.f64.mul(g(r), g(c)), mod.f64.sub(mod.f64.const(2.0), g(c))),
                        ),
                        g(hi),
                    ),
                ),
            ),
            mod.if(
                mod.i32.gt_s(gi(k), mod.i32.const(1023)),
                mod.local.set(
                    res,
                    mod.f64.mul(
                        mod.f64.mul(g(ey), emitPow2F64(mod, mod.i32.const(512))),
                        emitPow2F64(mod, mod.i32.sub(gi(k), mod.i32.const(512))),
                    ),
                ),
                mod.if(
                    mod.i32.lt_s(gi(k), mod.i32.const(-1022)),
                    mod.local.set(
                        res,
                        mod.f64.mul(
                            mod.f64.mul(g(ey), emitPow2F64(mod, mod.i32.const(-512))),
                            emitPow2F64(mod, mod.i32.add(gi(k), mod.i32.const(512))),
                        ),
                    ),
                    mod.local.set(res, mod.f64.mul(g(ey), emitPow2F64(mod, gi(k)))),
                ),
            ),
            mod.if(gi(negRes), mod.local.set(res, mod.f64.neg(g(res)))),
        ], binaryen.none),
        g(res),
    ], f64);

    mod.addFunction("float_pow", binaryen.createType([f64, f64]), f64, locals, body);
}

/**
 * Emit a compact branchless 4-byte `i32` SWAR test returning `0` iff all 4 packed bytes
 * in `wIdx` belong to `[A-Za-z0-9]` (covering 62/64 = 96.9% of RFC 4648 Base64 data bytes).
 *
 * For any byte `0 <= b <= 127` and range `[lo, hi]` with `lo <= hi <= 127`:
 * `A = b + (128 - lo) > B = b + (127 - hi)`, so bit 7 of `A ^ B` is 1 iff `lo <= b <= hi`.
 */
function emitSwarBadAlnumI32(
    mod: binaryen.Module,
    wIdx: number,
    wLowIdx: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const gi = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i32);
    const M80 = -2139062144; // 0x80808080 as signed i32

    const validAlpha = mod.i32.xor(
        mod.i32.add(gi(wLowIdx), mod.i32.const(0x1f1f1f1f)),
        mod.i32.add(gi(wLowIdx), mod.i32.const(0x05050505)),
    );
    const validDigit = mod.i32.xor(
        mod.i32.add(gi(wIdx), mod.i32.const(0x50505050)),
        mod.i32.add(gi(wIdx), mod.i32.const(0x46464646)),
    );

    return mod.i32.and(
        mod.i32.or(
            gi(wIdx),
            mod.i32.xor(mod.i32.or(validAlpha, validDigit), mod.i32.const(-1)),
        ),
        mod.i32.const(M80),
    );
}

/**
 * Emit a branchless 8-byte `i64` SWAR test returning `0n` iff all 8 packed bytes
 * in `wIdx` belong to the RFC 4648 Base64 data alphabet `[A-Za-z0-9+/]`.
 *
 * Uses non-carrying bytewise XOR-range tests valid whenever all high bits are 0:
 *   - `[A-Za-z]`: `wLow = w | 0x20..20`, `(wLow + 0x1f..1f) ^ (wLow + 0x05..05)` bit 7 = 1
 *   - `[0-9]`:    `(w + 0x50..50) ^ (w + 0x46..46)` bit 7 = 1
 *   - `'+'|'/'`:  `wPs = w | 0x04..04`, `(wPs + 0x51..51) ^ (wPs + 0x50..50)` bit 7 = 1
 * Combining with `(w | ~valid) & 0x80..80` guarantees non-zero whenever any byte >= 0x80
 * (even if carries occurred) OR any ASCII byte is outside `[A-Za-z0-9+/]`.
 */
function emitSwarBadBase64I64(
    mod: binaryen.Module,
    wIdx: number,
    wLowIdx: number,
    wPsIdx: number,
): binaryen.ExpressionRef {
    const i64 = binaryen.i64;
    const gl = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i64);

    const validAlpha = mod.i64.xor(
        mod.i64.add(gl(wLowIdx), i64ConstBig(mod, 0x1f1f1f1f1f1f1f1fn)),
        mod.i64.add(gl(wLowIdx), i64ConstBig(mod, 0x0505050505050505n)),
    );
    const validDigit = mod.i64.xor(
        mod.i64.add(gl(wIdx), i64ConstBig(mod, 0x5050505050505050n)),
        mod.i64.add(gl(wIdx), i64ConstBig(mod, 0x4646464646464646n)),
    );
    const validPlusSlash = mod.i64.xor(
        mod.i64.add(gl(wPsIdx), i64ConstBig(mod, 0x5151515151515151n)),
        mod.i64.add(gl(wPsIdx), i64ConstBig(mod, 0x5050505050505050n)),
    );

    return mod.block(null, [
        mod.local.set(wLowIdx, mod.i64.or(gl(wIdx), i64ConstBig(mod, 0x2020202020202020n))),
        mod.local.set(wPsIdx, mod.i64.or(gl(wIdx), i64ConstBig(mod, 0x0404040404040404n))),
        mod.i64.and(
            mod.i64.or(
                gl(wIdx),
                mod.i64.xor(mod.i64.or(validAlpha, mod.i64.or(validDigit, validPlusSlash)), mod.i64.const(-1, -1)),
            ),
            i64ConstBig(mod, 0x8080808080808080n),
        ),
    ], i64);
}

/**
 * Branchless single-byte check for RFC 4648 Base64 data alphabet `[A-Za-z0-9+/]`.
 */
function emitIsB64DataByte(mod: binaryen.Module, chExpr: binaryen.ExpressionRef, tmpIdx: number): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const gi = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i32);
    return mod.block(null, [
        mod.local.set(tmpIdx, chExpr),
        mod.i32.or(
            mod.i32.le_u(mod.i32.sub(mod.i32.or(gi(tmpIdx), mod.i32.const(32)), mod.i32.const(97)), mod.i32.const(25)),
            mod.i32.or(
                mod.i32.le_u(mod.i32.sub(gi(tmpIdx), mod.i32.const(48)), mod.i32.const(9)),
                mod.i32.eq(mod.i32.or(gi(tmpIdx), mod.i32.const(4)), mod.i32.const(47)),
            ),
        ),
    ], i32);
}

/**
 * bytes_is_valid_base64(sPtr: i32) -> i32 (Bool)
 * Zero-import, zero-allocation pure-WASM RFC 4648 standard Base64 validator matching
 * `isSome(bytes_decode_base64(s))` identically on every input: uses a 4-byte SWAR
 * fast-path inside the main loop for clean `[A-Za-z0-9]` chunks, ignores ASCII whitespace
 * (` `, `\t`, `\n`, `\r`), validates trailing `=` / `==` padding alignment, and rejects
 * invalid characters, embedded padding, or `dataCount % 4 === 1`.
 */
export function generateBytesIsValidBase64(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const sPtr = 0;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 1 + (locals.push(t) - 1);

    const nonWs = alloc(i32);
    const ptr = alloc(i32);
    const end = alloc(i32);
    const padCount = alloc(i32);
    const valid = alloc(i32);
    const ch = alloc(i32);
    const w32 = alloc(i32);
    const wLow = alloc(i32);

    const gi = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i32);

    // Branchless check for RFC 4648 Base64 data alphabet [A-Za-z0-9+/]
    const isB64Data = (): binaryen.ExpressionRef =>
        mod.i32.or(
            mod.i32.le_u(mod.i32.sub(mod.i32.or(gi(ch), mod.i32.const(32)), mod.i32.const(97)), mod.i32.const(25)),
            mod.i32.or(
                mod.i32.le_u(mod.i32.sub(gi(ch), mod.i32.const(48)), mod.i32.const(9)),
                mod.i32.eq(mod.i32.or(gi(ch), mod.i32.const(4)), mod.i32.const(47)),
            ),
        );

    const body = mod.block(null, [
        mod.local.set(nonWs, mod.i32.load(0, 0, gi(sPtr))),
        mod.local.set(ptr, mod.i32.add(gi(sPtr), mod.i32.const(4))),
        mod.local.set(end, mod.i32.add(gi(ptr), gi(nonWs))),
        mod.block("__b64v_done", [
            mod.block("__b64v_loop_end", [
                mod.loop("__b64v_loop", mod.block(null, [
                    mod.br("__b64v_loop_end", mod.i32.ge_u(gi(ptr), gi(end))),
                    // 4-byte SWAR fast-path when no padding has been seen yet
                    mod.if(
                        mod.i32.and(
                            mod.i32.eqz(gi(padCount)),
                            mod.i32.le_u(mod.i32.add(gi(ptr), mod.i32.const(4)), gi(end)),
                        ),
                        mod.block(null, [
                            mod.local.set(w32, mod.i32.load(0, 0, gi(ptr))),
                            mod.local.set(wLow, mod.i32.or(gi(w32), mod.i32.const(0x20202020))),
                            mod.if(
                                mod.i32.eqz(emitSwarBadAlnumI32(mod, w32, wLow)),
                                mod.block(null, [
                                    mod.local.set(ptr, mod.i32.add(gi(ptr), mod.i32.const(4))),
                                    mod.br("__b64v_loop"),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                    ),
                    mod.local.set(ch, mod.i32.load8_u(0, 0, gi(ptr))),
                    mod.if(
                        isB64Data(),
                        mod.br("__b64v_done", gi(padCount)),
                        mod.if(
                            mod.i32.eq(gi(ch), mod.i32.const(61)), // '='
                            mod.block(null, [
                                mod.local.set(padCount, mod.i32.add(gi(padCount), mod.i32.const(1))),
                                mod.br("__b64v_done", mod.i32.gt_s(gi(padCount), mod.i32.const(2))),
                            ], binaryen.none),
                            mod.block(null, [
                                mod.local.set(w32, mod.i32.sub(gi(ch), mod.i32.const(9))),
                                mod.br(
                                    "__b64v_done",
                                    mod.i32.eqz(
                                        mod.i32.and(
                                            mod.i32.le_u(gi(w32), mod.i32.const(23)),
                                            mod.i32.and(mod.i32.shr_u(mod.i32.const(0x800013), gi(w32)), mod.i32.const(1)),
                                        ),
                                    ),
                                ),
                                mod.local.set(nonWs, mod.i32.sub(gi(nonWs), mod.i32.const(1))),
                            ], binaryen.none),
                        ),
                    ),
                    mod.local.set(ptr, mod.i32.add(gi(ptr), mod.i32.const(1))),
                    mod.br("__b64v_loop"),
                ], binaryen.none)),
            ], binaryen.none),
            // Validate dataCount % 4 !== 1 and padding alignment (nonWs = dataCount + padCount)
            mod.local.set(
                valid,
                mod.if(
                    gi(padCount),
                    mod.i32.eqz(mod.i32.and(gi(nonWs), mod.i32.const(3))),
                    mod.i32.ne(mod.i32.and(gi(nonWs), mod.i32.const(3)), mod.i32.const(1)),
                ),
            ),
        ], binaryen.none),
        gi(valid),
    ], i32);

    mod.addFunction("bytes_is_valid_base64", binaryen.createType([i32]), i32, locals, body);
}

/**
 * bytes_is_valid_base64_strict(sPtr: i32) -> i32 (Bool)
 * Zero-import, zero-allocation pure-WASM strict single-line RFC 4648 Base64 validator
 * matching `(s.length % 4 === 0) && /^[A-Za-z0-9+/]*={0,2}$/.test(s)` identically:
 * rejects all whitespace, non-multiple-of-4 lengths, embedded `=`, and `===`/`====`.
 * Uses an 8-byte `i64` SWAR hot loop over `[0 .. len - 4)` with a compact 4-byte tail
 * check and exact final-quantum padding validation.
 */
export function generateBytesIsValidBase64Strict(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const sPtr = 0;
    const locals: binaryen.Type[] = [];
    const alloc = (t: binaryen.Type): number => 1 + (locals.push(t) - 1);

    const inLen = alloc(i32);
    const ptr = alloc(i32);
    const bodyEnd = alloc(i32);
    const loop8End = alloc(i32);
    const res = alloc(i32);
    const w64 = alloc(i64);
    const w64Low = alloc(i64);
    const w64Ps = alloc(i64);
    const c2 = alloc(i32);
    const c3 = alloc(i32);
    const tmp = alloc(i32);

    const gi = (idx: number): binaryen.ExpressionRef => mod.local.get(idx, i32);

    const body = mod.block(null, [
        mod.local.set(inLen, mod.i32.load(0, 0, gi(sPtr))),
        mod.block("__b64s_done", [
            // Empty string is valid RFC 4648 base64
            mod.if(
                mod.i32.eqz(gi(inLen)),
                mod.block(null, [
                    mod.local.set(res, mod.i32.const(1)),
                    mod.br("__b64s_done"),
                ], binaryen.none),
            ),
            // Strict: length must be positive and a multiple of 4 (res defaults to 0)
            mod.br(
                "__b64s_done",
                mod.i32.or(
                    mod.i32.lt_s(gi(inLen), mod.i32.const(0)),
                    mod.i32.and(gi(inLen), mod.i32.const(3)),
                ),
            ),
            mod.local.set(ptr, mod.i32.add(gi(sPtr), mod.i32.const(4))),
            mod.local.set(bodyEnd, mod.i32.add(gi(ptr), mod.i32.sub(gi(inLen), mod.i32.const(4)))),
            // 8-byte i64 SWAR hot loop over [0 .. len - 4)
            mod.if(
                mod.i32.ge_u(mod.i32.sub(gi(bodyEnd), gi(ptr)), mod.i32.const(8)),
                mod.block(null, [
                    mod.local.set(loop8End, mod.i32.sub(gi(bodyEnd), mod.i32.const(8))),
                    mod.loop("__b64s_loop8", mod.block(null, [
                        mod.local.set(w64, mod.i64.load(0, 0, gi(ptr))),
                        mod.br(
                            "__b64s_done",
                            mod.i64.ne(emitSwarBadBase64I64(mod, w64, w64Low, w64Ps), mod.i64.const(0, 0)),
                        ),
                        mod.local.set(ptr, mod.i32.add(gi(ptr), mod.i32.const(8))),
                        mod.br("__b64s_loop8", mod.i32.le_u(gi(ptr), gi(loop8End))),
                    ], binaryen.none)),
                ], binaryen.none),
            ),
            // Optional 4-byte tail in body (when (len - 4) % 8 === 4)
            mod.if(
                mod.i32.lt_u(gi(ptr), gi(bodyEnd)),
                mod.loop("__b64s_tail", mod.block(null, [
                    mod.br("__b64s_done", mod.i32.eqz(emitIsB64DataByte(mod, mod.i32.load8_u(0, 0, gi(ptr)), tmp))),
                    mod.local.set(ptr, mod.i32.add(gi(ptr), mod.i32.const(1))),
                    mod.br("__b64s_tail", mod.i32.lt_u(gi(ptr), gi(bodyEnd))),
                ], binaryen.none)),
            ),
            // Final 4-byte quantum at bodyEnd: c0, c1 must be data; c2..c3 allow 0, 1, or 2 '='
            mod.br(
                "__b64s_done",
                mod.i32.eqz(
                    mod.i32.and(
                        emitIsB64DataByte(mod, mod.i32.load8_u(0, 0, gi(bodyEnd)), tmp),
                        emitIsB64DataByte(mod, mod.i32.load8_u(1, 0, gi(bodyEnd)), tmp),
                    ),
                ),
            ),
            mod.local.set(c2, mod.i32.load8_u(2, 0, gi(bodyEnd))),
            mod.local.set(c3, mod.i32.load8_u(3, 0, gi(bodyEnd))),
            mod.local.set(
                res,
                mod.if(
                    mod.i32.eq(gi(c2), mod.i32.const(61)),
                    mod.i32.eq(gi(c3), mod.i32.const(61)),
                    mod.i32.and(
                        emitIsB64DataByte(mod, gi(c2), tmp),
                        mod.i32.or(
                            mod.i32.eq(gi(c3), mod.i32.const(61)),
                            emitIsB64DataByte(mod, gi(c3), tmp),
                        ),
                    ),
                ),
            ),
        ], binaryen.none),
        gi(res),
    ], i32);

    mod.addFunction("bytes_is_valid_base64_strict", binaryen.createType([i32]), i32, locals, body);
}

/**
 * Registry of all WASM-native string runtime builtin generators exported by this module.
 * Useful for wiring into src/builtins/domains/* and Stage 2 extraction.
 */
export const WASM_NATIVE_STRING_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    string_length: generateStringLength,
    string_byte_length: generateStringByteLength,
    string_byte_at: generateStringByteAt,
    string_concat: generateStringConcat,
    substring: generateSubstring,
    intToString: generateIntToString,
    int64ToString: generateInt64ToString,
    boolToString: generateBoolToString,
    floatToString: generateFloatToString,
    string_charCodeAt: generateStringCharCodeAt,
    string_fromCharCode: generateStringFromCharCode,
    string_trim: generateStringTrim,
    toUpperCase: generateToUpperCase,
    toLowerCase: generateToLowerCase,
    string_startsWith: generateStringStartsWith,
    string_endsWith: generateStringEndsWith,
    string_contains: generateStringContains,
    string_indexOf: generateStringIndexOf,
    string_contains_ci: generateStringContainsCi,
    string_glob_match: generateStringGlobMatch,
    string_replace: generateStringReplace,
    string_compare_locale: generateStringCompareLocale,
    format_currency: generateFormatCurrency,
    string_split: generateStringSplit,
    uri_encode: generateUriEncode,
};

/**
 * Registry of all WASM-native math runtime builtin generators exported by this module.
 */
export const WASM_NATIVE_MATH_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    abs: generateMathAbs,
    min: generateMathMin,
    max: generateMathMax,
    pow: generateMathPow,
    sqrt: generateMathSqrt,
    floor: generateMathFloor,
    ceil: generateMathCeil,
    round: generateMathRound,
    floorFloat: generateFloorFloat,
    ceilFloat: generateCeilFloat,
    roundFloat: generateRoundFloat,
    float_exp: generateFloatExp,
    float_log: generateFloatLog,
    float_pow: generateFloatPow,
};

/**
 * Combined registry of all Round 2 WASM-native string & math builtin generators
 * (p2-4: 13 existing string/math builtins moved from host to WASM-native, plus
 * p2-8 #2: string_contains_ci and string_glob_match) for Stage 2 extraction.
 */
export const WASM_NATIVE_ROUND2_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    string_trim: generateStringTrim,
    toUpperCase: generateToUpperCase,
    toLowerCase: generateToLowerCase,
    string_startsWith: generateStringStartsWith,
    string_endsWith: generateStringEndsWith,
    string_contains: generateStringContains,
    string_indexOf: generateStringIndexOf,
    string_contains_ci: generateStringContainsCi,
    string_glob_match: generateStringGlobMatch,
    abs: generateMathAbs,
    min: generateMathMin,
    max: generateMathMax,
    floor: generateMathFloor,
    ceil: generateMathCeil,
    round: generateMathRound,
};

/**
 * Combined registry of all Round 3 WASM-native builtin generators (p3-5 & p3-8 b/c/d):
 * numeric casts, math/bitwise, string/formatting, pure-WASM datetime+timezone,
 * and persistent immutable Map<String, T> for Stage 2 integration.
 */
export const WASM_NATIVE_ROUND3_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    // Numeric casts
    intToFloat: generateIntToFloat,
    floatToInt: generateFloatToInt,
    intToInt64: generateIntToInt64,
    int64ToInt: generateInt64ToInt,
    int64ToFloat: generateInt64ToFloat,
    // Math & Bitwise
    sqrt: generateMathSqrt,
    pow: generateMathPow,
    bit_and: generateBitAnd,
    bit_or: generateBitOr,
    bit_xor: generateBitXor,
    bit_not: generateBitNot,
    bit_shl: generateBitShl,
    bit_shr: generateBitShr,
    bit_ushr: generateBitUshr,
    // String & Formatting
    int64ToString: generateInt64ToString,
    boolToString: generateBoolToString,
    floatToString: generateFloatToString,
    string_fromCharCode: generateStringFromCharCode,
    string_replace: generateStringReplace,
    string_compare_locale: generateStringCompareLocale,
    format_currency: generateFormatCurrency,
    // DateTime & Timezone
    diffMs: generateDiffMs,
    datetime_week_start: generateDatetimeWeekStart,
    datetime_utc_date: generateDatetimeUtcDate,
    datetime_format_short: generateDatetimeFormatShort,
    datetime_format_tz: generateDatetimeFormatTz,
    // Persistent Map
    map_new: generateMapNew,
    map_set: generateMapSet,
    map_get: generateMapGet,
    map_has: generateMapHas,
    map_size: generateMapSize,
    map_keys: generateMapKeys,
    map_delete: generateMapDelete,
    map_values: generateMapValues,
};

/**
 * Combined registry of all Round 4 WASM-native builtin generators (p4-3):
 * zero-import numeric string parsing (`stringToInt`, `stringToInt64`, `stringToFloat`),
 * saturating 64-bit float-to-int cast (`floatToInt64`), and 64-bit float rounding
 * (`roundFloat`, `floorFloat`, `ceilFloat`) for Stage 2 extraction.
 */
export const WASM_NATIVE_ROUND4_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    stringToInt: generateStringToInt,
    stringToInt64: generateStringToInt64,
    stringToFloat: generateStringToFloat,
    floatToInt64: generateFloatToInt64,
    roundFloat: generateRoundFloat,
    floorFloat: generateFloorFloat,
    ceilFloat: generateCeilFloat,
};

/**
 * Combined registry of all Round 5 WASM-native builtin generators (p5-3 & p5-7):
 * zero-import RFC 3339 / ISO-8601 date/timestamp parsing (`datetime_parse_iso`),
 * delimiter-based string splitting (`string_split`), RFC 3986 percent-encoding
 * (`uri_encode`), and pure-WASM cryptographic hashing/MAC (`sha256`, `md5`, `hmac`)
 * for Stage 2 extraction.
 */
export const WASM_NATIVE_ROUND5_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    datetime_parse_iso: generateDatetimeParseIso,
    string_split: generateStringSplit,
    uri_encode: generateUriEncode,
    sha256: generateSha256,
    md5: generateMd5,
    hmac: generateHmac,
};

/**
 * Combined registry of all Round 6 WASM-native builtin generators (p6-2):
 * zero-import RFC 2104 HMAC with hex-encoded binary key (`hmac_hex_key`)
 * for Stage 2 extraction.
 */
export const WASM_NATIVE_ROUND6_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["hmac_hex_key", generateHmacHexKey],
]);

/**
 * Shared internal WASM crypto helper generators (`__sha256_raw`, `__md5_raw`, `__hmac_core`)
 * for deduplicated Stage 0 & Stage 2 emission.
 */
export const WASM_NATIVE_CRYPTO_HELPERS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["__sha256_raw", generateSha256Raw],
    ["__md5_raw", generateMd5Raw],
    ["__hmac_core", generateHmacCore],
]);

/**
 * Transitive internal helper dependency map for each public crypto WASM builtin,
 * ordered so dependencies precede dependents during Stage 2 emission.
 */
export const WASM_NATIVE_CRYPTO_DEPS: ReadonlyMap<string, readonly string[]> = new Map([
    ["sha256", ["__sha256_raw"]],
    ["md5", ["__md5_raw"]],
    ["hmac", ["__sha256_raw", "__md5_raw", "__hmac_core"]],
    ["hmac_hex_key", ["__sha256_raw", "__md5_raw", "__hmac_core"]],
    ["sha256_bytes", ["__sha256_raw"]],
    ["hmac_bytes", ["__sha256_raw", "__md5_raw", "__hmac_core"]],
    ["hmac_bytes_raw", ["__sha256_raw", "__md5_raw"]],
    ["hmac_sha256_prepare", ["__sha256_compress"]],
    ["hmac_sha256_sign", ["__sha256_compress"]],
    ["hmac_sha256_sign_str", ["__sha256_compress"]],
]);

/**
 * Registry of zero-import pure-WASM `Bytes` primitive generators (`__alloc`-only,
 * Stage 2 auto-extractable) for `[len: i32][raw bytes...]` byte buffers.
 */
export const WASM_NATIVE_BYTES_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["bytes_length", generateBytesLength],
    ["bytes_from_string", generateBytesFromString],
    ["bytes_to_string", generateBytesToString],
    ["bytes_concat", generateBytesConcat],
    ["bytes_slice", generateBytesSlice],
]);

/**
 * Registered public pure-WASM `Bytes`-type builtins (non-colliding with
 * legacy Int-handle rope builtins) for Stage 2 auto-extraction.
 */
export const WASM_NATIVE_BYTES_PUBLIC_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["bytes_length", generateBytesLength],
    ["string_to_bytes", generateStringToBytes],
    ["bytes_to_string", generateBytesToString],
    ["bytes_append", generateBytesAppend],
    ["bytes_slice", generateBytesSlice],
]);

/**
 * Registry of Round 8 zero-import pure-WASM `Bytes` standard library generators
 * (`__alloc`-only or 0-alloc, Stage 2 auto-extractable).
 */
export const WASM_NATIVE_ROUND8_BYTES_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["bytes_empty", generateBytesEmpty],
    ["bytes_byte_at", generateBytesByteAt],
    ["bytes_from_array", generateBytesFromArray],
    ["bytes_to_array", generateBytesToArray],
    ["bytes_to_hex", generateBytesToHex],
    ["bytes_from_hex", generateBytesFromHex],
    ["bytes_encode_base64", generateBytesEncodeBase64],
    ["bytes_decode_base64", generateBytesDecodeBase64],
    ["bytes_read_u16_le", generateBytesReadU16Le],
    ["bytes_read_u32_le", generateBytesReadU32Le],
]);

/**
 * Registry of Round 8 zero-import pure-WASM binary crypto generators over `Bytes`
 * (reusing shared `__sha256_raw`, `__md5_raw`, and `__hmac_core` helpers).
 */
export const WASM_NATIVE_ROUND8_CRYPTO_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["sha256_bytes", generateSha256Bytes],
    ["hmac_bytes", generateHmacBytes],
    ["hmac_bytes_raw", generateHmacBytesRaw],
]);

/**
 * Registry of Round 9 zero-import pure-WASM `Bytes` binary integer reader generators
 * (5 `Option`-returning `__alloc`-only readers + 4 zero-allocation `*_at` fast-scan readers,
 * Stage 2 auto-extractable).
 */
export const WASM_NATIVE_ROUND9_BYTES_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["bytes_read_u32_le_i64", generateBytesReadU32LeI64],
    ["bytes_read_u16_be", generateBytesReadU16Be],
    ["bytes_read_u32_be_i64", generateBytesReadU32BeI64],
    ["bytes_read_u64_le", generateBytesReadU64Le],
    ["bytes_read_u64_be", generateBytesReadU64Be],
    ["bytes_u16_le_at", generateBytesU16LeAt],
    ["bytes_u32_le_at", generateBytesU32LeAt],
    ["bytes_u16_be_at", generateBytesU16BeAt],
    ["bytes_u32_be_at", generateBytesU32BeAt],
]);

/**
 * Registry of Round 15 zero-import, zero-allocation pure-WASM leaf builtin generators:
 * IEEE-754 `f64` math (`float_exp`, `float_log`, `float_pow`) and RFC 4648 Base64 validation
 * (`bytes_is_valid_base64`), Stage 2 single-body sentinel extractable with 0 calls.
 */
export const WASM_NATIVE_ROUND15_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["float_exp", generateFloatExp],
    ["float_log", generateFloatLog],
    ["float_pow", generateFloatPow],
    ["bytes_is_valid_base64", generateBytesIsValidBase64],
]);

/**
 * Registry of Round 16 zero-import, zero-allocation pure-WASM leaf builtin generators:
 * O(1) UTF-8 byte length (`string_byte_length`) and strict single-line RFC 4648 Base64
 * validation (`bytes_is_valid_base64_strict`), Stage 2 single-body sentinel extractable
 * with 0 calls.
 */
export const WASM_NATIVE_ROUND16_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["string_byte_length", generateStringByteLength],
    ["bytes_is_valid_base64_strict", generateBytesIsValidBase64Strict],
]);

/**
 * Shared internal WASM crypto helper generators added in Round 19 (`__sha256_compress`)
 * for deduplicated Stage 0 & Stage 2 emission.
 */
export const WASM_NATIVE_ROUND19_CRYPTO_HELPERS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["__sha256_compress", generateSha256Compress],
]);

/**
 * Registry of Round 19 zero-import pure-WASM reusable HMAC-SHA256 key-state and
 * explicit memory-zeroing builtin generators (`hmac_sha256_prepare`, `hmac_sha256_sign`,
 * `bytes_zero`), Stage 2 sentinel extractable.
 */
export const WASM_NATIVE_ROUND19_CRYPTO_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["hmac_sha256_prepare", generateHmacSha256Prepare],
    ["hmac_sha256_sign", generateHmacSha256Sign],
    ["bytes_zero", generateBytesZero],
]);

/**
 * Registry of Round 20 zero-import, zero-allocation pure-WASM string leaf
 * builtin generators (`string_byte_at`), Stage 2 single-body sentinel
 * extractable with 0 calls.
 */
export const WASM_NATIVE_ROUND20_STRING_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["string_byte_at", generateStringByteAt],
]);

/**
 * Registry of Round 21 zero-import pure-WASM crypto/bytes builtin generators:
 * zero-copy UTF-8 string signing (`hmac_sha256_sign_str`) and constant-time
 * byte-buffer equality (`bytes_ct_eq`), Stage 2 sentinel extractable.
 */
export const WASM_NATIVE_ROUND21_CRYPTO_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map([
    ["hmac_sha256_sign_str", generateHmacSha256SignStr],
    ["bytes_ct_eq", generateBytesCtEq],
]);

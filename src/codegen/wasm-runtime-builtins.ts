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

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

/**
 * string_contains(hPtr: i32, nPtr: i32) -> i32 (Bool)
 * Exact UTF-8 byte substring search.
 */
export function generateStringContains(mod: binaryen.Module): void {
    // Params: hPtr=0, nPtr=1; Locals: hLen=2, nLen=3, limit=4, firstByte=5, i=6, j=7, found=8
    const hPtr = 0, nPtr = 1, hLen = 2, nLen = 3, limit = 4, firstByte = 5, i = 6, j = 7, found = 8;
    const i32 = binaryen.i32;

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
            mod.local.set(firstByte, mod.i32.load8_u(4, 0, mod.local.get(nPtr, i32))),
            mod.local.set(i, mod.i32.const(0)),
            mod.loop("__sc_outer", mod.block(null, [
                mod.if(
                    mod.i32.eq(
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(i, i32))),
                        mod.local.get(firstByte, i32),
                    ),
                    mod.block("__sc_mismatch", [
                        mod.local.set(j, mod.i32.const(1)),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32)),
                            mod.loop("__sc_inner", mod.block(null, [
                                mod.br(
                                    "__sc_mismatch",
                                    mod.i32.ne(
                                        mod.i32.load8_u(
                                            4, 0,
                                            mod.i32.add(
                                                mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(i, i32)),
                                                mod.local.get(j, i32),
                                            ),
                                        ),
                                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(nPtr, i32), mod.local.get(j, i32))),
                                    ),
                                ),
                                mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                                mod.br("__sc_inner", mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32))),
                            ], binaryen.none)),
                        ),
                        mod.local.set(found, mod.i32.const(1)),
                        mod.br("__sc_done"),
                    ], binaryen.none),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__sc_outer", mod.i32.le_s(mod.local.get(i, i32), mod.local.get(limit, i32))),
            ], binaryen.none)),
        ], binaryen.none),
        mod.local.get(found, i32),
    ], i32);

    mod.addFunction(
        "string_contains",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * string_indexOf(hPtr: i32, nPtr: i32) -> i32
 * Exact UTF-16 code-unit index matching JS String.prototype.indexOf
 * (-1 if not found, 0 if needle is empty).
 */
export function generateStringIndexOf(mod: binaryen.Module): void {
    // Params: hPtr=0, nPtr=1
    // Locals: hLen=2, nLen=3, limit=4, firstByte=5, i=6, j=7, matchByte=8, k=9, chars=10, b=11
    const hPtr = 0, nPtr = 1;
    const hLen = 2, nLen = 3, limit = 4, firstByte = 5, i = 6, j = 7, matchByte = 8, k = 9, chars = 10, b = 11;
    const i32 = binaryen.i32;
    const ASCII_MASK = -2139062144; // 0x80808080 as signed i32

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
        mod.local.set(firstByte, mod.i32.load8_u(4, 0, mod.local.get(nPtr, i32))),
        mod.local.set(i, mod.i32.const(0)),
        mod.loop("__sio_outer", mod.block(null, [
            mod.if(
                mod.i32.eq(
                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(i, i32))),
                    mod.local.get(firstByte, i32),
                ),
                mod.block("__sio_mismatch", [
                    mod.local.set(j, mod.i32.const(1)),
                    mod.if(
                        mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32)),
                        mod.loop("__sio_inner", mod.block(null, [
                            mod.br(
                                "__sio_mismatch",
                                mod.i32.ne(
                                    mod.i32.load8_u(
                                        4, 0,
                                        mod.i32.add(
                                            mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(i, i32)),
                                            mod.local.get(j, i32),
                                        ),
                                    ),
                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(nPtr, i32), mod.local.get(j, i32))),
                                ),
                            ),
                            mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                            mod.br("__sio_inner", mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32))),
                        ], binaryen.none)),
                    ),
                    mod.local.set(matchByte, mod.local.get(i, i32)),
                    mod.br("__sio_search_done"),
                ], binaryen.none),
            ),
            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
            mod.br("__sio_outer", mod.i32.le_s(mod.local.get(i, i32), mod.local.get(limit, i32))),
        ], binaryen.none)),
    ], binaryen.none);

    const utf16Count = mod.block(null, [
        mod.local.set(k, mod.i32.const(0)),
        mod.local.set(chars, mod.i32.const(0)),
        mod.block("__sio_ascii_done", [
            mod.loop("__sio_ascii_loop", mod.block(null, [
                mod.br(
                    "__sio_ascii_done",
                    mod.i32.gt_s(mod.i32.add(mod.local.get(k, i32), mod.i32.const(4)), mod.local.get(matchByte, i32)),
                ),
                mod.br(
                    "__sio_ascii_done",
                    mod.i32.and(
                        mod.i32.load(4, 0, mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(k, i32))),
                        mod.i32.const(ASCII_MASK),
                    ),
                ),
                mod.local.set(k, mod.i32.add(mod.local.get(k, i32), mod.i32.const(4))),
                mod.local.set(chars, mod.i32.add(mod.local.get(chars, i32), mod.i32.const(4))),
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
        [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * string_contains_ci(hPtr: i32, nPtr: i32) -> i32 (Bool)
 * ASCII case-insensitive substring check (0 host imports).
 */
export function generateStringContainsCi(mod: binaryen.Module): void {
    // Params: hPtr=0, nPtr=1
    // Locals: hLen=2, nLen=3, limit=4, firstN=5, i=6, j=7, bh=8, bn=9, found=10
    const hPtr = 0, nPtr = 1;
    const hLen = 2, nLen = 3, limit = 4, firstN = 5, i = 6, j = 7, bh = 8, bn = 9, found = 10;
    const i32 = binaryen.i32;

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
            mod.local.set(i, mod.i32.const(0)),
            mod.loop("__scci_outer", mod.block(null, [
                mod.local.set(bh, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(i, i32)))),
                mod.if(
                    mod.i32.eq(foldAsciiLowerLocal(mod, bh), mod.local.get(firstN, i32)),
                    mod.block("__scci_mismatch", [
                        mod.local.set(j, mod.i32.const(1)),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32)),
                            mod.loop("__scci_inner", mod.block(null, [
                                mod.local.set(
                                    bh,
                                    mod.i32.load8_u(
                                        4, 0,
                                        mod.i32.add(
                                            mod.i32.add(mod.local.get(hPtr, i32), mod.local.get(i, i32)),
                                            mod.local.get(j, i32),
                                        ),
                                    ),
                                ),
                                mod.local.set(
                                    bn,
                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(nPtr, i32), mod.local.get(j, i32))),
                                ),
                                mod.br(
                                    "__scci_mismatch",
                                    mod.i32.ne(foldAsciiLowerLocal(mod, bh), foldAsciiLowerLocal(mod, bn)),
                                ),
                                mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                                mod.br("__scci_inner", mod.i32.lt_s(mod.local.get(j, i32), mod.local.get(nLen, i32))),
                            ], binaryen.none)),
                        ),
                        mod.local.set(found, mod.i32.const(1)),
                        mod.br("__scci_done"),
                    ], binaryen.none),
                ),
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
        [i32, i32, i32, i32, i32, i32, i32, i32, i32],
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

/**
 * Registry of all WASM-native string runtime builtin generators exported by this module.
 * Useful for wiring into src/builtins/domains/* and Stage 2 extraction.
 */
export const WASM_NATIVE_STRING_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    string_length: generateStringLength,
    string_concat: generateStringConcat,
    substring: generateSubstring,
    intToString: generateIntToString,
    string_charCodeAt: generateStringCharCodeAt,
    string_trim: generateStringTrim,
    toUpperCase: generateToUpperCase,
    toLowerCase: generateToLowerCase,
    string_startsWith: generateStringStartsWith,
    string_endsWith: generateStringEndsWith,
    string_contains: generateStringContains,
    string_indexOf: generateStringIndexOf,
    string_contains_ci: generateStringContainsCi,
    string_glob_match: generateStringGlobMatch,
};

/**
 * Registry of all WASM-native math runtime builtin generators exported by this module.
 */
export const WASM_NATIVE_MATH_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    abs: generateMathAbs,
    min: generateMathMin,
    max: generateMathMax,
    floor: generateMathFloor,
    ceil: generateMathCeil,
    round: generateMathRound,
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

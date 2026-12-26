// =============================================================================
// WASM-Native RFC 8259 JSON Builtins (Zero JS Host Calls)
// =============================================================================
// Self-contained pure-WASM generators for all 26 JSON builtins:
//   Parsing & inspection (15):
//     jsonParse, jsonStringify, json_parse, json_kind, json_bool, json_int,
//     json_float, json_is_int, json_str, json_len, json_at, json_has,
//     json_field, json_field_str, json_keys.
//   Structured DOM builders & serializer (11):
//     json_null, json_from_bool, json_from_int, json_from_int64,
//     json_from_float, json_from_str, json_arr_new, json_arr_push,
//     json_obj_new, json_obj_set, json_to_string.
//
// Stage 2 extraction invariant:
//   Every exported generator adds exactly one WASM function and ONLY calls
//   `__alloc` (never any other WASM function). Parsing and serialization use
//   explicit heap-allocated iterative stacks so recursion depth is bounded
//   in linear memory rather than the WASM call stack.
//
// Linear-memory JSON Node layout (16 bytes, allocated via __alloc(16)):
//   +0 (i32): tag - 0=null, 1=bool, 2=number, 3=string, 4=array, 5=object
//   +4 (i32): aux -
//     * null:   0
//     * bool:   0 or 1
//     * number: isInt flag (1 iff finite and floor(v) == v)
//     * string: Edict string ptr ([len:i32][utf8...])
//     * array:  0 when empty, else ptr to [count:i32][elemNodePtr0:i32]...
//     * object: 0 when empty, else ptr to [count:i32][keyStrPtr0:i32][valNodePtr0:i32]...
//   +8 (f64): exact IEEE-754 float64 value for numbers (0.0 otherwise)

import * as binaryen from "./wasm-encoder.js";
import { ARRAY_MAGIC } from "./wasm-runtime-builtins.js";

/** JSON DOM node tag for `null`. */
export const JSON_TAG_NULL = 0;
/** JSON DOM node tag for booleans (`true` / `false`). */
export const JSON_TAG_BOOL = 1;
/** JSON DOM node tag for IEEE-754 numbers. */
export const JSON_TAG_NUMBER = 2;
/** JSON DOM node tag for UTF-8 strings. */
export const JSON_TAG_STRING = 3;
/** JSON DOM node tag for arrays. */
export const JSON_TAG_ARRAY = 4;
/** JSON DOM node tag for objects. */
export const JSON_TAG_OBJECT = 5;

const MAX_JSON_DEPTH = 2048;
const INITIAL_STACK_CAP = 32;
const INITIAL_CONTAINER_CAP = 8;
const MAX_FINITE_F64 = 1.7976931348623157e+308;

// =============================================================================
// Internal WASM Expression Helpers
// =============================================================================

class LocalAlloc {
    readonly vars: binaryen.Type[] = [];
    private nextIdx: number;

    constructor(paramCount: number) {
        this.nextIdx = paramCount;
    }

    i32(): number {
        this.vars.push(binaryen.i32);
        return this.nextIdx++;
    }

    i64(): number {
        this.vars.push(binaryen.i64);
        return this.nextIdx++;
    }

    f64(): number {
        this.vars.push(binaryen.f64);
        return this.nextIdx++;
    }
}

function i64Const(mod: binaryen.Module, value: bigint): binaryen.ExpressionRef {
    const lo = Number(value & 0xFFFFFFFFn) | 0;
    const hi = Number((value >> 32n) & 0xFFFFFFFFn) | 0;
    return mod.i64.const(lo, hi);
}

const SWAR_HI_BIT = 0x8080808080808080n;
const SWAR_LO_ONE = 0x0101010101010101n;
const SWAR_ADD_60 = 0x6060606060606060n;
const SWAR_QUOTE = 0x2222222222222222n;
const SWAR_BSLASH = 0x5C5C5C5C5C5C5C5Cn;

/**
 * Emit a carry-free 8-byte `i64` SWAR mask whose byte high-bit (`0x80` in lane `k`)
 * is set iff byte `k` in `wLocal` is NOT an unescaped RFC 8259 ASCII byte
 * (`0x20..0x7F` minus `"` `0x22` and `\` `0x5C`):
 *   1. All 8 bytes `< 0x80` (ASCII): `(w & 0x8080...) === 0`
 *   2. All 8 bytes `>= 0x20` (no control chars, carry-free given 1):
 *      `(((w + 0x6060...) ^ -1) & 0x8080...) === 0`
 *   3. No byte `0x22` (`"`): `(((w ^ 0x2222...) - 0x0101...) & 0x8080...) === 0` (given 1)
 *   4. No byte `0x5C` (`\`): `(((w ^ 0x5C5C...) - 0x0101...) & 0x8080...) === 0` (given 1)
 */
function emitSwarBadAsciiMask(
    mod: binaryen.Module,
    wLocal: number,
): binaryen.ExpressionRef {
    const i64 = binaryen.i64;
    const w = () => mod.local.get(wLocal, i64);
    const nonAsciiOrCtrl = mod.i64.or(
        w(),
        mod.i64.xor(mod.i64.add(w(), i64Const(mod, SWAR_ADD_60)), mod.i64.const(-1, -1)),
    );
    const hasQuote = mod.i64.sub(mod.i64.xor(w(), i64Const(mod, SWAR_QUOTE)), i64Const(mod, SWAR_LO_ONE));
    const hasBslash = mod.i64.sub(mod.i64.xor(w(), i64Const(mod, SWAR_BSLASH)), i64Const(mod, SWAR_LO_ONE));
    return mod.i64.and(
        mod.i64.or(nonAsciiOrCtrl, mod.i64.or(hasQuote, hasBslash)),
        i64Const(mod, SWAR_HI_BIT),
    );
}

/** Allocate an Edict `[len:i32][ascii bytes...]` string on the heap into `dstLocal`. */
function emitAllocAsciiString(
    mod: binaryen.Module,
    dstLocal: number,
    text: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const stmts: binaryen.ExpressionRef[] = [
        mod.local.set(dstLocal, mod.call("__alloc", [mod.i32.const(4 + text.length)], i32)),
        mod.i32.store(0, 0, mod.local.get(dstLocal, i32), mod.i32.const(text.length)),
    ];
    for (let idx = 0; idx < text.length; idx++) {
        stmts.push(
            mod.i32.store8(4 + idx, 0, mod.local.get(dstLocal, i32), mod.i32.const(text.charCodeAt(idx))),
        );
    }
    return mod.block(null, stmts, binaryen.none);
}

/** Allocate and initialize a 16-byte JSON DOM node on the heap into `dstLocal`. */
function emitAllocJsonNode(
    mod: binaryen.Module,
    dstLocal: number,
    tagExpr: binaryen.ExpressionRef,
    auxExpr: binaryen.ExpressionRef,
    f64Expr: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(dstLocal, mod.call("__alloc", [mod.i32.const(16)], i32)),
        mod.i32.store(0, 0, mod.local.get(dstLocal, i32), tagExpr),
        mod.i32.store(4, 0, mod.local.get(dstLocal, i32), auxExpr),
        mod.f64.store(8, 0, mod.local.get(dstLocal, i32), f64Expr),
    ], binaryen.none);
}

/**
 * Preload a search key's byte length and first 4 bytes (when `len >= 4`, else `0`)
 * outside an object key scan loop so non-matching keys reject in 1-2 `i32.load`s.
 */
function emitHoistKeyHeader(
    mod: binaryen.Module,
    keyPtr: number,
    keyLenLocal: number,
    keyW0Local: number,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    return mod.block(null, [
        mod.local.set(keyLenLocal, mod.i32.load(0, 0, mod.local.get(keyPtr, i32))),
        mod.local.set(
            keyW0Local,
            mod.if(
                mod.i32.ge_s(mod.local.get(keyLenLocal, i32), mod.i32.const(4)),
                mod.i32.load(4, 0, mod.local.get(keyPtr, i32)),
                mod.i32.const(0),
            ),
        ),
    ], binaryen.none);
}

/**
 * Compare Edict `[len:i32][utf8...]` string `entryPtr` against search key `keyPtr`
 * whose length (`keyLenLocal`) and first 4 bytes (`keyW0Local`, when `len >= 4`)
 * were hoisted outside the scan loop via `emitHoistKeyHeader`, executing `onMatch`
 * iff the two strings are byte-for-byte equal.
 *
 * Non-matching keys exit with zero extra branches via `br_if`: 1 `i32.load` on
 * length mismatch, 2 `i32.load`s on first-4-byte mismatch. Matching prefixes use
 * word-parallel `i64.load` / overlapping `i32.load` for `len >= 4` and a 0..3
 * byte loop for `len < 4`.
 */
function emitIfKeyEquals(
    mod: binaryen.Module,
    entryPtr: number,
    keyPtr: number,
    keyLenLocal: number,
    keyW0Local: number,
    endLocal: number,
    idxLocal: number,
    pfx: string,
    onMatch: binaryen.ExpressionRef,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const matchDone = `${pfx}_eq_done`;
    const lpDone = `${pfx}_eq_lp_done`;
    const lpLong = `${pfx}_eq_long_lp`;
    const lpShortDone = `${pfx}_eq_short_done`;
    const lpShort = `${pfx}_eq_short_lp`;
    return mod.if(
        mod.i32.eq(mod.i32.load(0, 0, mod.local.get(entryPtr, i32)), mod.local.get(keyLenLocal, i32)),
        mod.block(matchDone, [
            mod.if(
                mod.i32.ge_s(mod.local.get(keyLenLocal, i32), mod.i32.const(4)),
                mod.block(null, [
                    mod.br(matchDone, mod.i32.ne(mod.i32.load(4, 0, mod.local.get(entryPtr, i32)), mod.local.get(keyW0Local, i32))),
                    mod.if(
                        mod.i32.le_s(mod.local.get(keyLenLocal, i32), mod.i32.const(8)),
                        mod.br(
                            matchDone,
                            mod.i32.ne(
                                mod.i32.load(0, 0, mod.i32.add(mod.local.get(entryPtr, i32), mod.local.get(keyLenLocal, i32))),
                                mod.i32.load(0, 0, mod.i32.add(mod.local.get(keyPtr, i32), mod.local.get(keyLenLocal, i32))),
                            ),
                        ),
                        mod.block(null, [
                            mod.local.set(endLocal, mod.i32.sub(mod.local.get(keyLenLocal, i32), mod.i32.const(8))),
                            mod.local.set(idxLocal, mod.i32.const(4)),
                            mod.block(lpDone, [
                                mod.loop(lpLong, mod.block(null, [
                                    mod.br(lpDone, mod.i32.ge_s(mod.local.get(idxLocal, i32), mod.local.get(endLocal, i32))),
                                    mod.br(
                                        matchDone,
                                        mod.i64.ne(
                                            mod.i64.load(4, 0, mod.i32.add(mod.local.get(entryPtr, i32), mod.local.get(idxLocal, i32))),
                                            mod.i64.load(4, 0, mod.i32.add(mod.local.get(keyPtr, i32), mod.local.get(idxLocal, i32))),
                                        ),
                                    ),
                                    mod.local.set(idxLocal, mod.i32.add(mod.local.get(idxLocal, i32), mod.i32.const(8))),
                                    mod.br(lpLong),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.br(
                                matchDone,
                                mod.i64.ne(
                                    mod.i64.load(4, 0, mod.i32.add(mod.local.get(entryPtr, i32), mod.local.get(endLocal, i32))),
                                    mod.i64.load(4, 0, mod.i32.add(mod.local.get(keyPtr, i32), mod.local.get(endLocal, i32))),
                                ),
                            ),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
                mod.block(null, [
                    mod.local.set(idxLocal, mod.i32.const(0)),
                    mod.block(lpShortDone, [
                        mod.loop(lpShort, mod.block(null, [
                            mod.br(lpShortDone, mod.i32.ge_s(mod.local.get(idxLocal, i32), mod.local.get(keyLenLocal, i32))),
                            mod.br(
                                matchDone,
                                mod.i32.ne(
                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(entryPtr, i32), mod.local.get(idxLocal, i32))),
                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(keyPtr, i32), mod.local.get(idxLocal, i32))),
                                ),
                            ),
                            mod.local.set(idxLocal, mod.i32.add(mod.local.get(idxLocal, i32), mod.i32.const(1))),
                            mod.br(lpShort),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
            onMatch,
        ], binaryen.none),
    );
}

/**
 * Compute `10^exp` into `p10Local` via binary exponentiation.
 * Exact in IEEE-754 f64 for `0 <= exp <= 22`.
 */
function emitPow10(
    mod: binaryen.Module,
    expExpr: binaryen.ExpressionRef,
    p10Local: number,
    pBaseLocal: number,
    pExpLocal: number,
    loopLabel: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;
    return mod.block(null, [
        mod.local.set(p10Local, mod.f64.const(1.0)),
        mod.local.set(pBaseLocal, mod.f64.const(10.0)),
        mod.local.set(pExpLocal, expExpr),
        mod.if(
            mod.i32.gt_s(mod.local.get(pExpLocal, i32), mod.i32.const(0)),
            mod.loop(loopLabel, mod.block(null, [
                mod.if(
                    mod.i32.and(mod.local.get(pExpLocal, i32), mod.i32.const(1)),
                    mod.local.set(p10Local, mod.f64.mul(mod.local.get(p10Local, f64), mod.local.get(pBaseLocal, f64))),
                ),
                mod.local.set(pExpLocal, mod.i32.shr_u(mod.local.get(pExpLocal, i32), mod.i32.const(1))),
                mod.if(
                    mod.i32.ne(mod.local.get(pExpLocal, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(pBaseLocal, mod.f64.mul(mod.local.get(pBaseLocal, f64), mod.local.get(pBaseLocal, f64))),
                        mod.br(loopLabel),
                    ], binaryen.none),
                ),
            ], binaryen.none)),
        ),
    ], binaryen.none);
}

// =============================================================================
// Shared Iterative RFC 8259 JSON Parser Builder
// =============================================================================
// Supports two modes:
//   - "dom":      allocates 16-byte JSON DOM nodes + growable array/object buffers
//                 with last-key-wins deduplication preserving first-seen key order.
//   - "validate": validates RFC 8259 grammar with zero DOM allocations.

interface ParsedCoreResult {
    expr: binaryen.ExpressionRef;
    okLocal: number;
    rootNodeLocal: number;
    inputLenLocal: number;
}

function emitJsonParserCore(
    mod: binaryen.Module,
    L: LocalAlloc,
    strPtrParam: number,
    mode: "dom" | "validate",
    pfx: string,
): ParsedCoreResult {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;
    const isDom = mode === "dom";

    // Core parser locals
    const base = L.i32();
    const len = L.i32();
    const pos = L.i32();
    const ch = L.i32();
    const ok = L.i32();
    const state = L.i32(); // 0=EXPECT_VALUE, 1=AFTER_VALUE, 2=EXPECT_KEY
    const parsingKey = L.i32(); // 0=string value, 1=object key
    const depth = L.i32();
    const stackPtr = L.i32();
    const stackCap = L.i32();
    const framePtr = L.i32();
    const frameKind = L.i32();
    const newStack = L.i32();

    // String parser locals
    const strStart = L.i32();
    const rawEnd = L.i32();
    const hasEsc = L.i32();
    const firstEscPos = L.i32();
    const swarLimit = L.i32();
    const swarW = L.i64();
    const decPos = L.i32();
    const esc = L.i32();
    const cp = L.i32();
    const loCp = L.i32();
    const hexI = L.i32();
    const hexD = L.i32();
    const hexOk = L.i32();

    // Number parser locals
    const numNeg = L.i32();
    const expNeg = L.i32();
    const expVal = L.i32();
    const digit = L.i32();

    // DOM-only locals (only allocated in "dom" mode)
    const curVal = isDom ? L.i32() : 0;
    const rootNode = isDom ? L.i32() : 0;
    const nodePtr = isDom ? L.i32() : 0;
    const strOutPtr = isDom ? L.i32() : 0;
    const strOutPos = isDom ? L.i32() : 0;
    const byteLen = isDom ? L.i32() : 0;
    const bufPtr = isDom ? L.i32() : 0;
    const count = isDom ? L.i32() : 0;
    const cap = isDom ? L.i32() : 0;
    const newCap = isDom ? L.i32() : 0;
    const newBuf = isDom ? L.i32() : 0;
    const keyPtr = isDom ? L.i32() : 0;
    const keyLen = isDom ? L.i32() : 0;
    const keyW0 = isDom ? L.i32() : 0;
    const entryKey = isDom ? L.i32() : 0;
    const scanPtr = isDom ? L.i32() : 0;
    const scanEnd = isDom ? L.i32() : 0;
    const foundDup = isDom ? L.i32() : 0;
    const eqEnd = isDom ? L.i32() : 0;
    const eqIdx = isDom ? L.i32() : 0;
    const mant = isDom ? L.i64() : 0;
    const sigDigits = isDom ? L.i32() : 0;
    const decExp = isDom ? L.i32() : 0;
    const totalExp = isDom ? L.i32() : 0;
    const absExp = isDom ? L.i32() : 0;
    const numVal = isDom ? L.f64() : 0;
    const p10 = isDom ? L.f64() : 0;
    const pBase = isDom ? L.f64() : 0;
    const pExp = isDom ? L.i32() : 0;
    const isInt = isDom ? L.i32() : 0;

    const failLbl = `${pfx}_fail`;
    const mainDoneLbl = `${pfx}_main_done`;
    const mainLoopLbl = `${pfx}_main_lp`;
    const frameSize = isDom ? 24 : 4;

    const loadByteAt = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(base, i32), idxExpr));

    const emitSkipWs = (tag: string): binaryen.ExpressionRef => {
        const done = `${pfx}_ws_done_${tag}`;
        const lp = `${pfx}_ws_lp_${tag}`;
        return mod.block(done, [
            mod.loop(lp, mod.block(null, [
                mod.br(done, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                mod.local.set(ch, loadByteAt(mod.local.get(pos, i32))),
                // Fast-exit in a single branch for compact JSON (all printable non-space & UTF-8 bytes > 0x20)
                mod.br(done, mod.i32.gt_u(mod.local.get(ch, i32), mod.i32.const(0x20))),
                mod.if(
                    mod.i32.or(
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x20)),
                        mod.i32.or(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x0A)),
                            mod.i32.or(
                                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x0D)),
                                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x09)),
                            ),
                        ),
                    ),
                    mod.block(null, [
                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                        mod.br(lp),
                    ], binaryen.none),
                ),
            ], binaryen.none)),
        ], binaryen.none);
    };

    /** Push a new container frame onto the explicit heap stack. */
    const emitPushFrame = (kindConst: number): binaryen.ExpressionRef => {
        const stmts: binaryen.ExpressionRef[] = [
            mod.br(failLbl, mod.i32.ge_s(mod.local.get(depth, i32), mod.i32.const(MAX_JSON_DEPTH))),
            mod.if(
                mod.i32.ge_s(mod.local.get(depth, i32), mod.local.get(stackCap, i32)),
                mod.block(null, [
                    mod.local.set(
                        newStack,
                        mod.if(
                            mod.i32.eqz(mod.local.get(stackCap, i32)),
                            mod.i32.const(INITIAL_STACK_CAP),
                            mod.i32.shl(mod.local.get(stackCap, i32), mod.i32.const(1)),
                        ),
                    ),
                    mod.local.set(
                        framePtr,
                        mod.call("__alloc", [mod.i32.mul(mod.local.get(newStack, i32), mod.i32.const(frameSize))], i32),
                    ),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(depth, i32), mod.i32.const(0)),
                        mod.mem.copy(
                            mod.local.get(framePtr, i32),
                            mod.local.get(stackPtr, i32),
                            mod.i32.mul(mod.local.get(depth, i32), mod.i32.const(frameSize)),
                        ),
                    ),
                    mod.local.set(stackPtr, mod.local.get(framePtr, i32)),
                    mod.local.set(stackCap, mod.local.get(newStack, i32)),
                ], binaryen.none),
            ),
            mod.local.set(
                framePtr,
                mod.i32.add(
                    mod.local.get(stackPtr, i32),
                    mod.i32.mul(mod.local.get(depth, i32), mod.i32.const(frameSize)),
                ),
            ),
        ];
        if (isDom) {
            // Frame layout (24 bytes): +0 nodePtr, +4 kind, +8 bufPtr, +12 count, +16 cap, +20 pendingKeyPtr
            stmts.push(
                mod.i32.store(0, 0, mod.local.get(framePtr, i32), mod.local.get(nodePtr, i32)),
                mod.i32.store(4, 0, mod.local.get(framePtr, i32), mod.i32.const(kindConst)),
                mod.i32.store(8, 0, mod.local.get(framePtr, i32), mod.i32.const(0)),
                mod.i32.store(12, 0, mod.local.get(framePtr, i32), mod.i32.const(0)),
                mod.i32.store(16, 0, mod.local.get(framePtr, i32), mod.i32.const(0)),
                mod.i32.store(20, 0, mod.local.get(framePtr, i32), mod.i32.const(0)),
            );
        } else {
            stmts.push(mod.i32.store(0, 0, mod.local.get(framePtr, i32), mod.i32.const(kindConst)));
        }
        stmts.push(mod.local.set(depth, mod.i32.add(mod.local.get(depth, i32), mod.i32.const(1))));
        return mod.block(null, stmts, binaryen.none);
    };

    /** Allocate a 16-byte JSON DOM node (only used in "dom" mode). */
    const emitAllocNode = (
        tagConst: number,
        auxExpr: binaryen.ExpressionRef,
        f64Expr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(nodePtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
        mod.i32.store(0, 0, mod.local.get(nodePtr, i32), mod.i32.const(tagConst)),
        mod.i32.store(4, 0, mod.local.get(nodePtr, i32), auxExpr),
        mod.f64.store(8, 0, mod.local.get(nodePtr, i32), f64Expr),
    ], binaryen.none);

    /**
     * Parse 4 hex digits starting at `startPosExpr` into `dstLocal`.
     * Sets `hexOk = 1` on success, `0` on invalid hex or out-of-bounds (`start + 4 > rawEnd`).
     */
    const emitTryHex4 = (
        startPosExpr: binaryen.ExpressionRef,
        dstLocal: number,
        tag: string,
    ): binaryen.ExpressionRef => {
        const done = `${pfx}_hex_done_${tag}`;
        const lp = `${pfx}_hex_lp_${tag}`;
        return mod.block(null, [
            mod.local.set(hexOk, mod.i32.const(0)),
            mod.local.set(dstLocal, mod.i32.const(0)),
            mod.if(
                mod.i32.le_s(mod.i32.add(startPosExpr, mod.i32.const(4)), mod.local.get(rawEnd, i32)),
                mod.block(null, [
                    mod.local.set(hexOk, mod.i32.const(1)),
                    mod.local.set(hexI, mod.i32.const(0)),
                    mod.block(done, [
                        mod.loop(lp, mod.block(null, [
                            mod.br(done, mod.i32.ge_s(mod.local.get(hexI, i32), mod.i32.const(4))),
                            mod.local.set(ch, loadByteAt(mod.i32.add(startPosExpr, mod.local.get(hexI, i32)))),
                            mod.if(
                                mod.i32.and(
                                    mod.i32.ge_s(mod.local.get(ch, i32), mod.i32.const(48)),
                                    mod.i32.le_s(mod.local.get(ch, i32), mod.i32.const(57)),
                                ),
                                mod.local.set(hexD, mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(48))),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.ge_s(mod.local.get(ch, i32), mod.i32.const(97)),
                                        mod.i32.le_s(mod.local.get(ch, i32), mod.i32.const(102)),
                                    ),
                                    mod.local.set(hexD, mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(87))),
                                    mod.if(
                                        mod.i32.and(
                                            mod.i32.ge_s(mod.local.get(ch, i32), mod.i32.const(65)),
                                            mod.i32.le_s(mod.local.get(ch, i32), mod.i32.const(70)),
                                        ),
                                        mod.local.set(hexD, mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(55))),
                                        mod.block(null, [
                                            mod.local.set(hexOk, mod.i32.const(0)),
                                            mod.br(done),
                                        ], binaryen.none),
                                    ),
                                ),
                            ),
                            mod.local.set(
                                dstLocal,
                                mod.i32.or(
                                    mod.i32.shl(mod.local.get(dstLocal, i32), mod.i32.const(4)),
                                    mod.local.get(hexD, i32),
                                ),
                            ),
                            mod.local.set(hexI, mod.i32.add(mod.local.get(hexI, i32), mod.i32.const(1))),
                            mod.br(lp),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    /** Append a single byte into `strOutPtr + 4 + strOutPos` (no-op in validate mode). */
    const emitWriteStrByte = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        isDom
            ? mod.block(null, [
                mod.i32.store8(
                    4, 0,
                    mod.i32.add(mod.local.get(strOutPtr, i32), mod.local.get(strOutPos, i32)),
                    byteExpr,
                ),
                mod.local.set(strOutPos, mod.i32.add(mod.local.get(strOutPos, i32), mod.i32.const(1))),
            ], binaryen.none)
            : mod.nop();

    // Shared String Parser (used for BOTH string values and object keys)
    const emitParseStringAndDispatch = (): binaryen.ExpressionRef => {
        const scanDone = `${pfx}_str_scan_done`;
        const scanOuter = `${pfx}_str_scan_outer`;
        const swarDone = `${pfx}_str_swar_done`;
        const swarLp = `${pfx}_str_swar_lp`;
        const scanLp = `${pfx}_str_scan_lp`;
        const decDone = `${pfx}_str_dec_done`;
        const decLp = `${pfx}_str_dec_lp`;

        const escDecodeBranch: binaryen.ExpressionRef = mod.block(null, [
            ...(isDom
                ? [
                    mod.local.set(
                        strOutPtr,
                        mod.call("__alloc", [
                            mod.i32.add(mod.i32.const(4), mod.i32.sub(mod.local.get(rawEnd, i32), mod.local.get(strStart, i32))),
                        ], i32),
                    ),
                    // Bulk-copy already-validated clean prefix [strStart .. firstEscPos) in one memory.copy
                    mod.local.set(strOutPos, mod.i32.sub(mod.local.get(firstEscPos, i32), mod.local.get(strStart, i32))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(strOutPos, i32), mod.i32.const(0)),
                        mod.mem.copy(
                            mod.i32.add(mod.local.get(strOutPtr, i32), mod.i32.const(4)),
                            mod.i32.add(mod.local.get(base, i32), mod.local.get(strStart, i32)),
                            mod.local.get(strOutPos, i32),
                        ),
                    ),
                ]
                : []),
            mod.local.set(decPos, mod.local.get(firstEscPos, i32)),
            mod.block(decDone, [
                mod.loop(decLp, mod.block(null, [
                    mod.br(decDone, mod.i32.ge_s(mod.local.get(decPos, i32), mod.local.get(rawEnd, i32))),
                    mod.local.set(ch, loadByteAt(mod.local.get(decPos, i32))),
                    mod.local.set(decPos, mod.i32.add(mod.local.get(decPos, i32), mod.i32.const(1))),
                    mod.if(
                        mod.i32.ne(mod.local.get(ch, i32), mod.i32.const(0x5C)), // not '\\'
                        emitWriteStrByte(mod.local.get(ch, i32)),
                        mod.block(null, [
                            mod.br(failLbl, mod.i32.ge_s(mod.local.get(decPos, i32), mod.local.get(rawEnd, i32))),
                            mod.local.set(esc, loadByteAt(mod.local.get(decPos, i32))),
                            mod.local.set(decPos, mod.i32.add(mod.local.get(decPos, i32), mod.i32.const(1))),
                            mod.if(
                                mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x22)), // '"'
                                emitWriteStrByte(mod.i32.const(0x22)),
                                mod.if(
                                    mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x5C)), // '\\'
                                    emitWriteStrByte(mod.i32.const(0x5C)),
                                    mod.if(
                                        mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x2F)), // '/'
                                        emitWriteStrByte(mod.i32.const(0x2F)),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x62)), // 'b'
                                            emitWriteStrByte(mod.i32.const(0x08)),
                                            mod.if(
                                                mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x66)), // 'f'
                                                emitWriteStrByte(mod.i32.const(0x0C)),
                                                mod.if(
                                                    mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x6E)), // 'n'
                                                    emitWriteStrByte(mod.i32.const(0x0A)),
                                                    mod.if(
                                                        mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x72)), // 'r'
                                                        emitWriteStrByte(mod.i32.const(0x0D)),
                                                        mod.if(
                                                            mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x74)), // 't'
                                                            emitWriteStrByte(mod.i32.const(0x09)),
                                                            mod.if(
                                                                mod.i32.eq(mod.local.get(esc, i32), mod.i32.const(0x75)), // 'u'
                                                                mod.block(null, [
                                                                    emitTryHex4(mod.local.get(decPos, i32), cp, "u1"),
                                                                    mod.br(failLbl, mod.i32.eqz(mod.local.get(hexOk, i32))),
                                                                    mod.local.set(decPos, mod.i32.add(mod.local.get(decPos, i32), mod.i32.const(4))),
                                                                    ...(isDom
                                                                        ? [
                                                                            // Surrogate pair decoding -> UTF-8
                                                                            mod.if(
                                                                                mod.i32.and(
                                                                                    mod.i32.ge_s(mod.local.get(cp, i32), mod.i32.const(0xD800)),
                                                                                    mod.i32.le_s(mod.local.get(cp, i32), mod.i32.const(0xDBFF)),
                                                                                ),
                                                                                mod.block(null, [
                                                                                    mod.local.set(hexOk, mod.i32.const(0)),
                                                                                    mod.if(
                                                                                        mod.i32.le_s(mod.i32.add(mod.local.get(decPos, i32), mod.i32.const(6)), mod.local.get(rawEnd, i32)),
                                                                                        mod.if(
                                                                                            mod.i32.and(
                                                                                                mod.i32.eq(loadByteAt(mod.local.get(decPos, i32)), mod.i32.const(0x5C)),
                                                                                                mod.i32.eq(loadByteAt(mod.i32.add(mod.local.get(decPos, i32), mod.i32.const(1))), mod.i32.const(0x75)),
                                                                                            ),
                                                                                            emitTryHex4(mod.i32.add(mod.local.get(decPos, i32), mod.i32.const(2)), loCp, "u2"),
                                                                                        ),
                                                                                    ),
                                                                                    mod.if(
                                                                                        mod.i32.and(
                                                                                            mod.local.get(hexOk, i32),
                                                                                            mod.i32.and(
                                                                                                mod.i32.ge_s(mod.local.get(loCp, i32), mod.i32.const(0xDC00)),
                                                                                                mod.i32.le_s(mod.local.get(loCp, i32), mod.i32.const(0xDFFF)),
                                                                                            ),
                                                                                        ),
                                                                                        mod.block(null, [
                                                                                            mod.local.set(decPos, mod.i32.add(mod.local.get(decPos, i32), mod.i32.const(6))),
                                                                                            mod.local.set(
                                                                                                cp,
                                                                                                mod.i32.add(
                                                                                                    mod.i32.const(0x10000),
                                                                                                    mod.i32.add(
                                                                                                        mod.i32.shl(mod.i32.sub(mod.local.get(cp, i32), mod.i32.const(0xD800)), mod.i32.const(10)),
                                                                                                        mod.i32.sub(mod.local.get(loCp, i32), mod.i32.const(0xDC00)),
                                                                                                    ),
                                                                                                ),
                                                                                            ),
                                                                                        ], binaryen.none),
                                                                                        mod.local.set(cp, mod.i32.const(0xFFFD)),
                                                                                    ),
                                                                                ], binaryen.none),
                                                                                mod.if(
                                                                                    mod.i32.and(
                                                                                        mod.i32.ge_s(mod.local.get(cp, i32), mod.i32.const(0xDC00)),
                                                                                        mod.i32.le_s(mod.local.get(cp, i32), mod.i32.const(0xDFFF)),
                                                                                    ),
                                                                                    mod.local.set(cp, mod.i32.const(0xFFFD)),
                                                                                ),
                                                                            ),
                                                                            // UTF-8 encode cp (1..4 bytes)
                                                                            mod.if(
                                                                                mod.i32.le_s(mod.local.get(cp, i32), mod.i32.const(0x7F)),
                                                                                emitWriteStrByte(mod.local.get(cp, i32)),
                                                                                mod.if(
                                                                                    mod.i32.le_s(mod.local.get(cp, i32), mod.i32.const(0x7FF)),
                                                                                    mod.block(null, [
                                                                                        emitWriteStrByte(mod.i32.or(mod.i32.const(0xC0), mod.i32.shr_u(mod.local.get(cp, i32), mod.i32.const(6)))),
                                                                                        emitWriteStrByte(mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.local.get(cp, i32), mod.i32.const(0x3F)))),
                                                                                    ], binaryen.none),
                                                                                    mod.if(
                                                                                        mod.i32.le_s(mod.local.get(cp, i32), mod.i32.const(0xFFFF)),
                                                                                        mod.block(null, [
                                                                                            emitWriteStrByte(mod.i32.or(mod.i32.const(0xE0), mod.i32.shr_u(mod.local.get(cp, i32), mod.i32.const(12)))),
                                                                                            emitWriteStrByte(mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.i32.shr_u(mod.local.get(cp, i32), mod.i32.const(6)), mod.i32.const(0x3F)))),
                                                                                            emitWriteStrByte(mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.local.get(cp, i32), mod.i32.const(0x3F)))),
                                                                                        ], binaryen.none),
                                                                                        mod.block(null, [
                                                                                            emitWriteStrByte(mod.i32.or(mod.i32.const(0xF0), mod.i32.shr_u(mod.local.get(cp, i32), mod.i32.const(18)))),
                                                                                            emitWriteStrByte(mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.i32.shr_u(mod.local.get(cp, i32), mod.i32.const(12)), mod.i32.const(0x3F)))),
                                                                                            emitWriteStrByte(mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.i32.shr_u(mod.local.get(cp, i32), mod.i32.const(6)), mod.i32.const(0x3F)))),
                                                                                            emitWriteStrByte(mod.i32.or(mod.i32.const(0x80), mod.i32.and(mod.local.get(cp, i32), mod.i32.const(0x3F)))),
                                                                                        ], binaryen.none),
                                                                                    ),
                                                                                ),
                                                                            ),
                                                                        ]
                                                                        : []),
                                                                ], binaryen.none),
                                                                mod.br(failLbl),
                                                            ),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ], binaryen.none),
                    ),
                    mod.br(decLp),
                ], binaryen.none)),
            ], binaryen.none),
            ...(isDom ? [mod.i32.store(0, 0, mod.local.get(strOutPtr, i32), mod.local.get(strOutPos, i32))] : []),
        ], binaryen.none);

        const fastPathBranch: binaryen.ExpressionRef = isDom
            ? mod.block(null, [
                mod.local.set(byteLen, mod.i32.sub(mod.local.get(rawEnd, i32), mod.local.get(strStart, i32))),
                // For string values (parsingKey === 0), fuse the 16-byte DOM node and string buffer into one __alloc call
                mod.if(
                    mod.local.get(parsingKey, i32),
                    mod.local.set(strOutPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(byteLen, i32))], i32)),
                    mod.block(null, [
                        mod.local.set(nodePtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(20), mod.local.get(byteLen, i32))], i32)),
                        mod.local.set(strOutPtr, mod.i32.add(mod.local.get(nodePtr, i32), mod.i32.const(16))),
                        mod.i32.store(0, 0, mod.local.get(nodePtr, i32), mod.i32.const(JSON_TAG_STRING)),
                        mod.i32.store(4, 0, mod.local.get(nodePtr, i32), mod.local.get(strOutPtr, i32)),
                        mod.f64.store(8, 0, mod.local.get(nodePtr, i32), mod.f64.const(0.0)),
                    ], binaryen.none),
                ),
                mod.i32.store(0, 0, mod.local.get(strOutPtr, i32), mod.local.get(byteLen, i32)),
                mod.if(
                    mod.i32.gt_s(mod.local.get(byteLen, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(decPos, mod.i32.add(mod.local.get(base, i32), mod.local.get(strStart, i32))),
                        mod.if(
                            mod.i32.le_s(mod.local.get(byteLen, i32), mod.i32.const(16)),
                            // Inline short-string copy (byteLen <= 16) avoids memory.copy setup overhead
                            mod.if(
                                mod.i32.ge_s(mod.local.get(byteLen, i32), mod.i32.const(8)),
                                mod.block(null, [
                                    mod.i64.store(4, 0, mod.local.get(strOutPtr, i32), mod.i64.load(0, 0, mod.local.get(decPos, i32))),
                                    mod.local.set(strOutPos, mod.i32.sub(mod.local.get(byteLen, i32), mod.i32.const(8))),
                                    mod.i64.store(
                                        4, 0,
                                        mod.i32.add(mod.local.get(strOutPtr, i32), mod.local.get(strOutPos, i32)),
                                        mod.i64.load(0, 0, mod.i32.add(mod.local.get(decPos, i32), mod.local.get(strOutPos, i32))),
                                    ),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.ge_s(mod.local.get(byteLen, i32), mod.i32.const(4)),
                                    mod.block(null, [
                                        mod.i32.store(4, 0, mod.local.get(strOutPtr, i32), mod.i32.load(0, 0, mod.local.get(decPos, i32))),
                                        mod.local.set(strOutPos, mod.i32.sub(mod.local.get(byteLen, i32), mod.i32.const(4))),
                                        mod.i32.store(
                                            4, 0,
                                            mod.i32.add(mod.local.get(strOutPtr, i32), mod.local.get(strOutPos, i32)),
                                            mod.i32.load(0, 0, mod.i32.add(mod.local.get(decPos, i32), mod.local.get(strOutPos, i32))),
                                        ),
                                    ], binaryen.none),
                                    mod.block(null, [
                                        mod.i32.store8(4, 0, mod.local.get(strOutPtr, i32), mod.i32.load8_u(0, 0, mod.local.get(decPos, i32))),
                                        mod.if(
                                            mod.i32.gt_s(mod.local.get(byteLen, i32), mod.i32.const(1)),
                                            mod.block(null, [
                                                mod.i32.store8(5, 0, mod.local.get(strOutPtr, i32), mod.i32.load8_u(1, 0, mod.local.get(decPos, i32))),
                                                mod.if(
                                                    mod.i32.gt_s(mod.local.get(byteLen, i32), mod.i32.const(2)),
                                                    mod.i32.store8(6, 0, mod.local.get(strOutPtr, i32), mod.i32.load8_u(2, 0, mod.local.get(decPos, i32))),
                                                ),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none),
                                ),
                            ),
                            mod.mem.copy(
                                mod.i32.add(mod.local.get(strOutPtr, i32), mod.i32.const(4)),
                                mod.local.get(decPos, i32),
                                mod.local.get(byteLen, i32),
                            ),
                        ),
                    ], binaryen.none),
                ),
            ], binaryen.none)
            : mod.nop();

        return mod.block(null, [
            // Skip opening '"'
            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
            mod.local.set(strStart, mod.local.get(pos, i32)),
            mod.local.set(hasEsc, mod.i32.const(0)),
            // Fast-scan to closing '"' using 8-byte i64 SWAR + 4-byte skip + scalar tail/UTF-8/escape
            mod.block(scanDone, [
                mod.loop(scanOuter, mod.block(null, [
                    // 8-byte i64 SWAR fast path: zero byte copies during scan
                    mod.block(swarDone, [
                        mod.loop(swarLp, mod.block(null, [
                            mod.br(swarDone, mod.i32.gt_s(mod.local.get(pos, i32), mod.local.get(swarLimit, i32))),
                            mod.local.set(
                                swarW,
                                mod.i64.load(0, 0, mod.i32.add(mod.local.get(base, i32), mod.local.get(pos, i32))),
                            ),
                            mod.local.set(swarW, emitSwarBadAsciiMask(mod, swarW)),
                            mod.if(
                                mod.i64.ne(mod.local.get(swarW, i64), i64Const(mod, 0n)),
                                mod.block(null, [
                                    // If low 4 bytes have no bad bit, skip them immediately before scalar scan
                                    mod.if(
                                        mod.i32.eqz(mod.i32.wrap.i64(mod.local.get(swarW, i64))),
                                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(4))),
                                    ),
                                    mod.br(swarDone),
                                ], binaryen.none),
                            ),
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(8))),
                            mod.br(swarLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    // Scalar continuation for <=7-byte tail, '"', '\\', control chars, and UTF-8 >= 0x80
                    mod.loop(scanLp, mod.block(null, [
                        mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                        mod.local.set(ch, loadByteAt(mod.local.get(pos, i32))),
                        mod.br(scanDone, mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x22))),
                        mod.br(failLbl, mod.i32.lt_u(mod.local.get(ch, i32), mod.i32.const(0x20))),
                        mod.if(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x5C)),
                            mod.block(null, [
                                mod.if(
                                    mod.i32.eqz(mod.local.get(hasEsc, i32)),
                                    mod.block(null, [
                                        mod.local.set(firstEscPos, mod.local.get(pos, i32)),
                                        mod.local.set(hasEsc, mod.i32.const(1)),
                                    ], binaryen.none),
                                ),
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                mod.br(scanOuter),
                            ], binaryen.none),
                        ),
                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                        // After a multi-byte UTF-8 byte (>= 0x80), resume SWAR once the next byte is ASCII
                        mod.if(
                            mod.i32.ge_u(mod.local.get(ch, i32), mod.i32.const(0x80)),
                            mod.block(null, [
                                mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                                mod.br(scanOuter, mod.i32.lt_u(loadByteAt(mod.local.get(pos, i32)), mod.i32.const(0x80))),
                            ], binaryen.none),
                        ),
                        mod.br(scanLp),
                    ], binaryen.none)),
                ], binaryen.none)),
            ], binaryen.none),
            mod.local.set(rawEnd, mod.local.get(pos, i32)),
            mod.local.set(pos, mod.i32.add(mod.local.get(rawEnd, i32), mod.i32.const(1))),
            mod.if(mod.local.get(hasEsc, i32), escDecodeBranch, fastPathBranch),
            // Dispatch depending on whether we parsed an object key or a string value
            mod.if(
                mod.local.get(parsingKey, i32),
                mod.block(null, [
                    ...(isDom
                        ? [
                            mod.local.set(
                                framePtr,
                                mod.i32.add(
                                    mod.local.get(stackPtr, i32),
                                    mod.i32.mul(mod.i32.sub(mod.local.get(depth, i32), mod.i32.const(1)), mod.i32.const(frameSize)),
                                ),
                            ),
                            mod.i32.store(20, 0, mod.local.get(framePtr, i32), mod.local.get(strOutPtr, i32)),
                        ]
                        : []),
                    emitSkipWs("colon"),
                    mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                    mod.br(failLbl, mod.i32.ne(mod.local.get(ch, i32), mod.i32.const(0x3A))), // ':'
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                    mod.local.set(state, mod.i32.const(0)), // EXPECT_VALUE
                ], binaryen.none),
                mod.block(null, [
                    ...(isDom
                        ? [
                            // fastPathBranch already allocated & initialized nodePtr; escDecodeBranch still needs emitAllocNode
                            mod.if(
                                mod.local.get(hasEsc, i32),
                                emitAllocNode(JSON_TAG_STRING, mod.local.get(strOutPtr, i32), mod.f64.const(0.0)),
                            ),
                            mod.local.set(curVal, mod.local.get(nodePtr, i32)),
                        ]
                        : []),
                    mod.local.set(state, mod.i32.const(1)), // AFTER_VALUE
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    // Number Parser
    const emitParseNumber = (): binaryen.ExpressionRef => {
        const intDone = `${pfx}_num_int_done`;
        const intLp = `${pfx}_num_int_lp`;
        const fracDone = `${pfx}_num_frac_done`;
        const fracLp = `${pfx}_num_frac_lp`;
        const expDone = `${pfx}_num_exp_done`;
        const expLp = `${pfx}_num_exp_lp`;
        const posScaleLp = `${pfx}_num_ps_lp`;
        const negScaleLp = `${pfx}_num_ns_lp`;

        const stmts: binaryen.ExpressionRef[] = [
            mod.local.set(numNeg, mod.i32.const(0)),
            mod.if(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x2D)), // '-'
                mod.block(null, [
                    mod.local.set(numNeg, mod.i32.const(1)),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                    mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                    mod.local.set(ch, loadByteAt(mod.local.get(pos, i32))),
                ], binaryen.none),
            ),
            ...(isDom
                ? [
                    mod.local.set(mant, i64Const(mod, 0n)),
                    mod.local.set(sigDigits, mod.i32.const(0)),
                    mod.local.set(decExp, mod.i32.const(0)),
                ]
                : []),
            // Integer part
            mod.if(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(48)), // '0'
                mod.block(null, [
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                    mod.if(
                        mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(len, i32)),
                        mod.block(null, [
                            mod.local.set(digit, mod.i32.sub(loadByteAt(mod.local.get(pos, i32)), mod.i32.const(48))),
                            // Leading zero followed by digit is invalid per RFC 8259
                            mod.br(failLbl, mod.i32.le_u(mod.local.get(digit, i32), mod.i32.const(9))),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
                mod.if(
                    mod.i32.and(
                        mod.i32.ge_s(mod.local.get(ch, i32), mod.i32.const(49)),
                        mod.i32.le_s(mod.local.get(ch, i32), mod.i32.const(57)),
                    ),
                    mod.block(null, [
                        ...(isDom
                            ? [
                                mod.local.set(mant, mod.i64.extend_u.i32(mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(48)))),
                                mod.local.set(sigDigits, mod.i32.const(1)),
                            ]
                            : []),
                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                        mod.block(intDone, [
                            mod.loop(intLp, mod.block(null, [
                                mod.br(intDone, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                                mod.local.set(digit, mod.i32.sub(loadByteAt(mod.local.get(pos, i32)), mod.i32.const(48))),
                                mod.br(intDone, mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                                ...(isDom
                                    ? [
                                        mod.if(
                                            mod.i32.lt_s(mod.local.get(sigDigits, i32), mod.i32.const(18)),
                                            mod.block(null, [
                                                mod.local.set(
                                                    mant,
                                                    mod.i64.add(
                                                        mod.i64.mul(mod.local.get(mant, i64), i64Const(mod, 10n)),
                                                        mod.i64.extend_u.i32(mod.local.get(digit, i32)),
                                                    ),
                                                ),
                                                mod.local.set(sigDigits, mod.i32.add(mod.local.get(sigDigits, i32), mod.i32.const(1))),
                                            ], binaryen.none),
                                            mod.local.set(decExp, mod.i32.add(mod.local.get(decExp, i32), mod.i32.const(1))),
                                        ),
                                    ]
                                    : []),
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                mod.br(intLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                    mod.br(failLbl),
                ),
            ),
            // Fractional & exponent parts (single lookahead load for integers)
            mod.local.set(expVal, mod.i32.const(0)),
            mod.if(
                mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(len, i32)),
                mod.block(null, [
                    mod.local.set(ch, loadByteAt(mod.local.get(pos, i32))),
                    mod.if(
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(46)), // '.'
                        mod.block(null, [
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                            mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                            mod.local.set(digit, mod.i32.sub(loadByteAt(mod.local.get(pos, i32)), mod.i32.const(48))),
                            mod.br(failLbl, mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                            mod.block(fracDone, [
                                mod.loop(fracLp, mod.block(null, [
                                    mod.br(fracDone, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                                    mod.local.set(digit, mod.i32.sub(loadByteAt(mod.local.get(pos, i32)), mod.i32.const(48))),
                                    mod.br(fracDone, mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                                    ...(isDom
                                        ? [
                                            mod.if(
                                                mod.i32.and(mod.i32.eqz(mod.local.get(sigDigits, i32)), mod.i32.eqz(mod.local.get(digit, i32))),
                                                mod.local.set(decExp, mod.i32.sub(mod.local.get(decExp, i32), mod.i32.const(1))),
                                                mod.if(
                                                    mod.i32.lt_s(mod.local.get(sigDigits, i32), mod.i32.const(18)),
                                                    mod.block(null, [
                                                        mod.local.set(
                                                            mant,
                                                            mod.i64.add(
                                                                mod.i64.mul(mod.local.get(mant, i64), i64Const(mod, 10n)),
                                                                mod.i64.extend_u.i32(mod.local.get(digit, i32)),
                                                            ),
                                                        ),
                                                        mod.local.set(sigDigits, mod.i32.add(mod.local.get(sigDigits, i32), mod.i32.const(1))),
                                                        mod.local.set(decExp, mod.i32.sub(mod.local.get(decExp, i32), mod.i32.const(1))),
                                                    ], binaryen.none),
                                                ),
                                            ),
                                        ]
                                        : []),
                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                    mod.br(fracLp),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.local.set(
                                ch,
                                mod.if(
                                    mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(len, i32)),
                                    loadByteAt(mod.local.get(pos, i32)),
                                    mod.i32.const(0),
                                ),
                            ),
                        ], binaryen.none),
                    ),
                    // Exponent part ('e' = 0x65, 'E' = 0x45 -> (ch | 0x20) === 0x65)
                    mod.if(
                        mod.i32.eq(mod.i32.or(mod.local.get(ch, i32), mod.i32.const(32)), mod.i32.const(101)),
                        mod.block(null, [
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                            mod.local.set(expNeg, mod.i32.const(0)),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(pos, i32), mod.local.get(len, i32)),
                                mod.block(null, [
                                    mod.local.set(ch, loadByteAt(mod.local.get(pos, i32))),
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
                            mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                            mod.local.set(digit, mod.i32.sub(loadByteAt(mod.local.get(pos, i32)), mod.i32.const(48))),
                            mod.br(failLbl, mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                            mod.block(expDone, [
                                mod.loop(expLp, mod.block(null, [
                                    mod.br(expDone, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                                    mod.local.set(digit, mod.i32.sub(loadByteAt(mod.local.get(pos, i32)), mod.i32.const(48))),
                                    mod.br(expDone, mod.i32.gt_u(mod.local.get(digit, i32), mod.i32.const(9))),
                                    mod.if(
                                        mod.i32.lt_s(mod.local.get(expVal, i32), mod.i32.const(10000)),
                                        mod.local.set(
                                            expVal,
                                            mod.i32.add(
                                                mod.i32.mul(mod.local.get(expVal, i32), mod.i32.const(10)),
                                                mod.local.get(digit, i32),
                                            ),
                                        ),
                                    ),
                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                    mod.br(expLp),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.if(
                                mod.local.get(expNeg, i32),
                                mod.local.set(expVal, mod.i32.sub(mod.i32.const(0), mod.local.get(expVal, i32))),
                            ),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),
        ];

        if (isDom) {
            stmts.push(
                mod.if(
                    mod.i64.eqz(mod.local.get(mant, i64)),
                    mod.block(null, [
                        mod.local.set(
                            numVal,
                            mod.if(mod.local.get(numNeg, i32), mod.f64.const(-0.0), mod.f64.const(0.0)),
                        ),
                        mod.local.set(isInt, mod.i32.const(1)),
                    ], binaryen.none),
                    mod.block(null, [
                        mod.local.set(numVal, mod.f64.convert_s.i64(mod.local.get(mant, i64))),
                        mod.local.set(totalExp, mod.i32.add(mod.local.get(decExp, i32), mod.local.get(expVal, i32))),
                        mod.if(
                            mod.i32.eqz(mod.local.get(totalExp, i32)),
                            // Integer fast path (<= 18 digits, totalExp === 0): skip pow10, abs, floor, eq
                            mod.block(null, [
                                mod.if(
                                    mod.local.get(numNeg, i32),
                                    mod.local.set(numVal, mod.f64.neg(mod.local.get(numVal, f64))),
                                ),
                                mod.local.set(isInt, mod.i32.const(1)),
                            ], binaryen.none),
                            mod.block(null, [
                                mod.if(
                                    mod.i32.gt_s(mod.local.get(totalExp, i32), mod.i32.const(0)),
                                    mod.if(
                                        mod.i32.gt_s(mod.local.get(totalExp, i32), mod.i32.const(325)),
                                        mod.local.set(numVal, mod.f64.const(Infinity)),
                                        mod.block(null, [
                                            mod.if(
                                                mod.i32.ge_s(mod.local.get(totalExp, i32), mod.i32.const(22)),
                                                mod.loop(posScaleLp, mod.block(null, [
                                                    mod.local.set(numVal, mod.f64.mul(mod.local.get(numVal, f64), mod.f64.const(1e22))),
                                                    mod.local.set(totalExp, mod.i32.sub(mod.local.get(totalExp, i32), mod.i32.const(22))),
                                                    mod.br(posScaleLp, mod.i32.ge_s(mod.local.get(totalExp, i32), mod.i32.const(22))),
                                                ], binaryen.none)),
                                            ),
                                            mod.if(
                                                mod.i32.gt_s(mod.local.get(totalExp, i32), mod.i32.const(0)),
                                                mod.block(null, [
                                                    emitPow10(mod, mod.local.get(totalExp, i32), p10, pBase, pExp, `${pfx}_p10_pos`),
                                                    mod.local.set(numVal, mod.f64.mul(mod.local.get(numVal, f64), mod.local.get(p10, f64))),
                                                ], binaryen.none),
                                            ),
                                        ], binaryen.none),
                                    ),
                                    mod.block(null, [
                                        mod.local.set(absExp, mod.i32.sub(mod.i32.const(0), mod.local.get(totalExp, i32))),
                                        mod.if(
                                            mod.i32.gt_s(mod.local.get(absExp, i32), mod.i32.const(345)),
                                            mod.local.set(numVal, mod.f64.const(0.0)),
                                            mod.block(null, [
                                                mod.if(
                                                    mod.i32.ge_s(mod.local.get(absExp, i32), mod.i32.const(22)),
                                                    mod.loop(negScaleLp, mod.block(null, [
                                                        mod.local.set(numVal, mod.f64.div(mod.local.get(numVal, f64), mod.f64.const(1e22))),
                                                        mod.local.set(absExp, mod.i32.sub(mod.local.get(absExp, i32), mod.i32.const(22))),
                                                        mod.br(negScaleLp, mod.i32.ge_s(mod.local.get(absExp, i32), mod.i32.const(22))),
                                                    ], binaryen.none)),
                                                ),
                                                mod.if(
                                                    mod.i32.gt_s(mod.local.get(absExp, i32), mod.i32.const(0)),
                                                    mod.block(null, [
                                                        emitPow10(mod, mod.local.get(absExp, i32), p10, pBase, pExp, `${pfx}_p10_neg`),
                                                        mod.local.set(numVal, mod.f64.div(mod.local.get(numVal, f64), mod.local.get(p10, f64))),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none),
                                ),
                                mod.if(
                                    mod.local.get(numNeg, i32),
                                    mod.local.set(numVal, mod.f64.neg(mod.local.get(numVal, f64))),
                                ),
                                mod.local.set(
                                    isInt,
                                    mod.i32.and(
                                        mod.f64.le(mod.f64.abs(mod.local.get(numVal, f64)), mod.f64.const(MAX_FINITE_F64)),
                                        mod.f64.eq(mod.f64.floor(mod.local.get(numVal, f64)), mod.local.get(numVal, f64)),
                                    ),
                                ),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                ),
                emitAllocNode(JSON_TAG_NUMBER, mod.local.get(isInt, i32), mod.local.get(numVal, f64)),
                mod.local.set(curVal, mod.local.get(nodePtr, i32)),
            );
        }

        stmts.push(mod.local.set(state, mod.i32.const(1))); // AFTER_VALUE
        return mod.block(null, stmts, binaryen.none);
    };

    // Attach completed value to top array/object container (DOM mode)
    const emitAttachToArray = (): binaryen.ExpressionRef =>
        isDom
            ? mod.block(null, [
                mod.local.set(nodePtr, mod.i32.load(0, 0, mod.local.get(framePtr, i32))),
                mod.local.set(bufPtr, mod.i32.load(8, 0, mod.local.get(framePtr, i32))),
                mod.local.set(count, mod.i32.load(12, 0, mod.local.get(framePtr, i32))),
                mod.local.set(cap, mod.i32.load(16, 0, mod.local.get(framePtr, i32))),
                mod.if(
                    mod.i32.ge_s(mod.local.get(count, i32), mod.local.get(cap, i32)),
                    mod.block(null, [
                        mod.local.set(
                            newCap,
                            mod.if(
                                mod.i32.eqz(mod.local.get(cap, i32)),
                                mod.i32.const(INITIAL_CONTAINER_CAP),
                                mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1)),
                            ),
                        ),
                        mod.local.set(
                            newBuf,
                            mod.call("__alloc", [
                                mod.i32.add(mod.i32.const(4), mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(2))),
                            ], i32),
                        ),
                        mod.if(
                            mod.i32.gt_s(mod.local.get(count, i32), mod.i32.const(0)),
                            mod.mem.copy(
                                mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                                mod.i32.add(mod.local.get(bufPtr, i32), mod.i32.const(4)),
                                mod.i32.shl(mod.local.get(count, i32), mod.i32.const(2)),
                            ),
                        ),
                        mod.local.set(bufPtr, mod.local.get(newBuf, i32)),
                        mod.local.set(cap, mod.local.get(newCap, i32)),
                        mod.i32.store(8, 0, mod.local.get(framePtr, i32), mod.local.get(bufPtr, i32)),
                        mod.i32.store(16, 0, mod.local.get(framePtr, i32), mod.local.get(cap, i32)),
                        mod.i32.store(4, 0, mod.local.get(nodePtr, i32), mod.local.get(bufPtr, i32)),
                    ], binaryen.none),
                ),
                mod.i32.store(
                    4, 0,
                    mod.i32.add(mod.local.get(bufPtr, i32), mod.i32.shl(mod.local.get(count, i32), mod.i32.const(2))),
                    mod.local.get(curVal, i32),
                ),
                mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                mod.i32.store(0, 0, mod.local.get(bufPtr, i32), mod.local.get(count, i32)),
                mod.i32.store(12, 0, mod.local.get(framePtr, i32), mod.local.get(count, i32)),
            ], binaryen.none)
            : mod.nop();

    const emitAttachToObject = (): binaryen.ExpressionRef => {
        if (!isDom) return mod.nop();
        const dupDone = `${pfx}_dup_done`;
        const dupLp = `${pfx}_dup_lp`;
        return mod.block(null, [
            mod.local.set(nodePtr, mod.i32.load(0, 0, mod.local.get(framePtr, i32))),
            mod.local.set(bufPtr, mod.i32.load(8, 0, mod.local.get(framePtr, i32))),
            mod.local.set(count, mod.i32.load(12, 0, mod.local.get(framePtr, i32))),
            mod.local.set(cap, mod.i32.load(16, 0, mod.local.get(framePtr, i32))),
            mod.local.set(keyPtr, mod.i32.load(20, 0, mod.local.get(framePtr, i32))),
            // Deduplicate: if key already exists, overwrite value in place (last-key-wins, preserving insertion order)
            mod.local.set(foundDup, mod.i32.const(0)),
            mod.if(
                mod.i32.gt_s(mod.local.get(count, i32), mod.i32.const(0)),
                mod.block(null, [
                    emitHoistKeyHeader(mod, keyPtr, keyLen, keyW0),
                    mod.local.set(scanPtr, mod.i32.add(mod.local.get(bufPtr, i32), mod.i32.const(4))),
                    mod.local.set(scanEnd, mod.i32.add(mod.local.get(scanPtr, i32), mod.i32.shl(mod.local.get(count, i32), mod.i32.const(3)))),
                    mod.block(dupDone, [
                        mod.loop(dupLp, mod.block(null, [
                            mod.br(dupDone, mod.i32.ge_u(mod.local.get(scanPtr, i32), mod.local.get(scanEnd, i32))),
                            mod.local.set(entryKey, mod.i32.load(0, 0, mod.local.get(scanPtr, i32))),
                            emitIfKeyEquals(
                                mod,
                                entryKey,
                                keyPtr,
                                keyLen,
                                keyW0,
                                eqEnd,
                                eqIdx,
                                `${pfx}_dup`,
                                mod.block(null, [
                                    mod.i32.store(4, 0, mod.local.get(scanPtr, i32), mod.local.get(curVal, i32)),
                                    mod.local.set(foundDup, mod.i32.const(1)),
                                    mod.br(dupDone),
                                ], binaryen.none),
                            ),
                            mod.local.set(scanPtr, mod.i32.add(mod.local.get(scanPtr, i32), mod.i32.const(8))),
                            mod.br(dupLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
            mod.if(
                mod.i32.eqz(mod.local.get(foundDup, i32)),
                mod.block(null, [
                    mod.if(
                        mod.i32.ge_s(mod.local.get(count, i32), mod.local.get(cap, i32)),
                        mod.block(null, [
                            mod.local.set(
                                newCap,
                                mod.if(
                                    mod.i32.eqz(mod.local.get(cap, i32)),
                                    mod.i32.const(INITIAL_CONTAINER_CAP),
                                    mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1)),
                                ),
                            ),
                            mod.local.set(
                                newBuf,
                                mod.call("__alloc", [
                                    mod.i32.add(mod.i32.const(4), mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(3))),
                                ], i32),
                            ),
                            mod.if(
                                mod.i32.gt_s(mod.local.get(count, i32), mod.i32.const(0)),
                                mod.mem.copy(
                                    mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                                    mod.i32.add(mod.local.get(bufPtr, i32), mod.i32.const(4)),
                                    mod.i32.shl(mod.local.get(count, i32), mod.i32.const(3)),
                                ),
                            ),
                            mod.local.set(bufPtr, mod.local.get(newBuf, i32)),
                            mod.local.set(cap, mod.local.get(newCap, i32)),
                            mod.i32.store(8, 0, mod.local.get(framePtr, i32), mod.local.get(bufPtr, i32)),
                            mod.i32.store(16, 0, mod.local.get(framePtr, i32), mod.local.get(cap, i32)),
                            mod.i32.store(4, 0, mod.local.get(nodePtr, i32), mod.local.get(bufPtr, i32)),
                        ], binaryen.none),
                    ),
                    mod.i32.store(
                        4, 0,
                        mod.i32.add(mod.local.get(bufPtr, i32), mod.i32.shl(mod.local.get(count, i32), mod.i32.const(3))),
                        mod.local.get(keyPtr, i32),
                    ),
                    mod.i32.store(
                        8, 0,
                        mod.i32.add(mod.local.get(bufPtr, i32), mod.i32.shl(mod.local.get(count, i32), mod.i32.const(3))),
                        mod.local.get(curVal, i32),
                    ),
                    mod.local.set(count, mod.i32.add(mod.local.get(count, i32), mod.i32.const(1))),
                    mod.i32.store(0, 0, mod.local.get(bufPtr, i32), mod.local.get(count, i32)),
                    mod.i32.store(12, 0, mod.local.get(framePtr, i32), mod.local.get(count, i32)),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    // Main Iterative Parser Loop
    const expectValueBranch = mod.block(null, [
        emitSkipWs("val"),
        mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
        // '"' - string value (ch already holds loadByteAt(pos) from emitSkipWs)
        mod.if(
            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x22)),
            mod.block(null, [
                mod.local.set(parsingKey, mod.i32.const(0)),
                mod.local.set(state, mod.i32.const(3)), // DO_STRING
            ], binaryen.none),
            // '{' - object
            mod.if(
                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x7B)),
                mod.block(null, [
                    ...(isDom ? [emitAllocNode(JSON_TAG_OBJECT, mod.i32.const(0), mod.f64.const(0.0))] : []),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                    emitSkipWs("obj_open"),
                    mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                    mod.if(
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x7D)), // '}'
                        mod.block(null, [
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                            ...(isDom ? [mod.local.set(curVal, mod.local.get(nodePtr, i32))] : []),
                            mod.local.set(state, mod.i32.const(1)), // AFTER_VALUE
                        ], binaryen.none),
                        mod.block(null, [
                            emitPushFrame(JSON_TAG_OBJECT),
                            mod.local.set(state, mod.i32.const(2)), // EXPECT_KEY
                        ], binaryen.none),
                    ),
                ], binaryen.none),
                // '[' - array
                mod.if(
                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x5B)),
                    mod.block(null, [
                        ...(isDom ? [emitAllocNode(JSON_TAG_ARRAY, mod.i32.const(0), mod.f64.const(0.0))] : []),
                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                        emitSkipWs("arr_open"),
                        mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                        mod.if(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x5D)), // ']'
                            mod.block(null, [
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                                ...(isDom ? [mod.local.set(curVal, mod.local.get(nodePtr, i32))] : []),
                                mod.local.set(state, mod.i32.const(1)), // AFTER_VALUE
                            ], binaryen.none),
                            mod.block(null, [
                                emitPushFrame(JSON_TAG_ARRAY),
                                mod.local.set(state, mod.i32.const(0)), // EXPECT_VALUE
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                    // 't' - true (1-load match: "true" LE = 0x65757274)
                    mod.if(
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(116)),
                        mod.block(null, [
                            mod.br(failLbl, mod.i32.gt_s(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(4)), mod.local.get(len, i32))),
                            mod.br(
                                failLbl,
                                mod.i32.ne(
                                    mod.i32.load(0, 0, mod.i32.add(mod.local.get(base, i32), mod.local.get(pos, i32))),
                                    mod.i32.const(0x65757274),
                                ),
                            ),
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(4))),
                            ...(isDom
                                ? [
                                    emitAllocNode(JSON_TAG_BOOL, mod.i32.const(1), mod.f64.const(0.0)),
                                    mod.local.set(curVal, mod.local.get(nodePtr, i32)),
                                ]
                                : []),
                            mod.local.set(state, mod.i32.const(1)),
                        ], binaryen.none),
                        // 'f' - false (1-load match: "alse" LE = 0x65736C61)
                        mod.if(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(102)),
                            mod.block(null, [
                                mod.br(failLbl, mod.i32.gt_s(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(5)), mod.local.get(len, i32))),
                                mod.br(
                                    failLbl,
                                    mod.i32.ne(
                                        mod.i32.load(1, 0, mod.i32.add(mod.local.get(base, i32), mod.local.get(pos, i32))),
                                        mod.i32.const(0x65736C61),
                                    ),
                                ),
                                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(5))),
                                ...(isDom
                                    ? [
                                        emitAllocNode(JSON_TAG_BOOL, mod.i32.const(0), mod.f64.const(0.0)),
                                        mod.local.set(curVal, mod.local.get(nodePtr, i32)),
                                    ]
                                    : []),
                                mod.local.set(state, mod.i32.const(1)),
                            ], binaryen.none),
                            // 'n' - null (1-load match: "null" LE = 0x6C6C756E)
                            mod.if(
                                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(110)),
                                mod.block(null, [
                                    mod.br(failLbl, mod.i32.gt_s(mod.i32.add(mod.local.get(pos, i32), mod.i32.const(4)), mod.local.get(len, i32))),
                                    mod.br(
                                        failLbl,
                                        mod.i32.ne(
                                            mod.i32.load(0, 0, mod.i32.add(mod.local.get(base, i32), mod.local.get(pos, i32))),
                                            mod.i32.const(0x6C6C756E),
                                        ),
                                    ),
                                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(4))),
                                    ...(isDom
                                        ? [
                                            emitAllocNode(JSON_TAG_NULL, mod.i32.const(0), mod.f64.const(0.0)),
                                            mod.local.set(curVal, mod.local.get(nodePtr, i32)),
                                        ]
                                        : []),
                                    mod.local.set(state, mod.i32.const(1)),
                                ], binaryen.none),
                                // Number ('-' or '0'..'9')
                                emitParseNumber(),
                            ),
                        ),
                    ),
                ),
            ),
        ),
    ], binaryen.none);

    const afterValueBranch = mod.block(null, [
        mod.br(mainDoneLbl, mod.i32.eqz(mod.local.get(depth, i32))),
        mod.local.set(
            framePtr,
            mod.i32.add(
                mod.local.get(stackPtr, i32),
                mod.i32.mul(mod.i32.sub(mod.local.get(depth, i32), mod.i32.const(1)), mod.i32.const(frameSize)),
            ),
        ),
        mod.local.set(
            frameKind,
            isDom
                ? mod.i32.load(4, 0, mod.local.get(framePtr, i32))
                : mod.i32.load(0, 0, mod.local.get(framePtr, i32)),
        ),
        mod.if(
            mod.i32.eq(mod.local.get(frameKind, i32), mod.i32.const(JSON_TAG_ARRAY)),
            // Top container is an array
            mod.block(null, [
                emitAttachToArray(),
                emitSkipWs("arr_sep"),
                mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                mod.if(
                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x2C)), // ','
                    mod.block(null, [
                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                        mod.local.set(state, mod.i32.const(0)), // EXPECT_VALUE
                    ], binaryen.none),
                    mod.if(
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x5D)), // ']'
                        mod.block(null, [
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                            ...(isDom ? [mod.local.set(curVal, mod.i32.load(0, 0, mod.local.get(framePtr, i32)))] : []),
                            mod.local.set(depth, mod.i32.sub(mod.local.get(depth, i32), mod.i32.const(1))),
                            mod.local.set(state, mod.i32.const(1)), // AFTER_VALUE
                        ], binaryen.none),
                        mod.br(failLbl),
                    ),
                ),
            ], binaryen.none),
            // Top container is an object
            mod.block(null, [
                emitAttachToObject(),
                emitSkipWs("obj_sep"),
                mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
                mod.if(
                    mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x2C)), // ','
                    mod.block(null, [
                        mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                        mod.local.set(state, mod.i32.const(2)), // EXPECT_KEY
                    ], binaryen.none),
                    mod.if(
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x7D)), // '}'
                        mod.block(null, [
                            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                            ...(isDom ? [mod.local.set(curVal, mod.i32.load(0, 0, mod.local.get(framePtr, i32)))] : []),
                            mod.local.set(depth, mod.i32.sub(mod.local.get(depth, i32), mod.i32.const(1))),
                            mod.local.set(state, mod.i32.const(1)), // AFTER_VALUE
                        ], binaryen.none),
                        mod.br(failLbl),
                    ),
                ),
            ], binaryen.none),
        ),
    ], binaryen.none);

    const expectKeyBranch = mod.block(null, [
        emitSkipWs("key"),
        mod.br(failLbl, mod.i32.ge_s(mod.local.get(pos, i32), mod.local.get(len, i32))),
        mod.br(failLbl, mod.i32.ne(mod.local.get(ch, i32), mod.i32.const(0x22))), // '"'
        mod.local.set(parsingKey, mod.i32.const(1)),
        mod.local.set(state, mod.i32.const(3)), // DO_STRING
    ], binaryen.none);

    const expr = mod.block(failLbl, [
        mod.local.set(ok, mod.i32.const(0)),
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(strPtrParam, i32))),
        mod.local.set(swarLimit, mod.i32.sub(mod.local.get(len, i32), mod.i32.const(8))),
        mod.local.set(base, mod.i32.add(mod.local.get(strPtrParam, i32), mod.i32.const(4))),
        mod.local.set(pos, mod.i32.const(0)),
        mod.local.set(depth, mod.i32.const(0)),
        mod.local.set(stackPtr, mod.i32.const(0)),
        mod.local.set(stackCap, mod.i32.const(0)),
        mod.local.set(state, mod.i32.const(0)),
        mod.block(mainDoneLbl, [
            mod.loop(mainLoopLbl, mod.block(null, [
                mod.if(
                    mod.i32.eq(mod.local.get(state, i32), mod.i32.const(1)),
                    afterValueBranch,
                    mod.block(null, [
                        mod.if(
                            mod.i32.eqz(mod.local.get(state, i32)),
                            expectValueBranch,
                            mod.if(
                                mod.i32.eq(mod.local.get(state, i32), mod.i32.const(2)),
                                expectKeyBranch,
                            ),
                        ),
                        // Fall straight through into string parsing in the same iteration (saves ~40% of loop dispatches)
                        mod.if(
                            mod.i32.eq(mod.local.get(state, i32), mod.i32.const(3)),
                            emitParseStringAndDispatch(),
                        ),
                    ], binaryen.none),
                ),
                mod.br(mainLoopLbl),
            ], binaryen.none)),
        ], binaryen.none),
        emitSkipWs("tail"),
        mod.br(failLbl, mod.i32.ne(mod.local.get(pos, i32), mod.local.get(len, i32))),
        ...(isDom ? [mod.local.set(rootNode, mod.local.get(curVal, i32))] : []),
        mod.local.set(ok, mod.i32.const(1)),
    ], binaryen.none);

    return { expr, okLocal: ok, rootNodeLocal: rootNode, inputLenLocal: len };
}

// =============================================================================
// 1. json_parse(strPtr: i32) -> i32 (Result<Int, String>)
// =============================================================================

/**
 * Generate the pure-WASM `json_parse(strPtr: i32) -> i32` builtin.
 * Parses an RFC 8259 JSON string into linear-memory DOM nodes and returns
 * `Ok(nodePtr)` on success or `Err("Invalid JSON")` on failure.
 */
export function generateJsonDomParse(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const strPtr = 0;
    const L = new LocalAlloc(1);
    const parsed = emitJsonParserCore(mod, L, strPtr, "dom", "jd");
    const resPtr = L.i32();
    const errStr = L.i32();

    const body = mod.block(null, [
        parsed.expr,
        mod.if(
            mod.local.get(parsed.okLocal, i32),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
                mod.i32.store(8, 0, mod.local.get(resPtr, i32), mod.local.get(parsed.rootNodeLocal, i32)),
            ], binaryen.none),
            mod.block(null, [
                emitAllocAsciiString(mod, errStr, "Invalid JSON"),
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(resPtr, i32), mod.local.get(errStr, i32)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("json_parse", binaryen.createType([i32]), i32, L.vars, body);
}

// =============================================================================
// 2. jsonParse(strPtr: i32) -> i32 (Result<String, String>)
// =============================================================================

/**
 * Generate the pure-WASM `jsonParse(strPtr: i32) -> i32` builtin.
 * Validates an RFC 8259 JSON string without allocating DOM nodes; returns
 * `Ok(strPtr)` on valid JSON or `Err("Invalid JSON")` on failure.
 */
export function generateJsonParse(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const strPtr = 0;
    const L = new LocalAlloc(1);
    const parsed = emitJsonParserCore(mod, L, strPtr, "validate", "jv");
    const resPtr = L.i32();
    const errStr = L.i32();

    const body = mod.block(null, [
        parsed.expr,
        mod.if(
            mod.local.get(parsed.okLocal, i32),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
                mod.i32.store(8, 0, mod.local.get(resPtr, i32), mod.local.get(strPtr, i32)),
            ], binaryen.none),
            mod.block(null, [
                emitAllocAsciiString(mod, errStr, "Invalid JSON"),
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(resPtr, i32), mod.local.get(errStr, i32)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("jsonParse", binaryen.createType([i32]), i32, L.vars, body);
}

// =============================================================================
// Shared Iterative RFC 8259 JSON DOM Serializer
// =============================================================================
// Used by both `jsonStringify` and `json_to_string`. Serializes any linear-
// memory JSON DOM node (built via builders or parsed via `json_parse`) to a
// compact RFC 8259 JSON string using an explicit heap-allocated traversal
// stack (zero WASM recursion) and geometric 2x output buffer growth.

interface SerializedCoreResult {
    expr: binaryen.ExpressionRef;
    outPtrLocal: number;
}

function emitJsonSerializerCore(
    mod: binaryen.Module,
    L: LocalAlloc,
    rootNodeExpr: binaryen.ExpressionRef,
    initialCapExpr: binaryen.ExpressionRef,
): SerializedCoreResult {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;

    // Output buffer locals
    const outPtr = L.i32();
    const outLen = L.i32();
    const outCap = L.i32();
    const newOutCap = L.i32();
    const newOutPtr = L.i32();
    const needExtra = L.i32();

    // Iterative serializer stack locals (16 bytes/frame: +0 kind, +4 bufPtr, +8 count, +12 idx)
    const serStackPtr = L.i32();
    const serStackCap = L.i32();
    const serDepth = L.i32();
    const serFramePtr = L.i32();
    const serNewCap = L.i32();
    const serNewStack = L.i32();
    const serMode = L.i32(); // 0=EMIT_NODE, 1=STEP_CONTAINER, 2=ESCAPE_STRING
    const afterEscMode = L.i32(); // 1=STEP_CONTAINER (after string value), 3=COLON_THEN_NODE (after object key)
    const curNode = L.i32();
    const nodeTag = L.i32();
    const nodeAux = L.i32();
    const fKind = L.i32();
    const fBuf = L.i32();
    const fCount = L.i32();
    const fIdx = L.i32();

    // String escape locals
    const escStrPtr = L.i32();
    const escLen = L.i32();
    const escIdx = L.i32();
    const escRunStart = L.i32();
    const escRunLen = L.i32();
    const escSwarLimit = L.i32();
    const escSwarW = L.i64();
    const escByte = L.i32();
    const hexNibble = L.i32();

    // Shortest-round-trip f64 formatting locals
    const digScratch = L.i32();
    const fx = L.f64();
    const fax = L.f64();
    const fScaled = L.f64();
    const fIsNeg = L.i32();
    const fExp10 = L.i32();
    const fD = L.i32();
    const fShift = L.i32();
    const fP10 = L.f64();
    const fPBase = L.f64();
    const fPExp = L.i32();
    const fCand = L.i64();
    const fFound = L.i32();
    const fNumDigits = L.i32();
    const fTmp64 = L.i64();
    const fScratchPos = L.i32();
    const fN = L.i32();
    const fI = L.i32();
    const fAbsExp = L.i32();

    /** Ensure at least `extraExpr` additional bytes fit in `outPtr`. */
    const emitEnsureCap = (extraExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => mod.block(null, [
        mod.local.set(needExtra, mod.i32.add(mod.local.get(outLen, i32), extraExpr)),
        mod.if(
            mod.i32.gt_s(mod.local.get(needExtra, i32), mod.local.get(outCap, i32)),
            mod.block(null, [
                mod.local.set(newOutCap, mod.i32.shl(mod.local.get(outCap, i32), mod.i32.const(1))),
                mod.if(
                    mod.i32.lt_s(mod.local.get(newOutCap, i32), mod.local.get(needExtra, i32)),
                    mod.local.set(newOutCap, mod.i32.add(mod.local.get(needExtra, i32), mod.i32.const(64))),
                ),
                mod.local.set(
                    newOutPtr,
                    mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(newOutCap, i32))], i32),
                ),
                mod.if(
                    mod.i32.gt_s(mod.local.get(outLen, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(newOutPtr, i32), mod.i32.const(4)),
                        mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)),
                        mod.local.get(outLen, i32),
                    ),
                ),
                mod.local.set(outPtr, mod.local.get(newOutPtr, i32)),
                mod.local.set(outCap, mod.local.get(newOutCap, i32)),
            ], binaryen.none),
        ),
    ], binaryen.none);

    const emitAppendByteUnchecked = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => mod.block(null, [
        mod.i32.store8(
            4, 0,
            mod.i32.add(mod.local.get(outPtr, i32), mod.local.get(outLen, i32)),
            byteExpr,
        ),
        mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))),
    ], binaryen.none);

    const emitAppendByte = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => mod.block(null, [
        emitEnsureCap(mod.i32.const(1)),
        emitAppendByteUnchecked(byteExpr),
    ], binaryen.none);

    const emitAppendAscii = (text: string): binaryen.ExpressionRef => {
        const stmts: binaryen.ExpressionRef[] = [emitEnsureCap(mod.i32.const(text.length))];
        for (let idx = 0; idx < text.length; idx++) {
            stmts.push(emitAppendByteUnchecked(mod.i32.const(text.charCodeAt(idx))));
        }
        return mod.block(null, stmts, binaryen.none);
    };

    const emitPushSerFrame = (
        kindConst: number,
        bufExpr: binaryen.ExpressionRef,
        countExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef => mod.block(null, [
        mod.if(
            mod.i32.ge_s(mod.local.get(serDepth, i32), mod.local.get(serStackCap, i32)),
            mod.block(null, [
                mod.local.set(
                    serNewCap,
                    mod.if(
                        mod.i32.eqz(mod.local.get(serStackCap, i32)),
                        mod.i32.const(INITIAL_STACK_CAP),
                        mod.i32.shl(mod.local.get(serStackCap, i32), mod.i32.const(1)),
                    ),
                ),
                mod.local.set(
                    serNewStack,
                    mod.call("__alloc", [mod.i32.shl(mod.local.get(serNewCap, i32), mod.i32.const(4))], i32),
                ),
                mod.if(
                    mod.i32.gt_s(mod.local.get(serDepth, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.local.get(serNewStack, i32),
                        mod.local.get(serStackPtr, i32),
                        mod.i32.shl(mod.local.get(serDepth, i32), mod.i32.const(4)),
                    ),
                ),
                mod.local.set(serStackPtr, mod.local.get(serNewStack, i32)),
                mod.local.set(serStackCap, mod.local.get(serNewCap, i32)),
            ], binaryen.none),
        ),
        mod.local.set(
            serFramePtr,
            mod.i32.add(
                mod.local.get(serStackPtr, i32),
                mod.i32.shl(mod.local.get(serDepth, i32), mod.i32.const(4)),
            ),
        ),
        mod.i32.store(0, 0, mod.local.get(serFramePtr, i32), mod.i32.const(kindConst)),
        mod.i32.store(4, 0, mod.local.get(serFramePtr, i32), bufExpr),
        mod.i32.store(8, 0, mod.local.get(serFramePtr, i32), countExpr),
        mod.i32.store(12, 0, mod.local.get(serFramePtr, i32), mod.i32.const(0)),
        mod.local.set(serDepth, mod.i32.add(mod.local.get(serDepth, i32), mod.i32.const(1))),
    ], binaryen.none);

    /** Append shortest-round-trip decimal representation of `fx` into `outPtr`. */
    const emitAppendF64 = (): binaryen.ExpressionRef => {
        const getDigit = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
            mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(digScratch, i32), idxExpr));

        return mod.block("__jsf_done", [
            // Non-finite numbers (NaN / ±Infinity) serialize as "null" per ECMA-262 JSON.stringify
            mod.if(
                mod.i32.or(
                    mod.f64.ne(mod.local.get(fx, f64), mod.local.get(fx, f64)),
                    mod.f64.gt(mod.f64.abs(mod.local.get(fx, f64)), mod.f64.const(MAX_FINITE_F64)),
                ),
                mod.block(null, [
                    emitAppendAscii("null"),
                    mod.br("__jsf_done"),
                ], binaryen.none),
            ),
            // +0.0 or -0.0 -> "0"
            mod.if(
                mod.f64.eq(mod.local.get(fx, f64), mod.f64.const(0.0)),
                mod.block(null, [
                    emitAppendByte(mod.i32.const(48)),
                    mod.br("__jsf_done"),
                ], binaryen.none),
            ),

            mod.local.set(fIsNeg, mod.f64.lt(mod.local.get(fx, f64), mod.f64.const(0.0))),
            mod.local.set(fax, mod.f64.abs(mod.local.get(fx, f64))),
            mod.local.set(fScaled, mod.local.get(fax, f64)),
            mod.local.set(fExp10, mod.i32.const(0)),

            // Normalize fScaled into [1.0, 10.0)
            mod.if(
                mod.f64.ge(mod.local.get(fScaled, f64), mod.f64.const(1e16)),
                mod.loop("__jsf_hi16", mod.block(null, [
                    mod.local.set(fScaled, mod.f64.div(mod.local.get(fScaled, f64), mod.f64.const(1e16))),
                    mod.local.set(fExp10, mod.i32.add(mod.local.get(fExp10, i32), mod.i32.const(16))),
                    mod.br("__jsf_hi16", mod.f64.ge(mod.local.get(fScaled, f64), mod.f64.const(1e16))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.ge(mod.local.get(fScaled, f64), mod.f64.const(1e4)),
                mod.loop("__jsf_hi4", mod.block(null, [
                    mod.local.set(fScaled, mod.f64.div(mod.local.get(fScaled, f64), mod.f64.const(1e4))),
                    mod.local.set(fExp10, mod.i32.add(mod.local.get(fExp10, i32), mod.i32.const(4))),
                    mod.br("__jsf_hi4", mod.f64.ge(mod.local.get(fScaled, f64), mod.f64.const(1e4))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.ge(mod.local.get(fScaled, f64), mod.f64.const(10.0)),
                mod.loop("__jsf_hi1", mod.block(null, [
                    mod.local.set(fScaled, mod.f64.div(mod.local.get(fScaled, f64), mod.f64.const(10.0))),
                    mod.local.set(fExp10, mod.i32.add(mod.local.get(fExp10, i32), mod.i32.const(1))),
                    mod.br("__jsf_hi1", mod.f64.ge(mod.local.get(fScaled, f64), mod.f64.const(10.0))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.lt(mod.local.get(fScaled, f64), mod.f64.const(1e-16)),
                mod.loop("__jsf_lo16", mod.block(null, [
                    mod.local.set(fScaled, mod.f64.mul(mod.local.get(fScaled, f64), mod.f64.const(1e16))),
                    mod.local.set(fExp10, mod.i32.sub(mod.local.get(fExp10, i32), mod.i32.const(16))),
                    mod.br("__jsf_lo16", mod.f64.lt(mod.local.get(fScaled, f64), mod.f64.const(1e-16))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.lt(mod.local.get(fScaled, f64), mod.f64.const(1e-4)),
                mod.loop("__jsf_lo4", mod.block(null, [
                    mod.local.set(fScaled, mod.f64.mul(mod.local.get(fScaled, f64), mod.f64.const(1e4))),
                    mod.local.set(fExp10, mod.i32.sub(mod.local.get(fExp10, i32), mod.i32.const(4))),
                    mod.br("__jsf_lo4", mod.f64.lt(mod.local.get(fScaled, f64), mod.f64.const(1e-4))),
                ], binaryen.none)),
            ),
            mod.if(
                mod.f64.lt(mod.local.get(fScaled, f64), mod.f64.const(1.0)),
                mod.loop("__jsf_lo1", mod.block(null, [
                    mod.local.set(fScaled, mod.f64.mul(mod.local.get(fScaled, f64), mod.f64.const(10.0))),
                    mod.local.set(fExp10, mod.i32.sub(mod.local.get(fExp10, i32), mod.i32.const(1))),
                    mod.br("__jsf_lo1", mod.f64.lt(mod.local.get(fScaled, f64), mod.f64.const(1.0))),
                ], binaryen.none)),
            ),

            // Find shortest significant decimal integer (1..17 digits) that round-trips to fax
            mod.local.set(fFound, mod.i32.const(0)),
            mod.local.set(fCand, i64Const(mod, 0n)),
            mod.local.set(fD, mod.i32.const(1)),
            mod.block("__jsf_find_done", [
                mod.loop("__jsf_find_lp", mod.block(null, [
                    mod.local.set(fShift, mod.i32.sub(mod.i32.sub(mod.local.get(fD, i32), mod.i32.const(1)), mod.local.get(fExp10, i32))),
                    mod.if(
                        mod.i32.and(
                            mod.i32.ge_s(mod.local.get(fShift, i32), mod.i32.const(0)),
                            mod.i32.le_s(mod.local.get(fShift, i32), mod.i32.const(22)),
                        ),
                        mod.block(null, [
                            emitPow10(mod, mod.local.get(fShift, i32), fP10, fPBase, fPExp, "__jsf_p10a"),
                            mod.local.set(fCand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.mul(mod.local.get(fax, f64), mod.local.get(fP10, f64))))),
                            mod.if(
                                mod.f64.eq(mod.f64.div(mod.f64.convert_s.i64(mod.local.get(fCand, i64)), mod.local.get(fP10, f64)), mod.local.get(fax, f64)),
                                mod.block(null, [
                                    mod.local.set(fFound, mod.i32.const(1)),
                                    mod.br("__jsf_find_done"),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.and(
                                mod.i32.lt_s(mod.local.get(fShift, i32), mod.i32.const(0)),
                                mod.i32.ge_s(mod.local.get(fShift, i32), mod.i32.const(-22)),
                            ),
                            mod.block(null, [
                                emitPow10(mod, mod.i32.sub(mod.i32.const(0), mod.local.get(fShift, i32)), fP10, fPBase, fPExp, "__jsf_p10b"),
                                mod.local.set(fCand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.div(mod.local.get(fax, f64), mod.local.get(fP10, f64))))),
                                mod.if(
                                    mod.f64.eq(mod.f64.mul(mod.f64.convert_s.i64(mod.local.get(fCand, i64)), mod.local.get(fP10, f64)), mod.local.get(fax, f64)),
                                    mod.block(null, [
                                        mod.local.set(fFound, mod.i32.const(1)),
                                        mod.br("__jsf_find_done"),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                            mod.block(null, [
                                emitPow10(mod, mod.i32.sub(mod.local.get(fD, i32), mod.i32.const(1)), fP10, fPBase, fPExp, "__jsf_p10c"),
                                mod.local.set(fCand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.mul(mod.local.get(fScaled, f64), mod.local.get(fP10, f64))))),
                                mod.if(
                                    mod.i32.or(
                                        mod.f64.eq(mod.f64.div(mod.f64.convert_s.i64(mod.local.get(fCand, i64)), mod.local.get(fP10, f64)), mod.local.get(fScaled, f64)),
                                        mod.i32.ge_s(mod.local.get(fD, i32), mod.i32.const(15)),
                                    ),
                                    mod.block(null, [
                                        mod.local.set(fFound, mod.i32.const(1)),
                                        mod.br("__jsf_find_done"),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ),
                    mod.local.set(fD, mod.i32.add(mod.local.get(fD, i32), mod.i32.const(1))),
                    mod.br("__jsf_find_lp", mod.i32.le_s(mod.local.get(fD, i32), mod.i32.const(17))),
                ], binaryen.none)),
            ], binaryen.none),

            mod.if(
                mod.i32.eqz(mod.local.get(fFound, i32)),
                mod.block(null, [
                    mod.local.set(fD, mod.i32.const(15)),
                    mod.local.set(fCand, mod.i64.trunc_s_sat.f64(mod.f64.nearest(mod.f64.mul(mod.local.get(fScaled, f64), mod.f64.const(1e14))))),
                ], binaryen.none),
            ),

            // Extract decimal digits into digScratch [0..23] (right-aligned at 24, then copied to 0)
            mod.local.set(fScratchPos, mod.i32.const(24)),
            mod.local.set(fTmp64, mod.local.get(fCand, i64)),
            mod.loop("__jsf_dig_lp", mod.block(null, [
                mod.local.set(fScratchPos, mod.i32.sub(mod.local.get(fScratchPos, i32), mod.i32.const(1))),
                mod.i32.store8(
                    0, 0,
                    mod.i32.add(mod.local.get(digScratch, i32), mod.local.get(fScratchPos, i32)),
                    mod.i32.add(
                        mod.i32.const(48),
                        mod.i32.wrap.i64(mod.i64.rem_s(mod.local.get(fTmp64, i64), i64Const(mod, 10n))),
                    ),
                ),
                mod.local.set(fTmp64, mod.i64.div_s(mod.local.get(fTmp64, i64), i64Const(mod, 10n))),
                mod.br("__jsf_dig_lp", mod.i64.gt_s(mod.local.get(fTmp64, i64), i64Const(mod, 0n))),
            ], binaryen.none)),
            mod.local.set(fNumDigits, mod.i32.sub(mod.i32.const(24), mod.local.get(fScratchPos, i32))),
            mod.if(
                mod.i32.gt_s(mod.local.get(fNumDigits, i32), mod.local.get(fD, i32)),
                mod.local.set(fExp10, mod.i32.add(mod.local.get(fExp10, i32), mod.i32.sub(mod.local.get(fNumDigits, i32), mod.local.get(fD, i32)))),
            ),
            mod.if(
                mod.i32.lt_s(mod.local.get(fNumDigits, i32), mod.local.get(fD, i32)),
                mod.local.set(fExp10, mod.i32.sub(mod.local.get(fExp10, i32), mod.i32.sub(mod.local.get(fD, i32), mod.local.get(fNumDigits, i32)))),
            ),
            mod.mem.copy(
                mod.local.get(digScratch, i32),
                mod.i32.add(mod.local.get(digScratch, i32), mod.local.get(fScratchPos, i32)),
                mod.local.get(fNumDigits, i32),
            ),
            // Trim trailing '0' digits (keep at least 1 digit)
            mod.block("__jsf_trim_done", [
                mod.loop("__jsf_trim_lp", mod.block(null, [
                    mod.br("__jsf_trim_done", mod.i32.le_s(mod.local.get(fNumDigits, i32), mod.i32.const(1))),
                    mod.br(
                        "__jsf_trim_done",
                        mod.i32.ne(getDigit(mod.i32.sub(mod.local.get(fNumDigits, i32), mod.i32.const(1))), mod.i32.const(48)),
                    ),
                    mod.local.set(fNumDigits, mod.i32.sub(mod.local.get(fNumDigits, i32), mod.i32.const(1))),
                    mod.br("__jsf_trim_lp"),
                ], binaryen.none)),
            ], binaryen.none),

            // Reserve 40 bytes in outPtr (max formatted f64 length <= 25 bytes)
            emitEnsureCap(mod.i32.const(40)),
            mod.if(mod.local.get(fIsNeg, i32), emitAppendByteUnchecked(mod.i32.const(45))),
            mod.local.set(fN, mod.i32.add(mod.local.get(fExp10, i32), mod.i32.const(1))),

            mod.if(
                mod.i32.and(
                    mod.i32.ge_s(mod.local.get(fExp10, i32), mod.i32.const(-6)),
                    mod.i32.le_s(mod.local.get(fExp10, i32), mod.i32.const(20)),
                ),
                // Fixed decimal notation
                mod.if(
                    mod.i32.le_s(mod.local.get(fNumDigits, i32), mod.local.get(fN, i32)),
                    mod.block(null, [
                        mod.mem.copy(
                            mod.i32.add(mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)),
                            mod.local.get(digScratch, i32),
                            mod.local.get(fNumDigits, i32),
                        ),
                        mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.local.get(fNumDigits, i32))),
                        mod.local.set(fI, mod.local.get(fNumDigits, i32)),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(fI, i32), mod.local.get(fN, i32)),
                            mod.loop("__jsf_z1", mod.block(null, [
                                emitAppendByteUnchecked(mod.i32.const(48)),
                                mod.local.set(fI, mod.i32.add(mod.local.get(fI, i32), mod.i32.const(1))),
                                mod.br("__jsf_z1", mod.i32.lt_s(mod.local.get(fI, i32), mod.local.get(fN, i32))),
                            ], binaryen.none)),
                        ),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(fN, i32), mod.i32.const(0)),
                        mod.block(null, [
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)),
                                mod.local.get(digScratch, i32),
                                mod.local.get(fN, i32),
                            ),
                            mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.local.get(fN, i32))),
                            emitAppendByteUnchecked(mod.i32.const(46)),
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)),
                                mod.i32.add(mod.local.get(digScratch, i32), mod.local.get(fN, i32)),
                                mod.i32.sub(mod.local.get(fNumDigits, i32), mod.local.get(fN, i32)),
                            ),
                            mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.sub(mod.local.get(fNumDigits, i32), mod.local.get(fN, i32)))),
                        ], binaryen.none),
                        mod.block(null, [
                            emitAppendByteUnchecked(mod.i32.const(48)),
                            emitAppendByteUnchecked(mod.i32.const(46)),
                            mod.local.set(fI, mod.i32.const(0)),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(fN, i32), mod.i32.const(0)),
                                mod.loop("__jsf_z2", mod.block(null, [
                                    emitAppendByteUnchecked(mod.i32.const(48)),
                                    mod.local.set(fI, mod.i32.add(mod.local.get(fI, i32), mod.i32.const(1))),
                                    mod.br("__jsf_z2", mod.i32.lt_s(mod.local.get(fI, i32), mod.i32.sub(mod.i32.const(0), mod.local.get(fN, i32)))),
                                ], binaryen.none)),
                            ),
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)),
                                mod.local.get(digScratch, i32),
                                mod.local.get(fNumDigits, i32),
                            ),
                            mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.local.get(fNumDigits, i32))),
                        ], binaryen.none),
                    ),
                ),
                // Scientific notation: d0 [. d1..dk] e (+|-) exp10
                mod.block(null, [
                    emitAppendByteUnchecked(getDigit(mod.i32.const(0))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(fNumDigits, i32), mod.i32.const(1)),
                        mod.block(null, [
                            emitAppendByteUnchecked(mod.i32.const(46)),
                            mod.mem.copy(
                                mod.i32.add(mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)),
                                mod.i32.add(mod.local.get(digScratch, i32), mod.i32.const(1)),
                                mod.i32.sub(mod.local.get(fNumDigits, i32), mod.i32.const(1)),
                            ),
                            mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.sub(mod.local.get(fNumDigits, i32), mod.i32.const(1)))),
                        ], binaryen.none),
                    ),
                    emitAppendByteUnchecked(mod.i32.const(101)), // 'e'
                    mod.if(
                        mod.i32.ge_s(mod.local.get(fExp10, i32), mod.i32.const(0)),
                        mod.block(null, [
                            emitAppendByteUnchecked(mod.i32.const(43)), // '+'
                            mod.local.set(fAbsExp, mod.local.get(fExp10, i32)),
                        ], binaryen.none),
                        mod.block(null, [
                            emitAppendByteUnchecked(mod.i32.const(45)), // '-'
                            mod.local.set(fAbsExp, mod.i32.sub(mod.i32.const(0), mod.local.get(fExp10, i32))),
                        ], binaryen.none),
                    ),
                    mod.local.set(fScratchPos, mod.i32.const(32)),
                    mod.loop("__jsf_exp_lp", mod.block(null, [
                        mod.local.set(fScratchPos, mod.i32.sub(mod.local.get(fScratchPos, i32), mod.i32.const(1))),
                        mod.i32.store8(
                            0, 0,
                            mod.i32.add(mod.local.get(digScratch, i32), mod.local.get(fScratchPos, i32)),
                            mod.i32.add(mod.i32.const(48), mod.i32.rem_s(mod.local.get(fAbsExp, i32), mod.i32.const(10))),
                        ),
                        mod.local.set(fAbsExp, mod.i32.div_s(mod.local.get(fAbsExp, i32), mod.i32.const(10))),
                        mod.br("__jsf_exp_lp", mod.i32.gt_s(mod.local.get(fAbsExp, i32), mod.i32.const(0))),
                    ], binaryen.none)),
                    mod.mem.copy(
                        mod.i32.add(mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)),
                        mod.i32.add(mod.local.get(digScratch, i32), mod.local.get(fScratchPos, i32)),
                        mod.i32.sub(mod.i32.const(32), mod.local.get(fScratchPos, i32)),
                    ),
                    mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.sub(mod.i32.const(32), mod.local.get(fScratchPos, i32)))),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    /** Escape Edict string at `escStrPtr` into `outPtr` wrapped in double quotes. */
    const emitEscapeStringBranch = mod.block(null, [
        mod.if(
            mod.i32.le_s(mod.local.get(escStrPtr, i32), mod.i32.const(0)),
            mod.local.set(escLen, mod.i32.const(0)),
            mod.local.set(escLen, mod.i32.load(0, 0, mod.local.get(escStrPtr, i32))),
        ),
        emitEnsureCap(mod.i32.add(mod.local.get(escLen, i32), mod.i32.const(2))),
        emitAppendByteUnchecked(mod.i32.const(0x22)), // '"'
        mod.local.set(escIdx, mod.i32.const(0)),
        mod.local.set(escSwarLimit, mod.i32.sub(mod.local.get(escLen, i32), mod.i32.const(8))),
        mod.block("__js_esc_done", [
            mod.loop("__js_esc_lp", mod.block(null, [
                mod.br("__js_esc_done", mod.i32.ge_s(mod.local.get(escIdx, i32), mod.local.get(escLen, i32))),
                mod.local.set(escRunStart, mod.local.get(escIdx, i32)),
                // Scan a maximal clean verbatim run via 8-byte i64 SWAR + scalar continuation
                mod.block("__js_esc_run_done", [
                    mod.loop("__js_esc_run_outer", mod.block(null, [
                        mod.block("__js_esc_swar_done", [
                            mod.loop("__js_esc_swar_lp", mod.block(null, [
                                mod.br("__js_esc_swar_done", mod.i32.gt_s(mod.local.get(escIdx, i32), mod.local.get(escSwarLimit, i32))),
                                mod.local.set(
                                    escSwarW,
                                    mod.i64.load(4, 0, mod.i32.add(mod.local.get(escStrPtr, i32), mod.local.get(escIdx, i32))),
                                ),
                                mod.local.set(escSwarW, emitSwarBadAsciiMask(mod, escSwarW)),
                                mod.if(
                                    mod.i64.ne(mod.local.get(escSwarW, i64), i64Const(mod, 0n)),
                                    mod.block(null, [
                                        mod.if(
                                            mod.i32.eqz(mod.i32.wrap.i64(mod.local.get(escSwarW, i64))),
                                            mod.local.set(escIdx, mod.i32.add(mod.local.get(escIdx, i32), mod.i32.const(4))),
                                        ),
                                        mod.br("__js_esc_swar_done"),
                                    ], binaryen.none),
                                ),
                                mod.local.set(escIdx, mod.i32.add(mod.local.get(escIdx, i32), mod.i32.const(8))),
                                mod.br("__js_esc_swar_lp"),
                            ], binaryen.none)),
                        ], binaryen.none),
                        mod.loop("__js_esc_scalar_lp", mod.block(null, [
                            mod.br("__js_esc_run_done", mod.i32.ge_s(mod.local.get(escIdx, i32), mod.local.get(escLen, i32))),
                            mod.local.set(
                                escByte,
                                mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(escStrPtr, i32), mod.local.get(escIdx, i32))),
                            ),
                            mod.br(
                                "__js_esc_run_done",
                                mod.i32.or(
                                    mod.i32.lt_u(mod.local.get(escByte, i32), mod.i32.const(0x20)),
                                    mod.i32.or(
                                        mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x22)),
                                        mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x5C)),
                                    ),
                                ),
                            ),
                            mod.local.set(escIdx, mod.i32.add(mod.local.get(escIdx, i32), mod.i32.const(1))),
                            mod.if(
                                mod.i32.ge_u(mod.local.get(escByte, i32), mod.i32.const(0x80)),
                                mod.block(null, [
                                    mod.br("__js_esc_run_done", mod.i32.ge_s(mod.local.get(escIdx, i32), mod.local.get(escLen, i32))),
                                    mod.br(
                                        "__js_esc_run_outer",
                                        mod.i32.lt_u(
                                            mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(escStrPtr, i32), mod.local.get(escIdx, i32))),
                                            mod.i32.const(0x80),
                                        ),
                                    ),
                                ], binaryen.none),
                            ),
                            mod.br("__js_esc_scalar_lp"),
                        ], binaryen.none)),
                    ], binaryen.none)),
                ], binaryen.none),
                // Flush clean verbatim run [escRunStart .. escIdx) with one bulk memory.copy
                mod.local.set(escRunLen, mod.i32.sub(mod.local.get(escIdx, i32), mod.local.get(escRunStart, i32))),
                mod.if(
                    mod.i32.gt_s(mod.local.get(escRunLen, i32), mod.i32.const(0)),
                    mod.block(null, [
                        emitEnsureCap(mod.local.get(escRunLen, i32)),
                        mod.mem.copy(
                            mod.i32.add(mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)),
                            mod.i32.add(mod.i32.add(mod.local.get(escStrPtr, i32), mod.i32.const(4)), mod.local.get(escRunStart, i32)),
                            mod.local.get(escRunLen, i32),
                        ),
                        mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.local.get(escRunLen, i32))),
                    ], binaryen.none),
                ),
                mod.br("__js_esc_done", mod.i32.ge_s(mod.local.get(escIdx, i32), mod.local.get(escLen, i32))),
                mod.if(
                    mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x22)),
                    emitAppendAscii('\\"'),
                    mod.if(
                        mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x5C)),
                        emitAppendAscii("\\\\"),
                        mod.if(
                            mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x08)),
                            emitAppendAscii("\\b"),
                            mod.if(
                                mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x0C)),
                                emitAppendAscii("\\f"),
                                mod.if(
                                    mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x0A)),
                                    emitAppendAscii("\\n"),
                                    mod.if(
                                        mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x0D)),
                                        emitAppendAscii("\\r"),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(escByte, i32), mod.i32.const(0x09)),
                                            emitAppendAscii("\\t"),
                                            mod.block(null, [
                                                emitEnsureCap(mod.i32.const(6)),
                                                emitAppendByteUnchecked(mod.i32.const(0x5C)), // '\\'
                                                emitAppendByteUnchecked(mod.i32.const(0x75)), // 'u'
                                                emitAppendByteUnchecked(mod.i32.const(48)),   // '0'
                                                emitAppendByteUnchecked(mod.i32.const(48)),   // '0'
                                                mod.local.set(hexNibble, mod.i32.shr_u(mod.local.get(escByte, i32), mod.i32.const(4))),
                                                emitAppendByteUnchecked(
                                                    mod.if(
                                                        mod.i32.lt_s(mod.local.get(hexNibble, i32), mod.i32.const(10)),
                                                        mod.i32.add(mod.local.get(hexNibble, i32), mod.i32.const(48)),
                                                        mod.i32.add(mod.local.get(hexNibble, i32), mod.i32.const(87)),
                                                    ),
                                                ),
                                                mod.local.set(hexNibble, mod.i32.and(mod.local.get(escByte, i32), mod.i32.const(0x0F))),
                                                emitAppendByteUnchecked(
                                                    mod.if(
                                                        mod.i32.lt_s(mod.local.get(hexNibble, i32), mod.i32.const(10)),
                                                        mod.i32.add(mod.local.get(hexNibble, i32), mod.i32.const(48)),
                                                        mod.i32.add(mod.local.get(hexNibble, i32), mod.i32.const(87)),
                                                    ),
                                                ),
                                            ], binaryen.none),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
                mod.local.set(escIdx, mod.i32.add(mod.local.get(escIdx, i32), mod.i32.const(1))),
                mod.br("__js_esc_lp"),
            ], binaryen.none)),
        ], binaryen.none),
        emitAppendByte(mod.i32.const(0x22)), // '"'
        mod.if(
            mod.i32.eq(mod.local.get(afterEscMode, i32), mod.i32.const(3)),
            mod.block(null, [
                emitAppendByte(mod.i32.const(0x3A)), // ':'
                mod.local.set(serMode, mod.i32.const(0)), // EMIT_NODE for field value
            ], binaryen.none),
            mod.local.set(serMode, mod.i32.const(1)), // STEP_CONTAINER
        ),
    ], binaryen.none);

    const emitNodeBranch = mod.if(
        mod.i32.le_s(mod.local.get(curNode, i32), mod.i32.const(0)),
        mod.block(null, [
            emitAppendAscii("null"),
            mod.local.set(serMode, mod.i32.const(1)),
        ], binaryen.none),
        mod.block(null, [
            mod.local.set(nodeTag, mod.i32.load(0, 0, mod.local.get(curNode, i32))),
            mod.local.set(nodeAux, mod.i32.load(4, 0, mod.local.get(curNode, i32))),
            mod.if(
                mod.i32.eq(mod.local.get(nodeTag, i32), mod.i32.const(JSON_TAG_NULL)),
                mod.block(null, [
                    emitAppendAscii("null"),
                    mod.local.set(serMode, mod.i32.const(1)),
                ], binaryen.none),
                mod.if(
                    mod.i32.eq(mod.local.get(nodeTag, i32), mod.i32.const(JSON_TAG_BOOL)),
                    mod.block(null, [
                        mod.if(mod.local.get(nodeAux, i32), emitAppendAscii("true"), emitAppendAscii("false")),
                        mod.local.set(serMode, mod.i32.const(1)),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.eq(mod.local.get(nodeTag, i32), mod.i32.const(JSON_TAG_NUMBER)),
                        mod.block(null, [
                            mod.local.set(fx, mod.f64.load(8, 0, mod.local.get(curNode, i32))),
                            emitAppendF64(),
                            mod.local.set(serMode, mod.i32.const(1)),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.eq(mod.local.get(nodeTag, i32), mod.i32.const(JSON_TAG_STRING)),
                            mod.block(null, [
                                mod.local.set(escStrPtr, mod.local.get(nodeAux, i32)),
                                mod.local.set(afterEscMode, mod.i32.const(1)),
                                mod.local.set(serMode, mod.i32.const(2)), // ESCAPE_STRING
                            ], binaryen.none),
                            mod.if(
                                mod.i32.eq(mod.local.get(nodeTag, i32), mod.i32.const(JSON_TAG_ARRAY)),
                                mod.block(null, [
                                    emitAppendByte(mod.i32.const(0x5B)), // '['
                                    mod.if(
                                        mod.i32.le_s(mod.local.get(nodeAux, i32), mod.i32.const(0)),
                                        emitAppendByte(mod.i32.const(0x5D)), // ']'
                                        mod.block(null, [
                                            mod.local.set(fCount, mod.i32.load(0, 0, mod.local.get(nodeAux, i32))),
                                            mod.if(
                                                mod.i32.le_s(mod.local.get(fCount, i32), mod.i32.const(0)),
                                                emitAppendByte(mod.i32.const(0x5D)),
                                                emitPushSerFrame(JSON_TAG_ARRAY, mod.local.get(nodeAux, i32), mod.local.get(fCount, i32)),
                                            ),
                                        ], binaryen.none),
                                    ),
                                    mod.local.set(serMode, mod.i32.const(1)),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.eq(mod.local.get(nodeTag, i32), mod.i32.const(JSON_TAG_OBJECT)),
                                    mod.block(null, [
                                        emitAppendByte(mod.i32.const(0x7B)), // '{'
                                        mod.if(
                                            mod.i32.le_s(mod.local.get(nodeAux, i32), mod.i32.const(0)),
                                            emitAppendByte(mod.i32.const(0x7D)), // '}'
                                            mod.block(null, [
                                                mod.local.set(fCount, mod.i32.load(0, 0, mod.local.get(nodeAux, i32))),
                                                mod.if(
                                                    mod.i32.le_s(mod.local.get(fCount, i32), mod.i32.const(0)),
                                                    emitAppendByte(mod.i32.const(0x7D)),
                                                    emitPushSerFrame(JSON_TAG_OBJECT, mod.local.get(nodeAux, i32), mod.local.get(fCount, i32)),
                                                ),
                                            ], binaryen.none),
                                        ),
                                        mod.local.set(serMode, mod.i32.const(1)),
                                    ], binaryen.none),
                                    // Unknown tag fallback -> "null"
                                    mod.block(null, [
                                        emitAppendAscii("null"),
                                        mod.local.set(serMode, mod.i32.const(1)),
                                    ], binaryen.none),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        ], binaryen.none),
    );

    const stepContainerBranch = mod.block(null, [
        mod.br("__js_ser_done", mod.i32.eqz(mod.local.get(serDepth, i32))),
        mod.local.set(
            serFramePtr,
            mod.i32.add(
                mod.local.get(serStackPtr, i32),
                mod.i32.shl(mod.i32.sub(mod.local.get(serDepth, i32), mod.i32.const(1)), mod.i32.const(4)),
            ),
        ),
        mod.local.set(fKind, mod.i32.load(0, 0, mod.local.get(serFramePtr, i32))),
        mod.local.set(fBuf, mod.i32.load(4, 0, mod.local.get(serFramePtr, i32))),
        mod.local.set(fCount, mod.i32.load(8, 0, mod.local.get(serFramePtr, i32))),
        mod.local.set(fIdx, mod.i32.load(12, 0, mod.local.get(serFramePtr, i32))),
        mod.if(
            mod.i32.ge_s(mod.local.get(fIdx, i32), mod.local.get(fCount, i32)),
            mod.block(null, [
                emitAppendByte(
                    mod.if(
                        mod.i32.eq(mod.local.get(fKind, i32), mod.i32.const(JSON_TAG_ARRAY)),
                        mod.i32.const(0x5D), // ']'
                        mod.i32.const(0x7D), // '}'
                    ),
                ),
                mod.local.set(serDepth, mod.i32.sub(mod.local.get(serDepth, i32), mod.i32.const(1))),
            ], binaryen.none),
            mod.block(null, [
                mod.if(mod.i32.gt_s(mod.local.get(fIdx, i32), mod.i32.const(0)), emitAppendByte(mod.i32.const(0x2C))),
                mod.i32.store(12, 0, mod.local.get(serFramePtr, i32), mod.i32.add(mod.local.get(fIdx, i32), mod.i32.const(1))),
                mod.if(
                    mod.i32.eq(mod.local.get(fKind, i32), mod.i32.const(JSON_TAG_ARRAY)),
                    mod.block(null, [
                        mod.local.set(
                            curNode,
                            mod.i32.load(4, 0, mod.i32.add(mod.local.get(fBuf, i32), mod.i32.shl(mod.local.get(fIdx, i32), mod.i32.const(2)))),
                        ),
                        mod.local.set(serMode, mod.i32.const(0)),
                    ], binaryen.none),
                    mod.block(null, [
                        mod.local.set(
                            escStrPtr,
                            mod.i32.load(4, 0, mod.i32.add(mod.local.get(fBuf, i32), mod.i32.shl(mod.local.get(fIdx, i32), mod.i32.const(3)))),
                        ),
                        mod.local.set(
                            curNode,
                            mod.i32.load(8, 0, mod.i32.add(mod.local.get(fBuf, i32), mod.i32.shl(mod.local.get(fIdx, i32), mod.i32.const(3)))),
                        ),
                        mod.local.set(afterEscMode, mod.i32.const(3)),
                        mod.local.set(serMode, mod.i32.const(2)), // ESCAPE_STRING -> ':' -> EMIT_NODE
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
    ], binaryen.none);

    const expr = mod.block(null, [
        mod.local.set(outCap, initialCapExpr),
        mod.local.set(outPtr, mod.call("__alloc", [mod.i32.add(mod.i32.const(4), mod.local.get(outCap, i32))], i32)),
        mod.local.set(outLen, mod.i32.const(0)),
        mod.local.set(digScratch, mod.call("__alloc", [mod.i32.const(32)], i32)),
        mod.local.set(serStackPtr, mod.i32.const(0)),
        mod.local.set(serStackCap, mod.i32.const(0)),
        mod.local.set(serDepth, mod.i32.const(0)),
        mod.local.set(curNode, rootNodeExpr),
        mod.local.set(serMode, mod.i32.const(0)),
        mod.block("__js_ser_done", [
            mod.loop("__js_ser_lp", mod.block(null, [
                mod.if(
                    mod.i32.eqz(mod.local.get(serMode, i32)),
                    emitNodeBranch,
                    mod.if(
                        mod.i32.eq(mod.local.get(serMode, i32), mod.i32.const(1)),
                        stepContainerBranch,
                        emitEscapeStringBranch,
                    ),
                ),
                mod.br("__js_ser_lp"),
            ], binaryen.none)),
        ], binaryen.none),
        mod.i32.store(0, 0, mod.local.get(outPtr, i32), mod.local.get(outLen, i32)),
    ], binaryen.none);

    return { expr, outPtrLocal: outPtr };
}

// =============================================================================
// 3. jsonStringify(strPtr: i32) -> i32 (String)
// =============================================================================

/**
 * Generate the pure-WASM `jsonStringify(strPtr: i32) -> i32` builtin.
 * Parses an RFC 8259 JSON string and canonically re-serializes it (compact
 * whitespace, RFC 8259 string escaping, shortest round-trip IEEE-754 numbers,
 * unique object keys in insertion order with last-key-wins semantics).
 * Returns `strPtr` unchanged if the input is not valid JSON.
 */
export function generateJsonStringify(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const strPtr = 0;
    const L = new LocalAlloc(1);

    const parsed = emitJsonParserCore(mod, L, strPtr, "dom", "js");
    const serialized = emitJsonSerializerCore(
        mod,
        L,
        mod.local.get(parsed.rootNodeLocal, i32),
        mod.if(
            mod.i32.gt_s(mod.local.get(parsed.inputLenLocal, i32), mod.i32.const(48)),
            mod.i32.add(mod.local.get(parsed.inputLenLocal, i32), mod.i32.const(16)),
            mod.i32.const(64),
        ),
    );
    const resPtr = L.i32();

    const body = mod.block(null, [
        parsed.expr,
        mod.if(
            mod.i32.eqz(mod.local.get(parsed.okLocal, i32)),
            mod.local.set(resPtr, mod.local.get(strPtr, i32)),
            mod.block(null, [
                serialized.expr,
                mod.local.set(resPtr, mod.local.get(serialized.outPtrLocal, i32)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("jsonStringify", binaryen.createType([i32]), i32, L.vars, body);
}

// =============================================================================
// 4-15. JSON DOM Accessor Builtins
// =============================================================================

/**
 * Generate the pure-WASM `json_kind(handle: i32) -> i32` builtin.
 * Returns one of `"null"`, `"bool"`, `"number"`, `"string"`, `"array"`,
 * `"object"`, or `"invalid"` for invalid handles (`<= 0` or unknown tag).
 */
export function generateJsonKind(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0;
    const L = new LocalAlloc(1);
    const tag = L.i32();
    const resPtr = L.i32();

    const body = mod.block(null, [
        mod.if(
            mod.i32.le_s(mod.local.get(handle, i32), mod.i32.const(0)),
            emitAllocAsciiString(mod, resPtr, "invalid"),
            mod.block(null, [
                mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(handle, i32))),
                mod.if(
                    mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_NULL)),
                    emitAllocAsciiString(mod, resPtr, "null"),
                    mod.if(
                        mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_BOOL)),
                        emitAllocAsciiString(mod, resPtr, "bool"),
                        mod.if(
                            mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_NUMBER)),
                            emitAllocAsciiString(mod, resPtr, "number"),
                            mod.if(
                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_STRING)),
                                emitAllocAsciiString(mod, resPtr, "string"),
                                mod.if(
                                    mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_ARRAY)),
                                    emitAllocAsciiString(mod, resPtr, "array"),
                                    mod.if(
                                        mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_OBJECT)),
                                        emitAllocAsciiString(mod, resPtr, "object"),
                                        emitAllocAsciiString(mod, resPtr, "invalid"),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("json_kind", binaryen.createType([i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_bool(handle: i32) -> i32` builtin.
 * Returns `1` iff `handle > 0` points to a boolean `true` node, else `0`.
 */
export function generateJsonBool(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0;

    const body = mod.if(
        mod.i32.le_s(mod.local.get(handle, i32), mod.i32.const(0)),
        mod.i32.const(0),
        mod.if(
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handle, i32)), mod.i32.const(JSON_TAG_BOOL)),
            mod.i32.ne(mod.i32.load(4, 0, mod.local.get(handle, i32)), mod.i32.const(0)),
            mod.i32.const(0),
        ),
    );

    mod.addFunction("json_bool", binaryen.createType([i32]), i32, [], body);
}

/**
 * Generate the pure-WASM `json_int(handle: i32) -> i32` builtin.
 * Returns the truncated 32-bit signed integer value (matching JS `v | 0`)
 * for number nodes, or `0` for non-numbers and invalid handles (`<= 0`).
 */
export function generateJsonInt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;
    const handle = 0;
    const L = new LocalAlloc(1);
    const val = L.f64();

    const body = mod.if(
        mod.i32.le_s(mod.local.get(handle, i32), mod.i32.const(0)),
        mod.i32.const(0),
        mod.if(
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handle, i32)), mod.i32.const(JSON_TAG_NUMBER)),
            mod.block(null, [
                mod.local.set(val, mod.f64.load(8, 0, mod.local.get(handle, i32))),
                mod.if(
                    mod.f64.le(mod.f64.abs(mod.local.get(val, f64)), mod.f64.const(MAX_FINITE_F64)),
                    mod.i32.wrap.i64(mod.i64.trunc_s_sat.f64(mod.local.get(val, f64))),
                    mod.i32.const(0),
                ),
            ], i32),
            mod.i32.const(0),
        ),
    );

    mod.addFunction("json_int", binaryen.createType([i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_float(handle: i32) -> f64` builtin.
 * Returns the exact IEEE-754 float64 value for number nodes, or `0.0` for
 * non-numbers and invalid handles (`<= 0`).
 */
export function generateJsonFloat(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;
    const handle = 0;

    const body = mod.if(
        mod.i32.le_s(mod.local.get(handle, i32), mod.i32.const(0)),
        mod.f64.const(0.0),
        mod.if(
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handle, i32)), mod.i32.const(JSON_TAG_NUMBER)),
            mod.f64.load(8, 0, mod.local.get(handle, i32)),
            mod.f64.const(0.0),
        ),
    );

    mod.addFunction("json_float", binaryen.createType([i32]), f64, [], body);
}

/**
 * Generate the pure-WASM `json_is_int(handle: i32) -> i32` builtin.
 * Returns `1` iff `handle > 0` points to a number node representing a finite
 * integer (matching `Number.isInteger(v)`), else `0`.
 */
export function generateJsonIsInt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0;

    const body = mod.if(
        mod.i32.le_s(mod.local.get(handle, i32), mod.i32.const(0)),
        mod.i32.const(0),
        mod.if(
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handle, i32)), mod.i32.const(JSON_TAG_NUMBER)),
            mod.i32.load(4, 0, mod.local.get(handle, i32)),
            mod.i32.const(0),
        ),
    );

    mod.addFunction("json_is_int", binaryen.createType([i32]), i32, [], body);
}

/**
 * Generate the pure-WASM `json_str(handle: i32) -> i32` builtin.
 * Returns the string pointer stored in a string node, or `""` for non-strings
 * and invalid handles (`<= 0`).
 */
export function generateJsonStr(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0;
    const L = new LocalAlloc(1);
    const resPtr = L.i32();

    const body = mod.block(null, [
        mod.local.set(resPtr, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(handle, i32), mod.i32.const(0)),
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handle, i32)), mod.i32.const(JSON_TAG_STRING)),
                mod.local.set(resPtr, mod.i32.load(4, 0, mod.local.get(handle, i32))),
            ),
        ),
        mod.if(
            mod.i32.eqz(mod.local.get(resPtr, i32)),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("json_str", binaryen.createType([i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_len(handle: i32) -> i32` builtin.
 * Returns the element count for arrays or unique key count for objects,
 * or `0` for primitives and invalid handles (`<= 0`).
 */
export function generateJsonLen(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0;
    const L = new LocalAlloc(1);
    const tag = L.i32();
    const aux = L.i32();
    const res = L.i32();

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(handle, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(handle, i32))),
                mod.if(
                    mod.i32.or(
                        mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_ARRAY)),
                        mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(JSON_TAG_OBJECT)),
                    ),
                    mod.block(null, [
                        mod.local.set(aux, mod.i32.load(4, 0, mod.local.get(handle, i32))),
                        mod.if(
                            mod.i32.gt_s(mod.local.get(aux, i32), mod.i32.const(0)),
                            mod.local.set(res, mod.i32.load(0, 0, mod.local.get(aux, i32))),
                        ),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction("json_len", binaryen.createType([i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_at(handle: i32, idx: i32) -> i32` builtin.
 * Returns the child node handle at `idx` in an array node, or `-1` on
 * non-arrays, out-of-bounds indices, or invalid handles (`<= 0`).
 */
export function generateJsonAt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0, idx = 1;
    const L = new LocalAlloc(2);
    const aux = L.i32();
    const res = L.i32();

    const body = mod.block(null, [
        mod.local.set(res, mod.i32.const(-1)),
        mod.if(
            mod.i32.and(
                mod.i32.gt_s(mod.local.get(handle, i32), mod.i32.const(0)),
                mod.i32.ge_s(mod.local.get(idx, i32), mod.i32.const(0)),
            ),
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handle, i32)), mod.i32.const(JSON_TAG_ARRAY)),
                mod.block(null, [
                    mod.local.set(aux, mod.i32.load(4, 0, mod.local.get(handle, i32))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(aux, i32), mod.i32.const(0)),
                        mod.if(
                            mod.i32.lt_s(mod.local.get(idx, i32), mod.i32.load(0, 0, mod.local.get(aux, i32))),
                            mod.local.set(
                                res,
                                mod.i32.load(
                                    4, 0,
                                    mod.i32.add(mod.local.get(aux, i32), mod.i32.shl(mod.local.get(idx, i32), mod.i32.const(2))),
                                ),
                            ),
                        ),
                    ),
                ], binaryen.none),
            ),
        ),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction("json_at", binaryen.createType([i32, i32]), i32, L.vars, body);
}

/**
 * Shared object key lookup emitter for `json_has`, `json_field`, and `json_field_str`.
 * Sets `foundNodeLocal` to the matching child node pointer, or `-1` if absent.
 */
function emitObjectFieldLookup(
    mod: binaryen.Module,
    L: LocalAlloc,
    handleParam: number,
    keyParam: number,
    pfx: string,
): { expr: binaryen.ExpressionRef; foundNodeLocal: number } {
    const i32 = binaryen.i32;
    const aux = L.i32();
    const count = L.i32();
    const scanPtr = L.i32();
    const scanEnd = L.i32();
    const entryKey = L.i32();
    const keyLen = L.i32();
    const keyW0 = L.i32();
    const eqEnd = L.i32();
    const eqIdx = L.i32();
    const foundNode = L.i32();

    const doneLbl = `${pfx}_lu_done`;
    const lpLbl = `${pfx}_lu_lp`;

    const expr = mod.block(null, [
        mod.local.set(foundNode, mod.i32.const(-1)),
        mod.if(
            mod.i32.gt_s(mod.local.get(handleParam, i32), mod.i32.const(0)),
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handleParam, i32)), mod.i32.const(JSON_TAG_OBJECT)),
                mod.block(null, [
                    mod.local.set(aux, mod.i32.load(4, 0, mod.local.get(handleParam, i32))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(aux, i32), mod.i32.const(0)),
                        mod.block(null, [
                            mod.local.set(count, mod.i32.load(0, 0, mod.local.get(aux, i32))),
                            mod.if(
                                mod.i32.gt_s(mod.local.get(count, i32), mod.i32.const(0)),
                                mod.block(null, [
                                    emitHoistKeyHeader(mod, keyParam, keyLen, keyW0),
                                    mod.local.set(scanPtr, mod.i32.add(mod.local.get(aux, i32), mod.i32.const(4))),
                                    mod.local.set(scanEnd, mod.i32.add(mod.local.get(scanPtr, i32), mod.i32.shl(mod.local.get(count, i32), mod.i32.const(3)))),
                                    mod.block(doneLbl, [
                                        mod.loop(lpLbl, mod.block(null, [
                                            mod.br(doneLbl, mod.i32.ge_u(mod.local.get(scanPtr, i32), mod.local.get(scanEnd, i32))),
                                            mod.local.set(entryKey, mod.i32.load(0, 0, mod.local.get(scanPtr, i32))),
                                            emitIfKeyEquals(
                                                mod,
                                                entryKey,
                                                keyParam,
                                                keyLen,
                                                keyW0,
                                                eqEnd,
                                                eqIdx,
                                                pfx,
                                                mod.block(null, [
                                                    mod.local.set(foundNode, mod.i32.load(4, 0, mod.local.get(scanPtr, i32))),
                                                    mod.br(doneLbl),
                                                ], binaryen.none),
                                            ),
                                            mod.local.set(scanPtr, mod.i32.add(mod.local.get(scanPtr, i32), mod.i32.const(8))),
                                            mod.br(lpLbl),
                                        ], binaryen.none)),
                                    ], binaryen.none),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),
        ),
    ], binaryen.none);

    return { expr, foundNodeLocal: foundNode };
}

/**
 * Generate the pure-WASM `json_has(handle: i32, keyPtr: i32) -> i32` builtin.
 * Returns `1` iff `handle > 0` points to an object containing `keyPtr`, else `0`.
 */
export function generateJsonHas(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0, keyPtr = 1;
    const L = new LocalAlloc(2);
    const lookup = emitObjectFieldLookup(mod, L, handle, keyPtr, "jh");

    const body = mod.block(null, [
        lookup.expr,
        mod.i32.gt_s(mod.local.get(lookup.foundNodeLocal, i32), mod.i32.const(0)),
    ], i32);

    mod.addFunction("json_has", binaryen.createType([i32, i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_field(handle: i32, keyPtr: i32) -> i32` builtin.
 * Returns the child node handle for `keyPtr` on an object node, or `-1` on
 * missing keys, non-objects, or invalid handles (`<= 0`).
 */
export function generateJsonField(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0, keyPtr = 1;
    const L = new LocalAlloc(2);
    const lookup = emitObjectFieldLookup(mod, L, handle, keyPtr, "jf");

    const body = mod.block(null, [
        lookup.expr,
        mod.local.get(lookup.foundNodeLocal, i32),
    ], i32);

    mod.addFunction("json_field", binaryen.createType([i32, i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_field_str(handle: i32, keyPtr: i32) -> i32` builtin.
 * Returns the string pointer for string field `keyPtr` on an object node, or
 * `""` on missing keys, non-string fields, non-objects, or invalid handles (`<= 0`).
 */
export function generateJsonFieldStr(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0, keyPtr = 1;
    const L = new LocalAlloc(2);
    const lookup = emitObjectFieldLookup(mod, L, handle, keyPtr, "jfs");
    const resPtr = L.i32();

    const body = mod.block(null, [
        lookup.expr,
        mod.local.set(resPtr, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(lookup.foundNodeLocal, i32), mod.i32.const(0)),
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(lookup.foundNodeLocal, i32)), mod.i32.const(JSON_TAG_STRING)),
                mod.local.set(resPtr, mod.i32.load(4, 0, mod.local.get(lookup.foundNodeLocal, i32))),
            ),
        ),
        mod.if(
            mod.i32.eqz(mod.local.get(resPtr, i32)),
            mod.block(null, [
                mod.local.set(resPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
                mod.i32.store(0, 0, mod.local.get(resPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("json_field_str", binaryen.createType([i32, i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_keys(handle: i32) -> i32` builtin.
 * Returns a standard growable Edict array (`[ARRAY_MAGIC][cap][len][keyPtrs...]`)
 * of unique object keys in insertion order, or an empty growable array for
 * non-objects, empty objects, and invalid handles (`<= 0`).
 */
export function generateJsonKeys(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const handle = 0;
    const L = new LocalAlloc(1);
    const aux = L.i32();
    const count = L.i32();
    const basePtr = L.i32();
    const arrPtr = L.i32();
    const i = L.i32();

    const body = mod.block(null, [
        mod.local.set(count, mod.i32.const(0)),
        mod.local.set(aux, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(handle, i32), mod.i32.const(0)),
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(handle, i32)), mod.i32.const(JSON_TAG_OBJECT)),
                mod.block(null, [
                    mod.local.set(aux, mod.i32.load(4, 0, mod.local.get(handle, i32))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(aux, i32), mod.i32.const(0)),
                        mod.local.set(count, mod.i32.load(0, 0, mod.local.get(aux, i32))),
                    ),
                ], binaryen.none),
            ),
        ),
        mod.local.set(
            basePtr,
            mod.call("__alloc", [
                mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(count, i32), mod.i32.const(2))),
            ], i32),
        ),
        mod.i32.store(0, 0, mod.local.get(basePtr, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(basePtr, i32), mod.local.get(count, i32)),
        mod.local.set(arrPtr, mod.i32.add(mod.local.get(basePtr, i32), mod.i32.const(8))),
        mod.i32.store(0, 0, mod.local.get(arrPtr, i32), mod.local.get(count, i32)),
        mod.local.set(i, mod.i32.const(0)),
        mod.block("__jk_done", [
            mod.loop("__jk_lp", mod.block(null, [
                mod.br("__jk_done", mod.i32.ge_s(mod.local.get(i, i32), mod.local.get(count, i32))),
                mod.i32.store(
                    4, 0,
                    mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                    mod.i32.load(
                        4, 0,
                        mod.i32.add(mod.local.get(aux, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(3))),
                    ),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                mod.br("__jk_lp"),
            ], binaryen.none)),
        ], binaryen.none),
        mod.local.get(arrPtr, i32),
    ], i32);

    mod.addFunction("json_keys", binaryen.createType([i32]), i32, L.vars, body);
}

// =============================================================================
// 16-26. Pure-WASM Structured JSON DOM Builders & Node Serializer
// =============================================================================
// All 11 generators share the exact 16-byte JSON DOM node layout produced by
// `json_parse` and ONLY call `__alloc`, preserving 100% Stage 2 extraction
// compatibility and interchangeability with all inspection accessors.

/**
 * Generate the pure-WASM `json_null() -> i32` builtin.
 * Allocates a 16-byte JSON DOM `null` node (`tag=0`).
 */
export function generateJsonNull(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const L = new LocalAlloc(0);
    const nodePtr = L.i32();

    const body = mod.block(null, [
        emitAllocJsonNode(mod, nodePtr, mod.i32.const(JSON_TAG_NULL), mod.i32.const(0), mod.f64.const(0.0)),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_null", binaryen.none, i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_from_bool(b: i32) -> i32` builtin.
 * Allocates a 16-byte JSON DOM boolean node (`tag=1`, `aux = b != 0 ? 1 : 0`).
 */
export function generateJsonFromBool(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const b = 0;
    const L = new LocalAlloc(1);
    const nodePtr = L.i32();

    const body = mod.block(null, [
        emitAllocJsonNode(
            mod,
            nodePtr,
            mod.i32.const(JSON_TAG_BOOL),
            mod.i32.ne(mod.local.get(b, i32), mod.i32.const(0)),
            mod.f64.const(0.0),
        ),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_from_bool", binaryen.createType([i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_from_int(n: i32) -> i32` builtin.
 * Allocates a 16-byte JSON DOM number node (`tag=2`, `aux=1 [isInt]`,
 * `f64 = f64.convert_s.i32(n)`).
 */
export function generateJsonFromInt(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const n = 0;
    const L = new LocalAlloc(1);
    const nodePtr = L.i32();

    const body = mod.block(null, [
        emitAllocJsonNode(
            mod,
            nodePtr,
            mod.i32.const(JSON_TAG_NUMBER),
            mod.i32.const(1),
            mod.f64.convert_s.i32(mod.local.get(n, i32)),
        ),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_from_int", binaryen.createType([i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_from_int64(n: i64) -> i32` builtin.
 * Allocates a 16-byte JSON DOM number node (`tag=2`, `aux=1 [isInt]`,
 * `f64 = f64.convert_s.i64(n)`).
 */
export function generateJsonFromInt64(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const n = 0;
    const L = new LocalAlloc(1);
    const nodePtr = L.i32();

    const body = mod.block(null, [
        emitAllocJsonNode(
            mod,
            nodePtr,
            mod.i32.const(JSON_TAG_NUMBER),
            mod.i32.const(1),
            mod.f64.convert_s.i64(mod.local.get(n, i64)),
        ),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_from_int64", binaryen.createType([i64]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_from_float(x: f64) -> i32` builtin.
 * Returns a `null` node (`tag=0`) for `NaN` or `±Infinity` (matching RFC 8259
 * and JS `JSON.stringify`); otherwise allocates a number node (`tag=2`,
 * `aux = floor(x) == x ? 1 : 0`, `f64 = x`).
 */
export function generateJsonFromFloat(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;
    const x = 0;
    const L = new LocalAlloc(1);
    const nodePtr = L.i32();

    const body = mod.block(null, [
        mod.if(
            mod.f64.le(mod.f64.abs(mod.local.get(x, f64)), mod.f64.const(MAX_FINITE_F64)),
            emitAllocJsonNode(
                mod,
                nodePtr,
                mod.i32.const(JSON_TAG_NUMBER),
                mod.f64.eq(mod.f64.floor(mod.local.get(x, f64)), mod.local.get(x, f64)),
                mod.local.get(x, f64),
            ),
            emitAllocJsonNode(
                mod,
                nodePtr,
                mod.i32.const(JSON_TAG_NULL),
                mod.i32.const(0),
                mod.f64.const(0.0),
            ),
        ),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_from_float", binaryen.createType([f64]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_from_str(strPtr: i32) -> i32` builtin.
 * Allocates a 16-byte JSON DOM string node (`tag=3`, `aux = strPtr`).
 * Falls back to an empty Edict string if `strPtr <= 0`.
 */
export function generateJsonFromStr(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const strPtr = 0;
    const L = new LocalAlloc(1);
    const safeStrPtr = L.i32();
    const nodePtr = L.i32();

    const body = mod.block(null, [
        mod.if(
            mod.i32.gt_s(mod.local.get(strPtr, i32), mod.i32.const(0)),
            mod.local.set(safeStrPtr, mod.local.get(strPtr, i32)),
            mod.block(null, [
                mod.local.set(safeStrPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
                mod.i32.store(0, 0, mod.local.get(safeStrPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        emitAllocJsonNode(
            mod,
            nodePtr,
            mod.i32.const(JSON_TAG_STRING),
            mod.local.get(safeStrPtr, i32),
            mod.f64.const(0.0),
        ),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_from_str", binaryen.createType([i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_arr_new() -> i32` builtin.
 * Allocates an empty JSON DOM array node (`tag=4`, `aux` pointing to a
 * fresh `[count=0]` elements buffer).
 */
export function generateJsonArrNew(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const L = new LocalAlloc(0);
    const bufPtr = L.i32();
    const nodePtr = L.i32();

    const body = mod.block(null, [
        mod.local.set(bufPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
        mod.i32.store(0, 0, mod.local.get(bufPtr, i32), mod.i32.const(0)),
        emitAllocJsonNode(
            mod,
            nodePtr,
            mod.i32.const(JSON_TAG_ARRAY),
            mod.local.get(bufPtr, i32),
            mod.f64.const(0.0),
        ),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_arr_new", binaryen.none, i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_arr_push(arrNode: i32, valNode: i32) -> i32` builtin.
 * Pure and immutable: allocates a fresh elements buffer of `count + 1` (copying
 * existing elements via `memory.copy`) and a fresh 16-byte array node without
 * mutating `arrNode`. If `arrNode` is invalid (`<= 0`) or not an array node,
 * returns a 1-element array containing `valNode`.
 */
export function generateJsonArrPush(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const arrNode = 0, valNode = 1;
    const L = new LocalAlloc(2);
    const oldAux = L.i32();
    const oldCount = L.i32();
    const newCount = L.i32();
    const newBuf = L.i32();
    const newNode = L.i32();

    const body = mod.block(null, [
        mod.local.set(oldAux, mod.i32.const(0)),
        mod.local.set(oldCount, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(arrNode, i32), mod.i32.const(0)),
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(arrNode, i32)), mod.i32.const(JSON_TAG_ARRAY)),
                mod.block(null, [
                    mod.local.set(oldAux, mod.i32.load(4, 0, mod.local.get(arrNode, i32))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(oldAux, i32), mod.i32.const(0)),
                        mod.block(null, [
                            mod.local.set(oldCount, mod.i32.load(0, 0, mod.local.get(oldAux, i32))),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(oldCount, i32), mod.i32.const(0)),
                                mod.local.set(oldCount, mod.i32.const(0)),
                            ),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),
        ),
        mod.local.set(newCount, mod.i32.add(mod.local.get(oldCount, i32), mod.i32.const(1))),
        mod.local.set(
            newBuf,
            mod.call("__alloc", [
                mod.i32.add(mod.i32.const(4), mod.i32.shl(mod.local.get(newCount, i32), mod.i32.const(2))),
            ], i32),
        ),
        mod.i32.store(0, 0, mod.local.get(newBuf, i32), mod.local.get(newCount, i32)),
        mod.if(
            mod.i32.gt_s(mod.local.get(oldCount, i32), mod.i32.const(0)),
            mod.mem.copy(
                mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                mod.i32.add(mod.local.get(oldAux, i32), mod.i32.const(4)),
                mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(2)),
            ),
        ),
        mod.i32.store(
            4, 0,
            mod.i32.add(mod.local.get(newBuf, i32), mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(2))),
            mod.local.get(valNode, i32),
        ),
        emitAllocJsonNode(
            mod,
            newNode,
            mod.i32.const(JSON_TAG_ARRAY),
            mod.local.get(newBuf, i32),
            mod.f64.const(0.0),
        ),
        mod.local.get(newNode, i32),
    ], i32);

    mod.addFunction("json_arr_push", binaryen.createType([i32, i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_obj_new() -> i32` builtin.
 * Allocates an empty JSON DOM object node (`tag=5`, `aux` pointing to a
 * fresh `[count=0]` entries buffer).
 */
export function generateJsonObjNew(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const L = new LocalAlloc(0);
    const bufPtr = L.i32();
    const nodePtr = L.i32();

    const body = mod.block(null, [
        mod.local.set(bufPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
        mod.i32.store(0, 0, mod.local.get(bufPtr, i32), mod.i32.const(0)),
        emitAllocJsonNode(
            mod,
            nodePtr,
            mod.i32.const(JSON_TAG_OBJECT),
            mod.local.get(bufPtr, i32),
            mod.f64.const(0.0),
        ),
        mod.local.get(nodePtr, i32),
    ], i32);

    mod.addFunction("json_obj_new", binaryen.none, i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_obj_set(objNode: i32, keyPtr: i32, valNode: i32) -> i32` builtin.
 * Pure and immutable: copies existing entries into a fresh buffer without mutating
 * `objNode`. If `keyPtr` matches an existing key (exact UTF-8 byte equality),
 * updates that entry's value in-place in the new buffer (preserving insertion order
 * with no duplicate keys); otherwise appends `[keyPtr, valNode]` at the end.
 * If `objNode` is invalid (`<= 0`) or not an object node, returns a 1-entry object
 * containing `{ [key]: valNode }`.
 */
export function generateJsonObjSet(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const objNode = 0, keyPtr = 1, valNode = 2;
    const L = new LocalAlloc(3);
    const safeKeyPtr = L.i32();
    const keyLen = L.i32();
    const keyW0 = L.i32();
    const oldAux = L.i32();
    const oldCount = L.i32();
    const foundOff = L.i32();
    const scanPtr = L.i32();
    const scanEnd = L.i32();
    const entryKey = L.i32();
    const eqEnd = L.i32();
    const eqIdx = L.i32();
    const newCount = L.i32();
    const newBuf = L.i32();
    const newNode = L.i32();

    const body = mod.block(null, [
        mod.if(
            mod.i32.gt_s(mod.local.get(keyPtr, i32), mod.i32.const(0)),
            mod.local.set(safeKeyPtr, mod.local.get(keyPtr, i32)),
            mod.block(null, [
                mod.local.set(safeKeyPtr, mod.call("__alloc", [mod.i32.const(4)], i32)),
                mod.i32.store(0, 0, mod.local.get(safeKeyPtr, i32), mod.i32.const(0)),
            ], binaryen.none),
        ),
        mod.local.set(oldAux, mod.i32.const(0)),
        mod.local.set(oldCount, mod.i32.const(0)),
        mod.local.set(foundOff, mod.i32.const(-1)),
        mod.if(
            mod.i32.gt_s(mod.local.get(objNode, i32), mod.i32.const(0)),
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(objNode, i32)), mod.i32.const(JSON_TAG_OBJECT)),
                mod.block(null, [
                    mod.local.set(oldAux, mod.i32.load(4, 0, mod.local.get(objNode, i32))),
                    mod.if(
                        mod.i32.gt_s(mod.local.get(oldAux, i32), mod.i32.const(0)),
                        mod.block(null, [
                            mod.local.set(oldCount, mod.i32.load(0, 0, mod.local.get(oldAux, i32))),
                            mod.if(
                                mod.i32.lt_s(mod.local.get(oldCount, i32), mod.i32.const(0)),
                                mod.local.set(oldCount, mod.i32.const(0)),
                            ),
                            mod.if(
                                mod.i32.gt_s(mod.local.get(oldCount, i32), mod.i32.const(0)),
                                mod.block(null, [
                                    emitHoistKeyHeader(mod, safeKeyPtr, keyLen, keyW0),
                                    mod.local.set(scanPtr, mod.i32.add(mod.local.get(oldAux, i32), mod.i32.const(4))),
                                    mod.local.set(scanEnd, mod.i32.add(mod.local.get(scanPtr, i32), mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(3)))),
                                    mod.block("__jos_scan_done", [
                                        mod.loop("__jos_scan_lp", mod.block(null, [
                                            mod.br("__jos_scan_done", mod.i32.ge_u(mod.local.get(scanPtr, i32), mod.local.get(scanEnd, i32))),
                                            mod.local.set(entryKey, mod.i32.load(0, 0, mod.local.get(scanPtr, i32))),
                                            emitIfKeyEquals(
                                                mod,
                                                entryKey,
                                                safeKeyPtr,
                                                keyLen,
                                                keyW0,
                                                eqEnd,
                                                eqIdx,
                                                "jos",
                                                mod.block(null, [
                                                    mod.local.set(foundOff, mod.i32.sub(mod.local.get(scanPtr, i32), mod.local.get(oldAux, i32))),
                                                    mod.br("__jos_scan_done"),
                                                ], binaryen.none),
                                            ),
                                            mod.local.set(scanPtr, mod.i32.add(mod.local.get(scanPtr, i32), mod.i32.const(8))),
                                            mod.br("__jos_scan_lp"),
                                        ], binaryen.none)),
                                    ], binaryen.none),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),
        ),
        mod.if(
            mod.i32.ge_s(mod.local.get(foundOff, i32), mod.i32.const(0)),
            // Overwrite existing key in fresh copied buffer (preserving insertion order)
            mod.block(null, [
                mod.local.set(
                    newBuf,
                    mod.call("__alloc", [
                        mod.i32.add(mod.i32.const(4), mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(3))),
                    ], i32),
                ),
                mod.i32.store(0, 0, mod.local.get(newBuf, i32), mod.local.get(oldCount, i32)),
                mod.mem.copy(
                    mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                    mod.i32.add(mod.local.get(oldAux, i32), mod.i32.const(4)),
                    mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(3)),
                ),
                mod.i32.store(
                    4, 0,
                    mod.i32.add(mod.local.get(newBuf, i32), mod.local.get(foundOff, i32)),
                    mod.local.get(valNode, i32),
                ),
            ], binaryen.none),
            // Append new [key, val] entry to fresh copied buffer
            mod.block(null, [
                mod.local.set(newCount, mod.i32.add(mod.local.get(oldCount, i32), mod.i32.const(1))),
                mod.local.set(
                    newBuf,
                    mod.call("__alloc", [
                        mod.i32.add(mod.i32.const(4), mod.i32.shl(mod.local.get(newCount, i32), mod.i32.const(3))),
                    ], i32),
                ),
                mod.i32.store(0, 0, mod.local.get(newBuf, i32), mod.local.get(newCount, i32)),
                mod.if(
                    mod.i32.gt_s(mod.local.get(oldCount, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                        mod.i32.add(mod.local.get(oldAux, i32), mod.i32.const(4)),
                        mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(3)),
                    ),
                ),
                mod.i32.store(
                    4, 0,
                    mod.i32.add(mod.local.get(newBuf, i32), mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(3))),
                    mod.local.get(safeKeyPtr, i32),
                ),
                mod.i32.store(
                    8, 0,
                    mod.i32.add(mod.local.get(newBuf, i32), mod.i32.shl(mod.local.get(oldCount, i32), mod.i32.const(3))),
                    mod.local.get(valNode, i32),
                ),
            ], binaryen.none),
        ),
        emitAllocJsonNode(
            mod,
            newNode,
            mod.i32.const(JSON_TAG_OBJECT),
            mod.local.get(newBuf, i32),
            mod.f64.const(0.0),
        ),
        mod.local.get(newNode, i32),
    ], i32);

    mod.addFunction("json_obj_set", binaryen.createType([i32, i32, i32]), i32, L.vars, body);
}

/**
 * Generate the pure-WASM `json_to_string(nodePtr: i32) -> i32` builtin.
 * Serializes any JSON DOM node (built via builders or parsed via `json_parse`)
 * to a compact RFC 8259 JSON string in linear memory using an explicit heap-
 * allocated traversal stack (zero WASM recursion) and geometric 2x output
 * buffer growth. Invalid handles (`<= 0`) serialize to `"null"`.
 */
export function generateJsonToString(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const nodePtr = 0;
    const L = new LocalAlloc(1);

    const serialized = emitJsonSerializerCore(
        mod,
        L,
        mod.local.get(nodePtr, i32),
        mod.i32.const(64),
    );
    const resPtr = L.i32();

    const body = mod.block(null, [
        mod.if(
            mod.i32.le_s(mod.local.get(nodePtr, i32), mod.i32.const(0)),
            emitAllocAsciiString(mod, resPtr, "null"),
            mod.block(null, [
                serialized.expr,
                mod.local.set(resPtr, mod.local.get(serialized.outPtrLocal, i32)),
            ], binaryen.none),
        ),
        mod.local.get(resPtr, i32),
    ], i32);

    mod.addFunction("json_to_string", binaryen.createType([i32]), i32, L.vars, body);
}

// =============================================================================
// Combined Registry Exports for Stage 2 Extraction & Testing
// =============================================================================

/**
 * Combined registry of all 15 zero-import pure-WASM JSON parsing & inspection
 * builtin generators for Stage 2 self-hosted compiler extraction and parity testing.
 */
export const WASM_NATIVE_JSON_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    jsonParse: generateJsonParse,
    jsonStringify: generateJsonStringify,
    json_parse: generateJsonDomParse,
    json_kind: generateJsonKind,
    json_bool: generateJsonBool,
    json_int: generateJsonInt,
    json_float: generateJsonFloat,
    json_is_int: generateJsonIsInt,
    json_str: generateJsonStr,
    json_len: generateJsonLen,
    json_at: generateJsonAt,
    json_has: generateJsonHas,
    json_field: generateJsonField,
    json_field_str: generateJsonFieldStr,
    json_keys: generateJsonKeys,
};

/**
 * Combined registry of all 11 zero-import pure-WASM structured JSON DOM builder
 * and node serializer builtin generators for Stage 2 extraction and parity testing.
 */
export const WASM_NATIVE_JSON_BUILDER_GENERATORS: Readonly<Record<string, (mod: binaryen.Module) => void>> = {
    json_null: generateJsonNull,
    json_from_bool: generateJsonFromBool,
    json_from_int: generateJsonFromInt,
    json_from_int64: generateJsonFromInt64,
    json_from_float: generateJsonFromFloat,
    json_from_str: generateJsonFromStr,
    json_arr_new: generateJsonArrNew,
    json_arr_push: generateJsonArrPush,
    json_obj_new: generateJsonObjNew,
    json_obj_set: generateJsonObjSet,
    json_to_string: generateJsonToString,
};

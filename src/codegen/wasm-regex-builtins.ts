// =============================================================================
// WASM-Native Linear-Time PikeVM / Thompson NFA Regex Builtins (Zero Host Calls)
// =============================================================================
// Deduplicated pure-WASM regex engine shared across all 7 regex builtins:
//   - regexTest(pattern: String, input: String) -> Bool
//   - regexMatch(pattern: String, input: String) -> String
//   - regexCaptures(pattern: String, input: String) -> Array<String>
//   - regexCapturesAt(pattern: String, input: String, startIndex: Int) -> Array<String>
//   - regexMatchAll(pattern: String, input: String) -> Array<String>
//   - regexFindAllCaptures(pattern: String, input: String) -> Array<Array<String>>
//   - regexReplace(input: String, pattern: String, replacement: String) -> String
//
// Architecture:
//   Two shared internal WASM helpers eliminate code duplication across builtins:
//     1. `__regex_compile(patPtr: i32) -> i32`
//        Decodes pattern UTF-8, compiles iterative Thompson NFA bytecode
//        (16 bytes/insn), extracts anchor / ASCII literal prefix metadata, and
//        pre-allocates reusable PikeVM scratch & result buffers in one heap
//        NFA object (or returns 0 on malformed syntax).
//     2. `__regex_exec_compiled(nfaPtr: i32, inputPtr: i32, startByte: i32) -> i32`
//        4-byte SWAR ASCII fast-path skips UTF-8 decoding and allocations for
//        ASCII inputs; anchor (`^`, `(?m)^`) and ASCII literal first-byte
//        prefix skipping jump straight to candidate positions; iterative
//        O(n * m) PikeVM guarantees leftmost-first semantics and ReDoS immunity.
//        Returns a pointer to `[numCaps, nextSearchByte, s0, e0, s1, e1, ...]`
//        in UTF-8 byte offsets (or 0 on no match).
//
//   All 7 public builtins are thin wrappers that compile the NFA once per call
//   and invoke `__regex_exec_compiled` (in a loop for global builtins).
//   Zero mutable globals beyond Edict's standard `__heap_start`/`__heap_ptr`
//   ensures full re-entrancy, `__heap_reset` safety, and Stage 2 compatibility.

import * as binaryen from "./wasm-encoder.js";
import { ARRAY_MAGIC } from "./wasm-runtime-builtins.js";

// =============================================================================
// NFA Bytecode & Struct Layout Constants
// =============================================================================

const OP_CHAR = 0;
const OP_ANY = 1;
const OP_CLASS = 2;
const OP_SPLIT = 3;
const OP_JMP = 4;
const OP_SAVE = 5;
const OP_ASSERT = 6;
const OP_MATCH = 7;

const ASSERT_BOS = 0;
const ASSERT_EOS = 1;
const ASSERT_BOL = 2;
const ASSERT_EOL = 3;
const ASSERT_WORD_BOUND = 4;
const ASSERT_NON_WORD_BOUND = 5;

const FLAG_I = 1;
const FLAG_M = 2;
const FLAG_S = 4;

const PREFIX_NONE = 0;
const PREFIX_BOS = 1;
const PREFIX_BOL = 2;
const PREFIX_LIT = 3;

const MAX_CAPS = 32; // group 0 (full match) + groups 1..31
const MAX_PROG_INSNS = 16384;
const MAX_GROUP_DEPTH = 256;
const MAX_QUANT_REPEAT = 4096;

const ASCII_MASK = -2139062144; // 0x80808080 as signed i32

// Compiled NFA struct offsets (72 bytes total)
const NFA_OFF_PROG_PTR = 0;
const NFA_OFF_PROG_LEN = 4;
const NFA_OFF_NUM_CAPS = 8;
const NFA_OFF_NUM_SLOTS = 12;
const NFA_OFF_CURR_PCS = 16;
const NFA_OFF_NEXT_PCS = 20;
const NFA_OFF_VISITED_GEN = 24;
const NFA_OFF_CUR_GEN = 28;
const NFA_OFF_DFS_STACK = 32;
const NFA_OFF_CURR_SAVES = 36;
const NFA_OFF_NEXT_SAVES = 40;
const NFA_OFF_WORK_SAVES = 44;
const NFA_OFF_BEST_SAVES = 48;
const NFA_OFF_PREFIX_KIND = 52;
const NFA_OFF_PREFIX_BYTE = 56;
const NFA_OFF_PREFIX_CI = 60;
const NFA_OFF_RES_BUF = 64;
const NFA_STRUCT_BYTES = 72;

// Match result struct offsets (`resBuf`):
//   +0: numCaps (i32)
//   +4: nextSearchByte (i32)
//   +8 + g*8: startByteG (i32, or -1 if unmatched)
//   +12 + g*8: endByteG (i32, or -1 if unmatched)
const RES_OFF_NUM_CAPS = 0;
const RES_OFF_NEXT_BYTE = 4;
const RES_OFF_GROUPS = 8;

// =============================================================================
// Idempotent Internal Helper Emission Tracking
// =============================================================================

const emittedCompileMods = new WeakSet<binaryen.Module>();
const emittedExecMods = new WeakSet<binaryen.Module>();

function modHasFuncOrImport(mod: binaryen.Module, name: string): boolean {
    const m = mod as unknown as {
        functions?: Array<{ name: string }>;
        imports?: Array<{ name: string }>;
    };
    if (Array.isArray(m.functions) && m.functions.some(f => f.name === name)) return true;
    if (Array.isArray(m.imports) && m.imports.some(f => f.name === name)) return true;
    return false;
}

/**
 * Emit `__regex_compile` and `__regex_exec_compiled` into `mod` once per module
 * unless already defined or imported (e.g. via Stage 2 sentinel extraction).
 */
function ensureRegexHelpers(mod: binaryen.Module): void {
    if (!emittedCompileMods.has(mod) && !modHasFuncOrImport(mod, "__regex_compile")) {
        generateRegexCompile(mod);
    }
    if (!emittedExecMods.has(mod) && !modHasFuncOrImport(mod, "__regex_exec_compiled")) {
        generateRegexExecCompiled(mod);
    }
}

// =============================================================================
// Internal WASM Expression & Local Helpers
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
}

class LabelGen {
    private n = 0;
    constructor(private readonly pfx: string) {}
    next(tag: string): string {
        return `__re_${this.pfx}_${tag}_${this.n++}`;
    }
}

function get(mod: binaryen.Module, local: number): binaryen.ExpressionRef {
    return mod.local.get(local, binaryen.i32);
}

function set(mod: binaryen.Module, local: number, val: binaryen.ExpressionRef): binaryen.ExpressionRef {
    return mod.local.set(local, val);
}

function c(mod: binaryen.Module, val: number): binaryen.ExpressionRef {
    return mod.i32.const(val);
}

/** Allocate an empty Edict string (`[0]`) into `dstLocal`. */
function emitAllocEmptyString(mod: binaryen.Module, dstLocal: number): binaryen.ExpressionRef {
    return mod.block(null, [
        set(mod, dstLocal, mod.call("__alloc", [c(mod, 4)], binaryen.i32)),
        mod.i32.store(0, 0, get(mod, dstLocal), c(mod, 0)),
    ], binaryen.none);
}

/** Allocate an empty growable Edict array (`[ARRAY_MAGIC][0][0]`, pointer at `[len]`). */
function emitAllocEmptyArray(
    mod: binaryen.Module,
    arrBaseLocal: number,
    arrPtrLocal: number,
): binaryen.ExpressionRef {
    return mod.block(null, [
        set(mod, arrBaseLocal, mod.call("__alloc", [c(mod, 12)], binaryen.i32)),
        mod.i32.store(0, 0, get(mod, arrBaseLocal), c(mod, ARRAY_MAGIC)),
        mod.i32.store(4, 0, get(mod, arrBaseLocal), c(mod, 0)),
        set(mod, arrPtrLocal, mod.i32.add(get(mod, arrBaseLocal), c(mod, 8))),
        mod.i32.store(0, 0, get(mod, arrPtrLocal), c(mod, 0)),
    ], binaryen.none);
}

/** Copy an Edict string `[len:i32][bytes...]` into a fresh heap allocation. */
function emitCopyString(
    mod: binaryen.Module,
    srcPtrLocal: number,
    dstLocal: number,
    lenLocal: number,
): binaryen.ExpressionRef {
    return mod.block(null, [
        set(mod, lenLocal, mod.i32.load(0, 0, get(mod, srcPtrLocal))),
        mod.if(mod.i32.lt_s(get(mod, lenLocal), c(mod, 0)), set(mod, lenLocal, c(mod, 0))),
        set(mod, dstLocal, mod.call("__alloc", [mod.i32.add(c(mod, 4), get(mod, lenLocal))], binaryen.i32)),
        mod.i32.store(0, 0, get(mod, dstLocal), get(mod, lenLocal)),
        mod.if(
            mod.i32.gt_s(get(mod, lenLocal), c(mod, 0)),
            mod.mem.copy(
                mod.i32.add(get(mod, dstLocal), c(mod, 4)),
                mod.i32.add(get(mod, srcPtrLocal), c(mod, 4)),
                get(mod, lenLocal),
            ),
        ),
    ], binaryen.none);
}

/** Slice raw UTF-8 bytes `[startByteExpr .. endByteExpr)` of `inputPtr` into a fresh Edict string. */
function emitSliceBytes(
    mod: binaryen.Module,
    inputPtrLocal: number,
    startByteExpr: binaryen.ExpressionRef,
    endByteExpr: binaryen.ExpressionRef,
    dstLocal: number,
    tmpStartByte: number,
    tmpLen: number,
): binaryen.ExpressionRef {
    return mod.block(null, [
        set(mod, tmpStartByte, startByteExpr),
        set(mod, tmpLen, mod.i32.sub(endByteExpr, get(mod, tmpStartByte))),
        mod.if(mod.i32.lt_s(get(mod, tmpLen), c(mod, 0)), set(mod, tmpLen, c(mod, 0))),
        set(mod, dstLocal, mod.call("__alloc", [mod.i32.add(c(mod, 4), get(mod, tmpLen))], binaryen.i32)),
        mod.i32.store(0, 0, get(mod, dstLocal), get(mod, tmpLen)),
        mod.if(
            mod.i32.gt_s(get(mod, tmpLen), c(mod, 0)),
            mod.mem.copy(
                mod.i32.add(get(mod, dstLocal), c(mod, 4)),
                mod.i32.add(mod.i32.add(get(mod, inputPtrLocal), c(mod, 4)), get(mod, tmpStartByte)),
                get(mod, tmpLen),
            ),
        ),
    ], binaryen.none);
}

/** Build a growable `Array<String>` from a non-null `resPtr` match result struct. */
function emitBuildCapturesArray(
    mod: binaryen.Module,
    lbl: LabelGen,
    inputPtrLocal: number,
    resPtrLocal: number,
    arrBaseLocal: number,
    arrPtrLocal: number,
    numCapsLocal: number,
    giLocal: number,
    capSLocal: number,
    capELocal: number,
    elemPtrLocal: number,
    tmpStartLocal: number,
    tmpLenLocal: number,
): binaryen.ExpressionRef {
    const capDone = lbl.next("cap_done");
    const capLp = lbl.next("cap_lp");
    return mod.block(null, [
        set(mod, numCapsLocal, mod.i32.load(RES_OFF_NUM_CAPS, 0, get(mod, resPtrLocal))),
        set(mod, arrBaseLocal, mod.call("__alloc", [
            mod.i32.add(c(mod, 12), mod.i32.shl(get(mod, numCapsLocal), c(mod, 2))),
        ], binaryen.i32)),
        mod.i32.store(0, 0, get(mod, arrBaseLocal), c(mod, ARRAY_MAGIC)),
        mod.i32.store(4, 0, get(mod, arrBaseLocal), get(mod, numCapsLocal)),
        set(mod, arrPtrLocal, mod.i32.add(get(mod, arrBaseLocal), c(mod, 8))),
        mod.i32.store(0, 0, get(mod, arrPtrLocal), get(mod, numCapsLocal)),
        set(mod, giLocal, c(mod, 0)),
        mod.block(capDone, [
            mod.loop(capLp, mod.block(null, [
                mod.br(capDone, mod.i32.ge_s(get(mod, giLocal), get(mod, numCapsLocal))),
                set(mod, capSLocal, mod.i32.load(
                    RES_OFF_GROUPS, 0,
                    mod.i32.add(get(mod, resPtrLocal), mod.i32.shl(get(mod, giLocal), c(mod, 3))),
                )),
                set(mod, capELocal, mod.i32.load(
                    RES_OFF_GROUPS + 4, 0,
                    mod.i32.add(get(mod, resPtrLocal), mod.i32.shl(get(mod, giLocal), c(mod, 3))),
                )),
                mod.if(
                    mod.i32.or(
                        mod.i32.lt_s(get(mod, capSLocal), c(mod, 0)),
                        mod.i32.lt_s(get(mod, capELocal), get(mod, capSLocal)),
                    ),
                    emitAllocEmptyString(mod, elemPtrLocal),
                    emitSliceBytes(
                        mod,
                        inputPtrLocal,
                        get(mod, capSLocal),
                        get(mod, capELocal),
                        elemPtrLocal,
                        tmpStartLocal,
                        tmpLenLocal,
                    ),
                ),
                mod.i32.store(
                    4, 0,
                    mod.i32.add(get(mod, arrPtrLocal), mod.i32.shl(get(mod, giLocal), c(mod, 2))),
                    get(mod, elemPtrLocal),
                ),
                set(mod, giLocal, mod.i32.add(get(mod, giLocal), c(mod, 1))),
                mod.br(capLp),
            ], binaryen.none)),
        ], binaryen.none),
    ], binaryen.none);
}

/** Append an `i32` element onto a growable Edict array, doubling capacity when full. */
function emitGrowableArrayPush(
    mod: binaryen.Module,
    arrPtrLocal: number,
    arrLenLocal: number,
    arrCapLocal: number,
    elemExpr: binaryen.ExpressionRef,
    tmpNewCap: number,
    tmpNewBase: number,
    tmpNewPtr: number,
): binaryen.ExpressionRef {
    return mod.block(null, [
        mod.if(
            mod.i32.ge_s(get(mod, arrLenLocal), get(mod, arrCapLocal)),
            mod.block(null, [
                set(mod, tmpNewCap, mod.if(
                    mod.i32.le_s(get(mod, arrCapLocal), c(mod, 0)),
                    c(mod, 8),
                    mod.i32.shl(get(mod, arrCapLocal), c(mod, 1)),
                )),
                set(mod, tmpNewBase, mod.call("__alloc", [
                    mod.i32.add(c(mod, 12), mod.i32.shl(get(mod, tmpNewCap), c(mod, 2))),
                ], binaryen.i32)),
                mod.i32.store(0, 0, get(mod, tmpNewBase), c(mod, ARRAY_MAGIC)),
                mod.i32.store(4, 0, get(mod, tmpNewBase), get(mod, tmpNewCap)),
                set(mod, tmpNewPtr, mod.i32.add(get(mod, tmpNewBase), c(mod, 8))),
                mod.if(
                    mod.i32.gt_s(get(mod, arrLenLocal), c(mod, 0)),
                    mod.mem.copy(
                        mod.i32.add(get(mod, tmpNewPtr), c(mod, 4)),
                        mod.i32.add(get(mod, arrPtrLocal), c(mod, 4)),
                        mod.i32.shl(get(mod, arrLenLocal), c(mod, 2)),
                    ),
                ),
                set(mod, arrPtrLocal, get(mod, tmpNewPtr)),
                set(mod, arrCapLocal, get(mod, tmpNewCap)),
            ], binaryen.none),
        ),
        mod.i32.store(
            4, 0,
            mod.i32.add(get(mod, arrPtrLocal), mod.i32.shl(get(mod, arrLenLocal), c(mod, 2))),
            elemExpr,
        ),
        set(mod, arrLenLocal, mod.i32.add(get(mod, arrLenLocal), c(mod, 1))),
        mod.i32.store(0, 0, get(mod, arrPtrLocal), get(mod, arrLenLocal)),
    ], binaryen.none);
}

/** Check if codepoint in `cpLocal` is an ASCII word character `[0-9A-Za-z_]`. */
function emitIsWordChar(mod: binaryen.Module, cpLocal: number): binaryen.ExpressionRef {
    const g = () => get(mod, cpLocal);
    return mod.i32.or(
        mod.i32.or(
            mod.i32.and(mod.i32.ge_s(g(), c(mod, 48)), mod.i32.le_s(g(), c(mod, 57))),
            mod.i32.and(mod.i32.ge_s(g(), c(mod, 65)), mod.i32.le_s(g(), c(mod, 90))),
        ),
        mod.i32.or(
            mod.i32.and(mod.i32.ge_s(g(), c(mod, 97)), mod.i32.le_s(g(), c(mod, 122))),
            mod.i32.eq(g(), c(mod, 95)),
        ),
    );
}

/** Decode ASCII hex digit in `chLocal` to `0..15`, or `-1` if invalid. */
function emitDecodeHexDigit(mod: binaryen.Module, chLocal: number, outLocal: number): binaryen.ExpressionRef {
    const g = () => get(mod, chLocal);
    return mod.if(
        mod.i32.and(mod.i32.ge_s(g(), c(mod, 48)), mod.i32.le_s(g(), c(mod, 57))),
        set(mod, outLocal, mod.i32.sub(g(), c(mod, 48))),
        mod.if(
            mod.i32.and(mod.i32.ge_s(g(), c(mod, 65)), mod.i32.le_s(g(), c(mod, 70))),
            set(mod, outLocal, mod.i32.sub(g(), c(mod, 55))),
            mod.if(
                mod.i32.and(mod.i32.ge_s(g(), c(mod, 97)), mod.i32.le_s(g(), c(mod, 102))),
                set(mod, outLocal, mod.i32.sub(g(), c(mod, 87))),
                set(mod, outLocal, c(mod, -1)),
            ),
        ),
    );
}

// =============================================================================
// 1. UTF-8 Codepoint Decoder
// =============================================================================

interface DecodedUtf8 {
    expr: binaryen.ExpressionRef;
    cpBuf: number;
    offBuf: number;
    cpLen: number;
    byteLen: number;
}

/**
 * Decode an Edict UTF-8 string into `cpBuf[0..cpLen-1]` (Unicode codepoints)
 * and optionally `offBuf[0..cpLen]` (UTF-8 byte offsets, `offBuf[cpLen] == byteLen`).
 */
function emitDecodeUtf8(
    mod: binaryen.Module,
    L: LocalAlloc,
    lbl: LabelGen,
    strPtrLocal: number,
    needOffsets: boolean,
): DecodedUtf8 {
    const byteLen = L.i32();
    const cpBuf = L.i32();
    const offBuf = needOffsets ? L.i32() : -1;
    const cpLen = L.i32();
    const bi = L.i32();
    const b0 = L.i32();
    const b1 = L.i32();
    const b2 = L.i32();
    const b3 = L.i32();
    const cp = L.i32();
    const adv = L.i32();
    const base = L.i32();

    const doneLbl = lbl.next("u8_done");
    const loopLbl = lbl.next("u8_lp");

    const loadB = (offExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load8_u(0, 0, mod.i32.add(get(mod, base), offExpr));

    const allocStmts: binaryen.ExpressionRef[] = [
        set(mod, byteLen, mod.i32.load(0, 0, get(mod, strPtrLocal))),
        mod.if(
            mod.i32.lt_s(get(mod, byteLen), c(mod, 0)),
            set(mod, byteLen, c(mod, 0)),
        ),
        set(mod, base, mod.i32.add(get(mod, strPtrLocal), c(mod, 4))),
        set(mod, cpBuf, mod.call("__alloc", [mod.i32.shl(mod.i32.add(get(mod, byteLen), c(mod, 1)), c(mod, 2))], binaryen.i32)),
    ];
    if (needOffsets) {
        allocStmts.push(
            set(mod, offBuf, mod.call("__alloc", [mod.i32.shl(mod.i32.add(get(mod, byteLen), c(mod, 1)), c(mod, 2))], binaryen.i32)),
        );
    }

    const bodyStmts: binaryen.ExpressionRef[] = [
        ...allocStmts,
        set(mod, cpLen, c(mod, 0)),
        set(mod, bi, c(mod, 0)),
        mod.block(doneLbl, [
            mod.loop(loopLbl, mod.block(null, [
                mod.br(doneLbl, mod.i32.ge_s(get(mod, bi), get(mod, byteLen))),
                set(mod, b0, loadB(get(mod, bi))),
                set(mod, cp, get(mod, b0)),
                set(mod, adv, c(mod, 1)),
                mod.if(
                    mod.i32.ge_u(get(mod, b0), c(mod, 0x80)),
                    mod.if(
                        mod.i32.and(
                            mod.i32.eq(mod.i32.and(get(mod, b0), c(mod, 0xE0)), c(mod, 0xC0)),
                            mod.i32.lt_s(mod.i32.add(get(mod, bi), c(mod, 1)), get(mod, byteLen)),
                        ),
                        mod.block(null, [
                            set(mod, b1, loadB(mod.i32.add(get(mod, bi), c(mod, 1)))),
                            mod.if(
                                mod.i32.eq(mod.i32.and(get(mod, b1), c(mod, 0xC0)), c(mod, 0x80)),
                                mod.block(null, [
                                    set(mod, cp, mod.i32.or(
                                        mod.i32.shl(mod.i32.and(get(mod, b0), c(mod, 0x1F)), c(mod, 6)),
                                        mod.i32.and(get(mod, b1), c(mod, 0x3F)),
                                    )),
                                    set(mod, adv, c(mod, 2)),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.and(
                                mod.i32.eq(mod.i32.and(get(mod, b0), c(mod, 0xF0)), c(mod, 0xE0)),
                                mod.i32.lt_s(mod.i32.add(get(mod, bi), c(mod, 2)), get(mod, byteLen)),
                            ),
                            mod.block(null, [
                                set(mod, b1, loadB(mod.i32.add(get(mod, bi), c(mod, 1)))),
                                set(mod, b2, loadB(mod.i32.add(get(mod, bi), c(mod, 2)))),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.eq(mod.i32.and(get(mod, b1), c(mod, 0xC0)), c(mod, 0x80)),
                                        mod.i32.eq(mod.i32.and(get(mod, b2), c(mod, 0xC0)), c(mod, 0x80)),
                                    ),
                                    mod.block(null, [
                                        set(mod, cp, mod.i32.or(
                                            mod.i32.or(
                                                mod.i32.shl(mod.i32.and(get(mod, b0), c(mod, 0x0F)), c(mod, 12)),
                                                mod.i32.shl(mod.i32.and(get(mod, b1), c(mod, 0x3F)), c(mod, 6)),
                                            ),
                                            mod.i32.and(get(mod, b2), c(mod, 0x3F)),
                                        )),
                                        set(mod, adv, c(mod, 3)),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                            mod.if(
                                mod.i32.and(
                                    mod.i32.eq(mod.i32.and(get(mod, b0), c(mod, 0xF8)), c(mod, 0xF0)),
                                    mod.i32.lt_s(mod.i32.add(get(mod, bi), c(mod, 3)), get(mod, byteLen)),
                                ),
                                mod.block(null, [
                                    set(mod, b1, loadB(mod.i32.add(get(mod, bi), c(mod, 1)))),
                                    set(mod, b2, loadB(mod.i32.add(get(mod, bi), c(mod, 2)))),
                                    set(mod, b3, loadB(mod.i32.add(get(mod, bi), c(mod, 3)))),
                                    mod.if(
                                        mod.i32.and(
                                            mod.i32.eq(mod.i32.and(get(mod, b1), c(mod, 0xC0)), c(mod, 0x80)),
                                            mod.i32.and(
                                                mod.i32.eq(mod.i32.and(get(mod, b2), c(mod, 0xC0)), c(mod, 0x80)),
                                                mod.i32.eq(mod.i32.and(get(mod, b3), c(mod, 0xC0)), c(mod, 0x80)),
                                            ),
                                        ),
                                        mod.block(null, [
                                            set(mod, cp, mod.i32.or(
                                                mod.i32.or(
                                                    mod.i32.shl(mod.i32.and(get(mod, b0), c(mod, 0x07)), c(mod, 18)),
                                                    mod.i32.shl(mod.i32.and(get(mod, b1), c(mod, 0x3F)), c(mod, 12)),
                                                ),
                                                mod.i32.or(
                                                    mod.i32.shl(mod.i32.and(get(mod, b2), c(mod, 0x3F)), c(mod, 6)),
                                                    mod.i32.and(get(mod, b3), c(mod, 0x3F)),
                                                ),
                                            )),
                                            set(mod, adv, c(mod, 4)),
                                        ], binaryen.none),
                                    ),
                                ], binaryen.none),
                            ),
                        ),
                    ),
                ),
                mod.i32.store(0, 0, mod.i32.add(get(mod, cpBuf), mod.i32.shl(get(mod, cpLen), c(mod, 2))), get(mod, cp)),
                ...(needOffsets
                    ? [mod.i32.store(0, 0, mod.i32.add(get(mod, offBuf), mod.i32.shl(get(mod, cpLen), c(mod, 2))), get(mod, bi))]
                    : []),
                set(mod, cpLen, mod.i32.add(get(mod, cpLen), c(mod, 1))),
                set(mod, bi, mod.i32.add(get(mod, bi), get(mod, adv))),
                mod.br(loopLbl),
            ], binaryen.none)),
        ], binaryen.none),
        ...(needOffsets
            ? [mod.i32.store(0, 0, mod.i32.add(get(mod, offBuf), mod.i32.shl(get(mod, cpLen), c(mod, 2))), get(mod, byteLen))]
            : []),
    ];

    return {
        expr: mod.block(null, bodyStmts, binaryen.none),
        cpBuf,
        offBuf,
        cpLen,
        byteLen,
    };
}

// =============================================================================
// 2. Shared Internal Helper: `__regex_compile(patPtr: i32) -> i32`
// =============================================================================

/**
 * Generate the shared internal WASM helper `__regex_compile(patPtr: i32) -> i32`.
 * Compiles a UTF-8 regex pattern into a heap-allocated NFA object containing
 * bytecode, anchor/literal prefix skip metadata, and pre-allocated PikeVM
 * scratch + result buffers. Returns `0` on invalid syntax without trapping.
 * Zero host imports; calls only `__alloc`.
 */
export function generateRegexCompile(mod: binaryen.Module): void {
    emittedCompileMods.add(mod);
    const patPtr = 0;
    const L = new LocalAlloc(1);
    const lbl = new LabelGen("cmp");

    const patDec = emitDecodeUtf8(mod, L, lbl, patPtr, false);
    const patCpBuf = patDec.cpBuf;
    const patLen = patDec.cpLen;

    const valid = L.i32();
    const progPtr = L.i32();
    const progLen = L.i32();
    const progCap = L.i32();
    const numCaps = L.i32();
    const flags = L.i32();

    // Group stack: 24 bytes per frame:
    //   +0 groupStart, +4 branchStart, +8 jmpListHead, +12 capIdx, +16 savedFlags
    const grpStack = L.i32();
    const grpDepth = L.i32();
    const framePtr = L.i32();

    // Parser cursor & atom state
    const patPos = L.i32();
    const ch = L.i32();
    const lastAtomStart = L.i32();
    const hasLastAtom = L.i32();

    // Scratch locals
    const tmpPtr = L.i32();
    const tmpCap = L.i32();
    const tmpA = L.i32();
    const tmpB = L.i32();
    const tmpC = L.i32();
    const tmpD = L.i32();
    const tmpE = L.i32();
    const tmpF = L.i32();
    const k = L.i32();
    const opTmp = L.i32();

    // Quantifier parsing locals
    const savedPos = L.i32();
    const isQuant = L.i32();
    const qMin = L.i32();
    const qMax = L.i32();
    const qHasMax = L.i32();
    const qLazy = L.i32();
    const atomLen = L.i32();
    const finalEnd = L.i32();

    // Character class locals
    const clsPtr = L.i32();
    const clsLen = L.i32();
    const clsCap = L.i32();
    const clsNeg = L.i32();
    const clsFirst = L.i32();
    const clsClosed = L.i32();
    const clsItemKind = L.i32();
    const clsChar = L.i32();
    const clsEndChar = L.i32();
    const clsEndKind = L.i32();

    // Inline flag parsing locals
    const newFlags = L.i32();
    const negFlag = L.i32();
    const sawFlag = L.i32();

    // Output NFA struct + prefix metadata locals
    const nfaPtr = L.i32();
    const numSlots = L.i32();
    const savesBytes = L.i32();
    const visitedGen = L.i32();
    const prefixKind = L.i32();
    const prefixByte = L.i32();
    const prefixCi = L.i32();

    const loadPat = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load(0, 0, mod.i32.add(get(mod, patCpBuf), mod.i32.shl(idxExpr, c(mod, 2))));

    const insnAddr = (pcExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.add(get(mod, progPtr), mod.i32.shl(pcExpr, c(mod, 4)));

    const emitEnsureProg = (needExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => {
        const gDone = lbl.next("pg_done");
        const gLp = lbl.next("pg_lp");
        return mod.block(null, [
            set(mod, tmpA, needExpr),
            mod.if(
                mod.i32.gt_s(get(mod, tmpA), c(mod, MAX_PROG_INSNS)),
                set(mod, valid, c(mod, 0)),
                mod.if(
                    mod.i32.gt_s(get(mod, tmpA), get(mod, progCap)),
                    mod.block(null, [
                        set(mod, tmpCap, get(mod, progCap)),
                        mod.block(gDone, [
                            mod.loop(gLp, mod.block(null, [
                                mod.br(gDone, mod.i32.ge_s(get(mod, tmpCap), get(mod, tmpA))),
                                set(mod, tmpCap, mod.i32.shl(get(mod, tmpCap), c(mod, 1))),
                                mod.br(gLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                        set(mod, tmpPtr, mod.call("__alloc", [mod.i32.shl(get(mod, tmpCap), c(mod, 4))], binaryen.i32)),
                        mod.if(
                            mod.i32.gt_s(get(mod, progLen), c(mod, 0)),
                            mod.mem.copy(get(mod, tmpPtr), get(mod, progPtr), mod.i32.shl(get(mod, progLen), c(mod, 4))),
                        ),
                        set(mod, progPtr, get(mod, tmpPtr)),
                        set(mod, progCap, get(mod, tmpCap)),
                    ], binaryen.none),
                ),
            ),
        ], binaryen.none);
    };

    const emitWriteInsn = (
        pcExpr: binaryen.ExpressionRef,
        opExpr: binaryen.ExpressionRef,
        a1Expr: binaryen.ExpressionRef,
        a2Expr: binaryen.ExpressionRef,
        a3Expr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, tmpPtr, insnAddr(pcExpr)),
            mod.i32.store(0, 0, get(mod, tmpPtr), opExpr),
            mod.i32.store(4, 0, get(mod, tmpPtr), a1Expr),
            mod.i32.store(8, 0, get(mod, tmpPtr), a2Expr),
            mod.i32.store(12, 0, get(mod, tmpPtr), a3Expr),
        ], binaryen.none);

    const emitPushInsn = (
        opExpr: binaryen.ExpressionRef,
        a1Expr: binaryen.ExpressionRef,
        a2Expr: binaryen.ExpressionRef,
        a3Expr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            emitEnsureProg(mod.i32.add(get(mod, progLen), c(mod, 1))),
            mod.if(
                get(mod, valid),
                mod.block(null, [
                    emitWriteInsn(get(mod, progLen), opExpr, a1Expr, a2Expr, a3Expr),
                    set(mod, progLen, mod.i32.add(get(mod, progLen), c(mod, 1))),
                ], binaryen.none),
            ),
        ], binaryen.none);

    const emitShiftRight1 = (fromPcLocal: number): binaryen.ExpressionRef => {
        const sDone = lbl.next("sh_done");
        const sLp = lbl.next("sh_lp");
        return mod.block(null, [
            emitEnsureProg(mod.i32.add(get(mod, progLen), c(mod, 1))),
            mod.if(
                get(mod, valid),
                mod.block(null, [
                    set(mod, k, mod.i32.sub(get(mod, progLen), c(mod, 1))),
                    mod.block(sDone, [
                        mod.loop(sLp, mod.block(null, [
                            mod.br(sDone, mod.i32.lt_s(get(mod, k), get(mod, fromPcLocal))),
                            set(mod, tmpPtr, insnAddr(get(mod, k))),
                            set(mod, opTmp, mod.i32.load(0, 0, get(mod, tmpPtr))),
                            set(mod, tmpB, mod.i32.load(4, 0, get(mod, tmpPtr))),
                            set(mod, tmpC, mod.i32.load(8, 0, get(mod, tmpPtr))),
                            set(mod, tmpD, mod.i32.load(12, 0, get(mod, tmpPtr))),
                            mod.if(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                                mod.if(
                                    mod.i32.ge_s(get(mod, tmpB), c(mod, 0)),
                                    set(mod, tmpB, mod.i32.add(get(mod, tmpB), c(mod, 1))),
                                ),
                                mod.if(
                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                    mod.block(null, [
                                        mod.if(
                                            mod.i32.ge_s(get(mod, tmpB), c(mod, 0)),
                                            set(mod, tmpB, mod.i32.add(get(mod, tmpB), c(mod, 1))),
                                        ),
                                        mod.if(
                                            mod.i32.ge_s(get(mod, tmpC), c(mod, 0)),
                                            set(mod, tmpC, mod.i32.add(get(mod, tmpC), c(mod, 1))),
                                        ),
                                    ], binaryen.none),
                                ),
                            ),
                            emitWriteInsn(
                                mod.i32.add(get(mod, k), c(mod, 1)),
                                get(mod, opTmp),
                                get(mod, tmpB),
                                get(mod, tmpC),
                                get(mod, tmpD),
                            ),
                            set(mod, k, mod.i32.sub(get(mod, k), c(mod, 1))),
                            mod.br(sLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, progLen, mod.i32.add(get(mod, progLen), c(mod, 1))),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const emitCloneRange = (srcStartLocal: number, countLocal: number): binaryen.ExpressionRef => {
        const cDone = lbl.next("cl_done");
        const cLp = lbl.next("cl_lp");
        return mod.block(null, [
            emitEnsureProg(mod.i32.add(get(mod, progLen), get(mod, countLocal))),
            mod.if(
                get(mod, valid),
                mod.block(null, [
                    set(mod, tmpE, mod.i32.sub(get(mod, progLen), get(mod, srcStartLocal))),
                    set(mod, k, c(mod, 0)),
                    mod.block(cDone, [
                        mod.loop(cLp, mod.block(null, [
                            mod.br(cDone, mod.i32.ge_s(get(mod, k), get(mod, countLocal))),
                            set(mod, tmpPtr, insnAddr(mod.i32.add(get(mod, srcStartLocal), get(mod, k)))),
                            set(mod, opTmp, mod.i32.load(0, 0, get(mod, tmpPtr))),
                            set(mod, tmpB, mod.i32.load(4, 0, get(mod, tmpPtr))),
                            set(mod, tmpC, mod.i32.load(8, 0, get(mod, tmpPtr))),
                            set(mod, tmpD, mod.i32.load(12, 0, get(mod, tmpPtr))),
                            mod.if(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                                mod.if(
                                    mod.i32.ge_s(get(mod, tmpB), c(mod, 0)),
                                    set(mod, tmpB, mod.i32.add(get(mod, tmpB), get(mod, tmpE))),
                                ),
                                mod.if(
                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                    mod.block(null, [
                                        mod.if(
                                            mod.i32.ge_s(get(mod, tmpB), c(mod, 0)),
                                            set(mod, tmpB, mod.i32.add(get(mod, tmpB), get(mod, tmpE))),
                                        ),
                                        mod.if(
                                            mod.i32.ge_s(get(mod, tmpC), c(mod, 0)),
                                            set(mod, tmpC, mod.i32.add(get(mod, tmpC), get(mod, tmpE))),
                                        ),
                                    ], binaryen.none),
                                ),
                            ),
                            emitWriteInsn(
                                get(mod, progLen),
                                get(mod, opTmp),
                                get(mod, tmpB),
                                get(mod, tmpC),
                                get(mod, tmpD),
                            ),
                            set(mod, progLen, mod.i32.add(get(mod, progLen), c(mod, 1))),
                            set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                            mod.br(cLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const emitAppendClassRange = (loExpr: binaryen.ExpressionRef, hiExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.if(
                mod.i32.ge_s(get(mod, clsLen), get(mod, clsCap)),
                mod.block(null, [
                    set(mod, tmpCap, mod.i32.shl(get(mod, clsCap), c(mod, 1))),
                    set(mod, tmpPtr, mod.call("__alloc", [mod.i32.add(c(mod, 4), mod.i32.shl(get(mod, tmpCap), c(mod, 3)))], binaryen.i32)),
                    mod.mem.copy(get(mod, tmpPtr), get(mod, clsPtr), mod.i32.add(c(mod, 4), mod.i32.shl(get(mod, clsLen), c(mod, 3)))),
                    set(mod, clsPtr, get(mod, tmpPtr)),
                    set(mod, clsCap, get(mod, tmpCap)),
                ], binaryen.none),
            ),
            set(mod, tmpPtr, mod.i32.add(mod.i32.add(get(mod, clsPtr), c(mod, 4)), mod.i32.shl(get(mod, clsLen), c(mod, 3)))),
            mod.i32.store(0, 0, get(mod, tmpPtr), loExpr),
            mod.i32.store(4, 0, get(mod, tmpPtr), hiExpr),
            set(mod, clsLen, mod.i32.add(get(mod, clsLen), c(mod, 1))),
        ], binaryen.none);

    const emitStaticClass = (
        ranges: ReadonlyArray<readonly [number, number]>,
        negated: number,
    ): binaryen.ExpressionRef => {
        const stmts: binaryen.ExpressionRef[] = [
            set(mod, clsPtr, mod.call("__alloc", [c(mod, 4 + ranges.length * 8)], binaryen.i32)),
            mod.i32.store(0, 0, get(mod, clsPtr), c(mod, ranges.length)),
        ];
        for (let idx = 0; idx < ranges.length; idx++) {
            const [lo, hi] = ranges[idx]!;
            stmts.push(mod.i32.store(4 + idx * 8, 0, get(mod, clsPtr), c(mod, lo)));
            stmts.push(mod.i32.store(8 + idx * 8, 0, get(mod, clsPtr), c(mod, hi)));
        }
        stmts.push(
            set(mod, lastAtomStart, get(mod, progLen)),
            emitPushInsn(c(mod, OP_CLASS), get(mod, clsPtr), c(mod, negated), c(mod, 0)),
            set(mod, hasLastAtom, c(mod, 1)),
        );
        return mod.block(null, stmts, binaryen.none);
    };

    const emitParseHexEscape = (digitCount: number, dstLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.if(
                mod.i32.gt_s(mod.i32.add(get(mod, patPos), c(mod, digitCount)), get(mod, patLen)),
                set(mod, valid, c(mod, 0)),
                mod.block(null, [
                    set(mod, dstLocal, c(mod, 0)),
                    ...Array.from({ length: digitCount }, () =>
                        mod.if(
                            get(mod, valid),
                            mod.block(null, [
                                set(mod, tmpA, loadPat(get(mod, patPos))),
                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                emitDecodeHexDigit(mod, tmpA, tmpB),
                                mod.if(
                                    mod.i32.lt_s(get(mod, tmpB), c(mod, 0)),
                                    set(mod, valid, c(mod, 0)),
                                    set(mod, dstLocal, mod.i32.or(mod.i32.shl(get(mod, dstLocal), c(mod, 4)), get(mod, tmpB))),
                                ),
                            ], binaryen.none),
                        ),
                    ),
                ], binaryen.none),
            ),
        ], binaryen.none);

    const emitParseClassAtom = (
        outKindLocal: number,
        outCharLocal: number,
        allowShorthand: boolean,
    ): binaryen.ExpressionRef => {
        const escCh = tmpC;
        const isAsciiAlphaNum = (): binaryen.ExpressionRef =>
            mod.i32.or(
                mod.i32.or(
                    mod.i32.and(mod.i32.ge_s(get(mod, escCh), c(mod, 48)), mod.i32.le_s(get(mod, escCh), c(mod, 57))),
                    mod.i32.and(mod.i32.ge_s(get(mod, escCh), c(mod, 65)), mod.i32.le_s(get(mod, escCh), c(mod, 90))),
                ),
                mod.i32.and(mod.i32.ge_s(get(mod, escCh), c(mod, 97)), mod.i32.le_s(get(mod, escCh), c(mod, 122))),
            );

        const shorthandBranch = (
            code: number,
            ranges: ReadonlyArray<readonly [number, number]>,
            nextElse: binaryen.ExpressionRef,
        ): binaryen.ExpressionRef =>
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, code)),
                allowShorthand
                    ? mod.block(null, [
                        ...ranges.map(([lo, hi]) => emitAppendClassRange(c(mod, lo), c(mod, hi))),
                        set(mod, outKindLocal, c(mod, 2)),
                    ], binaryen.none)
                    : set(mod, valid, c(mod, 0)),
                nextElse,
            );

        const escapeDispatch =
            shorthandBranch(100, [[48, 57]], // \d
            shorthandBranch(68, [[0, 47], [58, 0x10FFFF]], // \D
            shorthandBranch(119, [[48, 57], [65, 90], [95, 95], [97, 122]], // \w
            shorthandBranch(87, [[0, 47], [58, 64], [91, 94], [96, 96], [123, 0x10FFFF]], // \W
            shorthandBranch(115, [[9, 13], [32, 32]], // \s
            shorthandBranch(83, [[0, 8], [14, 31], [33, 0x10FFFF]], // \S
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 110)), // \n
                mod.block(null, [set(mod, outCharLocal, c(mod, 10)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 114)), // \r
                mod.block(null, [set(mod, outCharLocal, c(mod, 13)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 116)), // \t
                mod.block(null, [set(mod, outCharLocal, c(mod, 9)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 102)), // \f
                mod.block(null, [set(mod, outCharLocal, c(mod, 12)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 118)), // \v
                mod.block(null, [set(mod, outCharLocal, c(mod, 11)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 48)), // \0
                mod.block(null, [set(mod, outCharLocal, c(mod, 0)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 120)), // \xHH
                mod.block(null, [emitParseHexEscape(2, outCharLocal), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 117)), // \uHHHH
                mod.block(null, [emitParseHexEscape(4, outCharLocal), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, escCh), c(mod, 98)), // \b inside [...] -> 0x08
                mod.block(null, [set(mod, outCharLocal, c(mod, 8)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            mod.if(
                isAsciiAlphaNum(),
                set(mod, valid, c(mod, 0)),
                mod.block(null, [set(mod, outCharLocal, get(mod, escCh)), set(mod, outKindLocal, c(mod, 1))], binaryen.none),
            ))))))))))))))));

        return mod.block(null, [
            set(mod, outKindLocal, c(mod, 0)),
            mod.if(
                mod.i32.ge_s(get(mod, patPos), get(mod, patLen)),
                set(mod, valid, c(mod, 0)),
                mod.block(null, [
                    set(mod, escCh, loadPat(get(mod, patPos))),
                    set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                    mod.if(
                        mod.i32.eq(get(mod, escCh), c(mod, 92)), // '\\'
                        mod.if(
                            mod.i32.ge_s(get(mod, patPos), get(mod, patLen)),
                            set(mod, valid, c(mod, 0)),
                            mod.block(null, [
                                set(mod, escCh, loadPat(get(mod, patPos))),
                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                escapeDispatch,
                            ], binaryen.none),
                        ),
                        mod.block(null, [
                            set(mod, outCharLocal, get(mod, escCh)),
                            set(mod, outKindLocal, c(mod, 1)),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const emitParseCharClass = (): binaryen.ExpressionRef => {
        const clsDone = lbl.next("cls_done");
        const clsLp = lbl.next("cls_lp");
        return mod.block(null, [
            set(mod, clsCap, c(mod, 16)),
            set(mod, clsLen, c(mod, 0)),
            set(mod, clsPtr, mod.call("__alloc", [c(mod, 4 + 16 * 8)], binaryen.i32)),
            set(mod, clsNeg, c(mod, 0)),
            set(mod, clsFirst, c(mod, 1)),
            set(mod, clsClosed, c(mod, 0)),
            mod.if(
                mod.i32.and(
                    mod.i32.lt_s(get(mod, patPos), get(mod, patLen)),
                    mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 94)), // '^'
                ),
                mod.block(null, [
                    set(mod, clsNeg, c(mod, 1)),
                    set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                ], binaryen.none),
            ),
            mod.block(clsDone, [
                mod.loop(clsLp, mod.block(null, [
                    mod.br(clsDone, mod.i32.eqz(get(mod, valid))),
                    mod.br(clsDone, mod.i32.ge_s(get(mod, patPos), get(mod, patLen))),
                    mod.if(
                        mod.i32.and(
                            mod.i32.eqz(get(mod, clsFirst)),
                            mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 93)), // ']'
                        ),
                        mod.block(null, [
                            set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                            set(mod, clsClosed, c(mod, 1)),
                            mod.br(clsDone),
                        ], binaryen.none),
                    ),
                    set(mod, clsFirst, c(mod, 0)),
                    emitParseClassAtom(clsItemKind, clsChar, true),
                    mod.br(clsDone, mod.i32.eqz(get(mod, valid))),
                    mod.if(
                        mod.i32.eq(get(mod, clsItemKind), c(mod, 1)),
                        mod.if(
                            mod.i32.and(
                                mod.i32.lt_s(mod.i32.add(get(mod, patPos), c(mod, 1)), get(mod, patLen)),
                                mod.i32.and(
                                    mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 45)), // '-'
                                    mod.i32.ne(loadPat(mod.i32.add(get(mod, patPos), c(mod, 1))), c(mod, 93)), // != ']'
                                ),
                            ),
                            mod.block(null, [
                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                emitParseClassAtom(clsEndKind, clsEndChar, false),
                                mod.if(
                                    get(mod, valid),
                                    mod.if(
                                        mod.i32.gt_s(get(mod, clsChar), get(mod, clsEndChar)),
                                        set(mod, valid, c(mod, 0)),
                                        emitAppendClassRange(get(mod, clsChar), get(mod, clsEndChar)),
                                    ),
                                ),
                            ], binaryen.none),
                            emitAppendClassRange(get(mod, clsChar), get(mod, clsChar)),
                        ),
                    ),
                    mod.br(clsLp),
                ], binaryen.none)),
            ], binaryen.none),
            mod.if(
                mod.i32.eqz(get(mod, clsClosed)),
                set(mod, valid, c(mod, 0)),
                mod.if(
                    get(mod, valid),
                    mod.block(null, [
                        mod.i32.store(0, 0, get(mod, clsPtr), get(mod, clsLen)),
                        set(mod, lastAtomStart, get(mod, progLen)),
                        emitPushInsn(
                            c(mod, OP_CLASS),
                            get(mod, clsPtr),
                            get(mod, clsNeg),
                            mod.i32.and(get(mod, flags), c(mod, FLAG_I)),
                        ),
                        set(mod, hasLastAtom, c(mod, 1)),
                    ], binaryen.none),
                ),
            ),
        ], binaryen.none);
    };

    const emitApplyQuantifier = (): binaryen.ExpressionRef => {
        const repDone = lbl.next("qr_done");
        const repLp = lbl.next("qr_lp");
        const optDone = lbl.next("qo_done");
        const optLp = lbl.next("qo_lp");
        const zOptDone = lbl.next("qzo_done");
        const zOptLp = lbl.next("qzo_lp");
        const reqIdx = tmpF;

        const emitStar = (): binaryen.ExpressionRef =>
            mod.block(null, [
                emitShiftRight1(lastAtomStart),
                mod.if(
                    get(mod, valid),
                    mod.block(null, [
                        set(mod, tmpF, mod.i32.add(get(mod, progLen), c(mod, 1))),
                        emitWriteInsn(
                            get(mod, lastAtomStart),
                            c(mod, OP_SPLIT),
                            mod.if(get(mod, qLazy), get(mod, tmpF), mod.i32.add(get(mod, lastAtomStart), c(mod, 1))),
                            mod.if(get(mod, qLazy), mod.i32.add(get(mod, lastAtomStart), c(mod, 1)), get(mod, tmpF)),
                            c(mod, 0),
                        ),
                        emitPushInsn(c(mod, OP_JMP), get(mod, lastAtomStart), c(mod, 0), c(mod, 0)),
                    ], binaryen.none),
                ),
            ], binaryen.none);

        return mod.block(null, [
            set(mod, atomLen, mod.i32.sub(get(mod, progLen), get(mod, lastAtomStart))),
            mod.if(
                mod.i32.gt_s(get(mod, atomLen), c(mod, 0)),
                mod.if(
                    mod.i32.and(mod.i32.eqz(get(mod, qMin)), mod.i32.and(get(mod, qHasMax), mod.i32.eqz(get(mod, qMax)))),
                    set(mod, progLen, get(mod, lastAtomStart)),
                    mod.if(
                        mod.i32.and(mod.i32.eqz(get(mod, qMin)), mod.i32.eqz(get(mod, qHasMax))),
                        emitStar(),
                        mod.if(
                            mod.i32.eqz(get(mod, qMin)),
                            mod.block(null, [
                                set(mod, finalEnd, mod.i32.add(
                                    get(mod, lastAtomStart),
                                    mod.i32.mul(get(mod, qMax), mod.i32.add(get(mod, atomLen), c(mod, 1))),
                                )),
                                mod.if(
                                    mod.i32.gt_s(get(mod, finalEnd), c(mod, MAX_PROG_INSNS)),
                                    set(mod, valid, c(mod, 0)),
                                    mod.block(null, [
                                        emitShiftRight1(lastAtomStart),
                                        mod.if(
                                            get(mod, valid),
                                            mod.block(null, [
                                                emitWriteInsn(
                                                    get(mod, lastAtomStart),
                                                    c(mod, OP_SPLIT),
                                                    mod.if(get(mod, qLazy), get(mod, finalEnd), mod.i32.add(get(mod, lastAtomStart), c(mod, 1))),
                                                    mod.if(get(mod, qLazy), mod.i32.add(get(mod, lastAtomStart), c(mod, 1)), get(mod, finalEnd)),
                                                    c(mod, 0),
                                                ),
                                                set(mod, savedPos, mod.i32.add(get(mod, lastAtomStart), c(mod, 1))),
                                                set(mod, reqIdx, c(mod, 1)),
                                                mod.block(zOptDone, [
                                                    mod.loop(zOptLp, mod.block(null, [
                                                        mod.br(zOptDone, mod.i32.eqz(get(mod, valid))),
                                                        mod.br(zOptDone, mod.i32.ge_s(get(mod, reqIdx), get(mod, qMax))),
                                                        emitPushInsn(
                                                            c(mod, OP_SPLIT),
                                                            mod.if(get(mod, qLazy), get(mod, finalEnd), mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                            mod.if(get(mod, qLazy), mod.i32.add(get(mod, progLen), c(mod, 1)), get(mod, finalEnd)),
                                                            c(mod, 0),
                                                        ),
                                                        emitCloneRange(savedPos, atomLen),
                                                        set(mod, reqIdx, mod.i32.add(get(mod, reqIdx), c(mod, 1))),
                                                        mod.br(zOptLp),
                                                    ], binaryen.none)),
                                                ], binaryen.none),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                            mod.block(null, [
                                set(mod, finalEnd, mod.i32.add(
                                    get(mod, lastAtomStart),
                                    mod.if(
                                        get(mod, qHasMax),
                                        mod.i32.add(
                                            mod.i32.mul(get(mod, qMin), get(mod, atomLen)),
                                            mod.i32.mul(mod.i32.sub(get(mod, qMax), get(mod, qMin)), mod.i32.add(get(mod, atomLen), c(mod, 1))),
                                        ),
                                        mod.i32.add(mod.i32.mul(get(mod, qMin), get(mod, atomLen)), c(mod, 1)),
                                    ),
                                )),
                                mod.if(
                                    mod.i32.gt_s(get(mod, finalEnd), c(mod, MAX_PROG_INSNS)),
                                    set(mod, valid, c(mod, 0)),
                                    mod.block(null, [
                                        set(mod, reqIdx, c(mod, 1)),
                                        mod.block(repDone, [
                                            mod.loop(repLp, mod.block(null, [
                                                mod.br(repDone, mod.i32.eqz(get(mod, valid))),
                                                mod.br(repDone, mod.i32.ge_s(get(mod, reqIdx), get(mod, qMin))),
                                                emitCloneRange(lastAtomStart, atomLen),
                                                set(mod, reqIdx, mod.i32.add(get(mod, reqIdx), c(mod, 1))),
                                                mod.br(repLp),
                                            ], binaryen.none)),
                                        ], binaryen.none),
                                        mod.if(
                                            get(mod, valid),
                                            mod.if(
                                                mod.i32.eqz(get(mod, qHasMax)),
                                                mod.block(null, [
                                                    set(mod, savedPos, mod.i32.sub(get(mod, progLen), get(mod, atomLen))),
                                                    emitPushInsn(
                                                        c(mod, OP_SPLIT),
                                                        mod.if(get(mod, qLazy), mod.i32.add(get(mod, progLen), c(mod, 1)), get(mod, savedPos)),
                                                        mod.if(get(mod, qLazy), get(mod, savedPos), mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                        c(mod, 0),
                                                    ),
                                                ], binaryen.none),
                                                mod.block(null, [
                                                    set(mod, reqIdx, get(mod, qMin)),
                                                    mod.block(optDone, [
                                                        mod.loop(optLp, mod.block(null, [
                                                            mod.br(optDone, mod.i32.eqz(get(mod, valid))),
                                                            mod.br(optDone, mod.i32.ge_s(get(mod, reqIdx), get(mod, qMax))),
                                                            emitPushInsn(
                                                                c(mod, OP_SPLIT),
                                                                mod.if(get(mod, qLazy), get(mod, finalEnd), mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                                mod.if(get(mod, qLazy), mod.i32.add(get(mod, progLen), c(mod, 1)), get(mod, finalEnd)),
                                                                c(mod, 0),
                                                            ),
                                                            emitCloneRange(lastAtomStart, atomLen),
                                                            set(mod, reqIdx, mod.i32.add(get(mod, reqIdx), c(mod, 1))),
                                                            mod.br(optLp),
                                                        ], binaryen.none)),
                                                    ], binaryen.none),
                                                ], binaryen.none),
                                            ),
                                        ),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ),
                ),
            ),
        ], binaryen.none);
    };

    const emitPatchJmpList = (jmpHeadLocal: number, endPcExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => {
        const pDone = lbl.next("pj_done");
        const pLp = lbl.next("pj_lp");
        return mod.block(null, [
            set(mod, tmpA, get(mod, jmpHeadLocal)),
            set(mod, tmpB, endPcExpr),
            mod.block(pDone, [
                mod.loop(pLp, mod.block(null, [
                    mod.br(pDone, mod.i32.lt_s(get(mod, tmpA), c(mod, 0))),
                    set(mod, tmpPtr, insnAddr(get(mod, tmpA))),
                    set(mod, tmpC, mod.i32.load(4, 0, get(mod, tmpPtr))),
                    mod.i32.store(4, 0, get(mod, tmpPtr), get(mod, tmpB)),
                    set(mod, tmpA, get(mod, tmpC)),
                    mod.br(pLp),
                ], binaryen.none)),
            ], binaryen.none),
        ], binaryen.none);
    };

    const emitPushGroupFrame = (
        gStartExpr: binaryen.ExpressionRef,
        bStartExpr: binaryen.ExpressionRef,
        capIdxExpr: binaryen.ExpressionRef,
        savedFlagsExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, framePtr, mod.i32.add(get(mod, grpStack), mod.i32.mul(get(mod, grpDepth), c(mod, 24)))),
            mod.i32.store(0, 0, get(mod, framePtr), gStartExpr),
            mod.i32.store(4, 0, get(mod, framePtr), bStartExpr),
            mod.i32.store(8, 0, get(mod, framePtr), c(mod, -1)),
            mod.i32.store(12, 0, get(mod, framePtr), capIdxExpr),
            mod.i32.store(16, 0, get(mod, framePtr), savedFlagsExpr),
            set(mod, grpDepth, mod.i32.add(get(mod, grpDepth), c(mod, 1))),
        ], binaryen.none);

    const emitHandleOpenParen = (): binaryen.ExpressionRef => {
        const fDone = lbl.next("flg_done");
        const fLp = lbl.next("flg_lp");
        return mod.if(
            mod.i32.ge_s(get(mod, grpDepth), c(mod, MAX_GROUP_DEPTH)),
            set(mod, valid, c(mod, 0)),
            mod.if(
                mod.i32.and(
                    mod.i32.lt_s(get(mod, patPos), get(mod, patLen)),
                    mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 63)), // '?'
                ),
                mod.block(null, [
                    set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                    mod.if(
                        mod.i32.ge_s(get(mod, patPos), get(mod, patLen)),
                        set(mod, valid, c(mod, 0)),
                        mod.if(
                            mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 58)), // '(?:'
                            mod.block(null, [
                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                emitPushGroupFrame(get(mod, progLen), get(mod, progLen), c(mod, -1), get(mod, flags)),
                                set(mod, hasLastAtom, c(mod, 0)),
                            ], binaryen.none),
                            mod.block(null, [
                                set(mod, newFlags, get(mod, flags)),
                                set(mod, negFlag, c(mod, 0)),
                                set(mod, sawFlag, c(mod, 0)),
                                mod.block(fDone, [
                                    mod.loop(fLp, mod.block(null, [
                                        mod.br(fDone, mod.i32.ge_s(get(mod, patPos), get(mod, patLen))),
                                        set(mod, tmpA, loadPat(get(mod, patPos))),
                                        mod.if(
                                            mod.i32.eq(get(mod, tmpA), c(mod, 105)), // 'i'
                                            mod.block(null, [
                                                set(mod, newFlags, mod.if(
                                                    get(mod, negFlag),
                                                    mod.i32.and(get(mod, newFlags), c(mod, ~FLAG_I)),
                                                    mod.i32.or(get(mod, newFlags), c(mod, FLAG_I)),
                                                )),
                                                set(mod, sawFlag, c(mod, 1)),
                                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                mod.br(fLp),
                                            ], binaryen.none),
                                        ),
                                        mod.if(
                                            mod.i32.eq(get(mod, tmpA), c(mod, 109)), // 'm'
                                            mod.block(null, [
                                                set(mod, newFlags, mod.if(
                                                    get(mod, negFlag),
                                                    mod.i32.and(get(mod, newFlags), c(mod, ~FLAG_M)),
                                                    mod.i32.or(get(mod, newFlags), c(mod, FLAG_M)),
                                                )),
                                                set(mod, sawFlag, c(mod, 1)),
                                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                mod.br(fLp),
                                            ], binaryen.none),
                                        ),
                                        mod.if(
                                            mod.i32.eq(get(mod, tmpA), c(mod, 115)), // 's'
                                            mod.block(null, [
                                                set(mod, newFlags, mod.if(
                                                    get(mod, negFlag),
                                                    mod.i32.and(get(mod, newFlags), c(mod, ~FLAG_S)),
                                                    mod.i32.or(get(mod, newFlags), c(mod, FLAG_S)),
                                                )),
                                                set(mod, sawFlag, c(mod, 1)),
                                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                mod.br(fLp),
                                            ], binaryen.none),
                                        ),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.eq(get(mod, tmpA), c(mod, 45)), // '-'
                                                mod.i32.eqz(get(mod, negFlag)),
                                            ),
                                            mod.block(null, [
                                                set(mod, negFlag, c(mod, 1)),
                                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                mod.br(fLp),
                                            ], binaryen.none),
                                        ),
                                        mod.br(fDone),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.or(
                                        mod.i32.ge_s(get(mod, patPos), get(mod, patLen)),
                                        mod.i32.eqz(get(mod, sawFlag)),
                                    ),
                                    set(mod, valid, c(mod, 0)),
                                    mod.block(null, [
                                        set(mod, tmpA, loadPat(get(mod, patPos))),
                                        mod.if(
                                            mod.i32.eq(get(mod, tmpA), c(mod, 41)), // ')'
                                            mod.block(null, [
                                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                set(mod, flags, get(mod, newFlags)),
                                                set(mod, hasLastAtom, c(mod, 0)),
                                            ], binaryen.none),
                                            mod.if(
                                                mod.i32.eq(get(mod, tmpA), c(mod, 58)), // ':'
                                                mod.block(null, [
                                                    set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                    emitPushGroupFrame(get(mod, progLen), get(mod, progLen), c(mod, -1), get(mod, flags)),
                                                    set(mod, flags, get(mod, newFlags)),
                                                    set(mod, hasLastAtom, c(mod, 0)),
                                                ], binaryen.none),
                                                set(mod, valid, c(mod, 0)),
                                            ),
                                        ),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ),
                ], binaryen.none),
                // Capturing group `(`
                mod.block(null, [
                    set(mod, tmpF, get(mod, progLen)),
                    mod.if(
                        mod.i32.lt_s(get(mod, numCaps), c(mod, MAX_CAPS)),
                        mod.block(null, [
                            set(mod, tmpE, get(mod, numCaps)),
                            set(mod, numCaps, mod.i32.add(get(mod, numCaps), c(mod, 1))),
                            emitPushInsn(c(mod, OP_SAVE), mod.i32.shl(get(mod, tmpE), c(mod, 1)), c(mod, 0), c(mod, 0)),
                        ], binaryen.none),
                        set(mod, tmpE, c(mod, -1)),
                    ),
                    emitPushGroupFrame(get(mod, tmpF), get(mod, progLen), get(mod, tmpE), get(mod, flags)),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
            ),
        );
    };

    const emitHandleOpenBrace = (): binaryen.ExpressionRef => {
        const d1Done = lbl.next("qd1_done");
        const d1Lp = lbl.next("qd1_lp");
        const d2Done = lbl.next("qd2_done");
        const d2Lp = lbl.next("qd2_lp");
        const sawDig = tmpD;
        return mod.block(null, [
            set(mod, savedPos, get(mod, patPos)),
            set(mod, isQuant, c(mod, 0)),
            set(mod, qMin, c(mod, 0)),
            set(mod, qMax, c(mod, 0)),
            set(mod, qHasMax, c(mod, 0)),
            set(mod, sawDig, c(mod, 0)),
            mod.block(d1Done, [
                mod.loop(d1Lp, mod.block(null, [
                    mod.br(d1Done, mod.i32.ge_s(get(mod, patPos), get(mod, patLen))),
                    set(mod, tmpA, loadPat(get(mod, patPos))),
                    mod.br(d1Done, mod.i32.or(mod.i32.lt_s(get(mod, tmpA), c(mod, 48)), mod.i32.gt_s(get(mod, tmpA), c(mod, 57)))),
                    set(mod, sawDig, c(mod, 1)),
                    mod.if(
                        mod.i32.le_s(get(mod, qMin), c(mod, MAX_QUANT_REPEAT)),
                        set(mod, qMin, mod.i32.add(mod.i32.mul(get(mod, qMin), c(mod, 10)), mod.i32.sub(get(mod, tmpA), c(mod, 48)))),
                    ),
                    set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                    mod.br(d1Lp),
                ], binaryen.none)),
            ], binaryen.none),
            mod.if(
                mod.i32.and(get(mod, sawDig), mod.i32.lt_s(get(mod, patPos), get(mod, patLen))),
                mod.block(null, [
                    set(mod, tmpA, loadPat(get(mod, patPos))),
                    mod.if(
                        mod.i32.eq(get(mod, tmpA), c(mod, 125)), // '}'
                        mod.block(null, [
                            set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                            set(mod, qHasMax, c(mod, 1)),
                            set(mod, qMax, get(mod, qMin)),
                            set(mod, isQuant, c(mod, 1)),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, tmpA), c(mod, 44)), // ','
                            mod.block(null, [
                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.lt_s(get(mod, patPos), get(mod, patLen)),
                                        mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 125)),
                                    ),
                                    mod.block(null, [
                                        set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                        set(mod, qHasMax, c(mod, 0)),
                                        set(mod, isQuant, c(mod, 1)),
                                    ], binaryen.none),
                                    mod.block(null, [
                                        set(mod, sawDig, c(mod, 0)),
                                        mod.block(d2Done, [
                                            mod.loop(d2Lp, mod.block(null, [
                                                mod.br(d2Done, mod.i32.ge_s(get(mod, patPos), get(mod, patLen))),
                                                set(mod, tmpA, loadPat(get(mod, patPos))),
                                                mod.br(d2Done, mod.i32.or(mod.i32.lt_s(get(mod, tmpA), c(mod, 48)), mod.i32.gt_s(get(mod, tmpA), c(mod, 57)))),
                                                set(mod, sawDig, c(mod, 1)),
                                                mod.if(
                                                    mod.i32.le_s(get(mod, qMax), c(mod, MAX_QUANT_REPEAT)),
                                                    set(mod, qMax, mod.i32.add(mod.i32.mul(get(mod, qMax), c(mod, 10)), mod.i32.sub(get(mod, tmpA), c(mod, 48)))),
                                                ),
                                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                mod.br(d2Lp),
                                            ], binaryen.none)),
                                        ], binaryen.none),
                                        mod.if(
                                            mod.i32.and(
                                                get(mod, sawDig),
                                                mod.i32.and(
                                                    mod.i32.lt_s(get(mod, patPos), get(mod, patLen)),
                                                    mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 125)),
                                                ),
                                            ),
                                            mod.block(null, [
                                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                                                set(mod, qHasMax, c(mod, 1)),
                                                set(mod, isQuant, c(mod, 1)),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ),
                ], binaryen.none),
            ),
            mod.if(
                get(mod, isQuant),
                mod.if(
                    mod.i32.or(
                        mod.i32.eqz(get(mod, hasLastAtom)),
                        mod.i32.or(
                            mod.i32.gt_s(get(mod, qMin), c(mod, MAX_QUANT_REPEAT)),
                            mod.i32.and(
                                get(mod, qHasMax),
                                mod.i32.or(
                                    mod.i32.gt_s(get(mod, qMin), get(mod, qMax)),
                                    mod.i32.gt_s(get(mod, qMax), c(mod, MAX_QUANT_REPEAT)),
                                ),
                            ),
                        ),
                    ),
                    set(mod, valid, c(mod, 0)),
                    mod.block(null, [
                        set(mod, qLazy, c(mod, 0)),
                        mod.if(
                            mod.i32.and(
                                mod.i32.lt_s(get(mod, patPos), get(mod, patLen)),
                                mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 63)),
                            ),
                            mod.block(null, [
                                set(mod, qLazy, c(mod, 1)),
                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                            ], binaryen.none),
                        ),
                        emitApplyQuantifier(),
                        set(mod, hasLastAtom, c(mod, 0)),
                    ], binaryen.none),
                ),
                mod.block(null, [
                    set(mod, patPos, get(mod, savedPos)),
                    set(mod, lastAtomStart, get(mod, progLen)),
                    emitPushInsn(c(mod, OP_CHAR), c(mod, 123), c(mod, 0), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 1)),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const emitHandleBackslash = (): binaryen.ExpressionRef => {
        const esc = tmpC;
        const isAsciiAlphaNum = (): binaryen.ExpressionRef =>
            mod.i32.or(
                mod.i32.or(
                    mod.i32.and(mod.i32.ge_s(get(mod, esc), c(mod, 48)), mod.i32.le_s(get(mod, esc), c(mod, 57))),
                    mod.i32.and(mod.i32.ge_s(get(mod, esc), c(mod, 65)), mod.i32.le_s(get(mod, esc), c(mod, 90))),
                ),
                mod.i32.and(mod.i32.ge_s(get(mod, esc), c(mod, 97)), mod.i32.le_s(get(mod, esc), c(mod, 122))),
            );
        const emitLitEsc = (cpExpr: binaryen.ExpressionRef, respectCi: boolean): binaryen.ExpressionRef =>
            mod.block(null, [
                set(mod, lastAtomStart, get(mod, progLen)),
                emitPushInsn(
                    c(mod, OP_CHAR),
                    cpExpr,
                    respectCi ? mod.i32.and(get(mod, flags), c(mod, FLAG_I)) : c(mod, 0),
                    c(mod, 0),
                ),
                set(mod, hasLastAtom, c(mod, 1)),
            ], binaryen.none);

        return mod.if(
            mod.i32.ge_s(get(mod, patPos), get(mod, patLen)),
            set(mod, valid, c(mod, 0)),
            mod.block(null, [
                set(mod, esc, loadPat(get(mod, patPos))),
                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 100)), emitStaticClass([[48, 57]], 0), // \d
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 68)), emitStaticClass([[48, 57]], 1), // \D
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 119)), emitStaticClass([[48, 57], [65, 90], [95, 95], [97, 122]], 0), // \w
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 87)), emitStaticClass([[48, 57], [65, 90], [95, 95], [97, 122]], 1), // \W
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 115)), emitStaticClass([[9, 13], [32, 32]], 0), // \s
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 83)), emitStaticClass([[9, 13], [32, 32]], 1), // \S
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 98)), mod.block(null, [ // \b
                    emitPushInsn(c(mod, OP_ASSERT), c(mod, ASSERT_WORD_BOUND), c(mod, 0), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 66)), mod.block(null, [ // \B
                    emitPushInsn(c(mod, OP_ASSERT), c(mod, ASSERT_NON_WORD_BOUND), c(mod, 0), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 110)), emitLitEsc(c(mod, 10), false), // \n
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 114)), emitLitEsc(c(mod, 13), false), // \r
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 116)), emitLitEsc(c(mod, 9), false), // \t
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 102)), emitLitEsc(c(mod, 12), false), // \f
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 118)), emitLitEsc(c(mod, 11), false), // \v
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 48)), emitLitEsc(c(mod, 0), false), // \0
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 120)), mod.block(null, [ // \xHH
                    emitParseHexEscape(2, tmpD),
                    mod.if(get(mod, valid), emitLitEsc(get(mod, tmpD), true)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 117)), mod.block(null, [ // \uHHHH
                    emitParseHexEscape(4, tmpD),
                    mod.if(get(mod, valid), emitLitEsc(get(mod, tmpD), true)),
                ], binaryen.none),
                mod.if(
                    isAsciiAlphaNum(),
                    set(mod, valid, c(mod, 0)),
                    emitLitEsc(get(mod, esc), false),
                ))))))))))))))))),
            ], binaryen.none),
        );
    };

    const emitSimpleQuant = (minVal: number, hasMaxVal: number, maxVal: number): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.eqz(get(mod, hasLastAtom)),
            set(mod, valid, c(mod, 0)),
            mod.block(null, [
                set(mod, qMin, c(mod, minVal)),
                set(mod, qHasMax, c(mod, hasMaxVal)),
                set(mod, qMax, c(mod, maxVal)),
                set(mod, qLazy, c(mod, 0)),
                mod.if(
                    mod.i32.and(
                        mod.i32.lt_s(get(mod, patPos), get(mod, patLen)),
                        mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 63)),
                    ),
                    mod.block(null, [
                        set(mod, qLazy, c(mod, 1)),
                        set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                    ], binaryen.none),
                ),
                emitApplyQuantifier(),
                set(mod, hasLastAtom, c(mod, 0)),
            ], binaryen.none),
        );

    // Helper: set (prefixByte, prefixCi) if `pcLocal` points to an ASCII OP_CHAR
    const emitCheckAsciiPrefixChar = (pcLocal: number): binaryen.ExpressionRef => {
        const skipDone = lbl.next("ps_done");
        const skipLp = lbl.next("ps_lp");
        return mod.block(null, [
            mod.block(skipDone, [
                mod.loop(skipLp, mod.block(null, [
                    mod.br(skipDone, mod.i32.ge_s(get(mod, pcLocal), get(mod, progLen))),
                    set(mod, tmpPtr, insnAddr(get(mod, pcLocal))),
                    mod.br(skipDone, mod.i32.ne(mod.i32.load(0, 0, get(mod, tmpPtr)), c(mod, OP_SAVE))),
                    set(mod, pcLocal, mod.i32.add(get(mod, pcLocal), c(mod, 1))),
                    mod.br(skipLp),
                ], binaryen.none)),
            ], binaryen.none),
            mod.if(
                mod.i32.lt_s(get(mod, pcLocal), get(mod, progLen)),
                mod.block(null, [
                    set(mod, tmpPtr, insnAddr(get(mod, pcLocal))),
                    set(mod, opTmp, mod.i32.load(0, 0, get(mod, tmpPtr))),
                    set(mod, tmpA, mod.i32.load(4, 0, get(mod, tmpPtr))),
                    set(mod, tmpB, mod.i32.load(8, 0, get(mod, tmpPtr))),
                    mod.if(
                        mod.i32.and(
                            mod.i32.eq(get(mod, opTmp), c(mod, OP_CHAR)),
                            mod.i32.and(mod.i32.ge_s(get(mod, tmpA), c(mod, 0)), mod.i32.lt_s(get(mod, tmpA), c(mod, 128))),
                        ),
                        mod.if(
                            mod.i32.and(
                                mod.i32.ne(get(mod, tmpB), c(mod, 0)),
                                mod.i32.or(
                                    mod.i32.and(mod.i32.ge_s(get(mod, tmpA), c(mod, 65)), mod.i32.le_s(get(mod, tmpA), c(mod, 90))),
                                    mod.i32.and(mod.i32.ge_s(get(mod, tmpA), c(mod, 97)), mod.i32.le_s(get(mod, tmpA), c(mod, 122))),
                                ),
                            ),
                            mod.block(null, [
                                set(mod, prefixByte, mod.i32.or(get(mod, tmpA), c(mod, 32))),
                                set(mod, prefixCi, c(mod, 1)),
                            ], binaryen.none),
                            mod.block(null, [
                                set(mod, prefixByte, get(mod, tmpA)),
                                set(mod, prefixCi, c(mod, 0)),
                            ], binaryen.none),
                        ),
                    ),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const mainDone = lbl.next("cmp_done");
    const mainLp = lbl.next("cmp_lp");
    const pSkipDone = lbl.next("psk_done");
    const pSkipLp = lbl.next("psk_lp");
    const zDone = lbl.next("vz_done");
    const zLp = lbl.next("vz_lp");

    const body = mod.block(null, [
        set(mod, nfaPtr, c(mod, 0)),
        patDec.expr,
        set(mod, valid, c(mod, 1)),
        set(mod, progCap, c(mod, 64)),
        set(mod, progPtr, mod.call("__alloc", [c(mod, 64 * 16)], binaryen.i32)),
        set(mod, progLen, c(mod, 0)),
        set(mod, numCaps, c(mod, 1)),
        set(mod, flags, c(mod, 0)),
        set(mod, grpStack, mod.call("__alloc", [c(mod, MAX_GROUP_DEPTH * 24)], binaryen.i32)),
        set(mod, grpDepth, c(mod, 0)),
        set(mod, lastAtomStart, c(mod, 0)),
        set(mod, hasLastAtom, c(mod, 0)),
        set(mod, patPos, c(mod, 0)),

        emitPushInsn(c(mod, OP_SAVE), c(mod, 0), c(mod, 0), c(mod, 0)),
        emitPushGroupFrame(c(mod, 0), c(mod, 1), c(mod, 0), c(mod, 0)),

        mod.block(mainDone, [
            mod.loop(mainLp, mod.block(null, [
                mod.br(mainDone, mod.i32.eqz(get(mod, valid))),
                mod.br(mainDone, mod.i32.ge_s(get(mod, patPos), get(mod, patLen))),
                set(mod, ch, loadPat(get(mod, patPos))),
                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),

                mod.if(mod.i32.eq(get(mod, ch), c(mod, 40)), emitHandleOpenParen(), // '('
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 41)), mod.if( // ')'
                    mod.i32.le_s(get(mod, grpDepth), c(mod, 1)),
                    set(mod, valid, c(mod, 0)),
                    mod.block(null, [
                        set(mod, grpDepth, mod.i32.sub(get(mod, grpDepth), c(mod, 1))),
                        set(mod, framePtr, mod.i32.add(get(mod, grpStack), mod.i32.mul(get(mod, grpDepth), c(mod, 24)))),
                        set(mod, tmpF, mod.i32.load(8, 0, get(mod, framePtr))),
                        emitPatchJmpList(tmpF, get(mod, progLen)),
                        set(mod, tmpE, mod.i32.load(12, 0, get(mod, framePtr))),
                        mod.if(
                            mod.i32.ge_s(get(mod, tmpE), c(mod, 0)),
                            emitPushInsn(c(mod, OP_SAVE), mod.i32.add(mod.i32.shl(get(mod, tmpE), c(mod, 1)), c(mod, 1)), c(mod, 0), c(mod, 0)),
                        ),
                        set(mod, flags, mod.i32.load(16, 0, get(mod, framePtr))),
                        set(mod, lastAtomStart, mod.i32.load(0, 0, get(mod, framePtr))),
                        set(mod, hasLastAtom, c(mod, 1)),
                    ], binaryen.none),
                ),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 124)), mod.block(null, [ // '|'
                    set(mod, framePtr, mod.i32.add(get(mod, grpStack), mod.i32.mul(mod.i32.sub(get(mod, grpDepth), c(mod, 1)), c(mod, 24)))),
                    set(mod, tmpF, mod.i32.load(4, 0, get(mod, framePtr))),
                    emitShiftRight1(tmpF),
                    mod.if(
                        get(mod, valid),
                        mod.block(null, [
                            set(mod, tmpE, get(mod, progLen)),
                            emitPushInsn(c(mod, OP_JMP), mod.i32.load(8, 0, get(mod, framePtr)), c(mod, 0), c(mod, 0)),
                            mod.if(
                                get(mod, valid),
                                mod.block(null, [
                                    mod.i32.store(8, 0, get(mod, framePtr), get(mod, tmpE)),
                                    emitWriteInsn(
                                        get(mod, tmpF),
                                        c(mod, OP_SPLIT),
                                        mod.i32.add(get(mod, tmpF), c(mod, 1)),
                                        get(mod, progLen),
                                        c(mod, 0),
                                    ),
                                    mod.i32.store(4, 0, get(mod, framePtr), get(mod, progLen)),
                                    set(mod, hasLastAtom, c(mod, 0)),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                    ),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 42)), emitSimpleQuant(0, 0, 0), // '*'
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 43)), emitSimpleQuant(1, 0, 0), // '+'
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 63)), emitSimpleQuant(0, 1, 1), // '?'
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 123)), emitHandleOpenBrace(), // '{'
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 46)), mod.block(null, [ // '.'
                    set(mod, lastAtomStart, get(mod, progLen)),
                    emitPushInsn(c(mod, OP_ANY), mod.i32.shr_u(mod.i32.and(get(mod, flags), c(mod, FLAG_S)), c(mod, 2)), c(mod, 0), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 1)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 94)), mod.block(null, [ // '^'
                    emitPushInsn(
                        c(mod, OP_ASSERT),
                        mod.if(mod.i32.and(get(mod, flags), c(mod, FLAG_M)), c(mod, ASSERT_BOL), c(mod, ASSERT_BOS)),
                        c(mod, 0),
                        c(mod, 0),
                    ),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 36)), mod.block(null, [ // '$'
                    emitPushInsn(
                        c(mod, OP_ASSERT),
                        mod.if(mod.i32.and(get(mod, flags), c(mod, FLAG_M)), c(mod, ASSERT_EOL), c(mod, ASSERT_EOS)),
                        c(mod, 0),
                        c(mod, 0),
                    ),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 91)), emitParseCharClass(), // '['
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 92)), emitHandleBackslash(), // '\\'
                mod.block(null, [
                    set(mod, lastAtomStart, get(mod, progLen)),
                    emitPushInsn(c(mod, OP_CHAR), get(mod, ch), mod.i32.and(get(mod, flags), c(mod, FLAG_I)), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 1)),
                ], binaryen.none))))))))))))),

                mod.br(mainLp),
            ], binaryen.none)),
        ], binaryen.none),

        mod.if(
            get(mod, valid),
            mod.if(
                mod.i32.ne(get(mod, grpDepth), c(mod, 1)),
                set(mod, valid, c(mod, 0)),
                mod.block(null, [
                    set(mod, tmpF, mod.i32.load(8, 0, get(mod, grpStack))),
                    emitPatchJmpList(tmpF, get(mod, progLen)),
                    emitPushInsn(c(mod, OP_SAVE), c(mod, 1), c(mod, 0), c(mod, 0)),
                    emitPushInsn(c(mod, OP_MATCH), c(mod, 0), c(mod, 0), c(mod, 0)),
                ], binaryen.none),
            ),
        ),

        // On valid compilation, extract prefix metadata and allocate NFA + reusable VM buffers
        mod.if(
            get(mod, valid),
            mod.block(null, [
                // Prefix analysis from pc = 1 (skipping OP_SAVE)
                set(mod, prefixKind, c(mod, PREFIX_NONE)),
                set(mod, prefixByte, c(mod, -1)),
                set(mod, prefixCi, c(mod, 0)),
                set(mod, k, c(mod, 1)),
                mod.block(pSkipDone, [
                    mod.loop(pSkipLp, mod.block(null, [
                        mod.br(pSkipDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                        set(mod, tmpPtr, insnAddr(get(mod, k))),
                        mod.br(pSkipDone, mod.i32.ne(mod.i32.load(0, 0, get(mod, tmpPtr)), c(mod, OP_SAVE))),
                        set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                        mod.br(pSkipLp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.if(
                    mod.i32.lt_s(get(mod, k), get(mod, progLen)),
                    mod.block(null, [
                        set(mod, tmpPtr, insnAddr(get(mod, k))),
                        set(mod, opTmp, mod.i32.load(0, 0, get(mod, tmpPtr))),
                        set(mod, tmpA, mod.i32.load(4, 0, get(mod, tmpPtr))),
                        mod.if(
                            mod.i32.and(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_ASSERT)),
                                mod.i32.eq(get(mod, tmpA), c(mod, ASSERT_BOS)),
                            ),
                            mod.block(null, [
                                set(mod, prefixKind, c(mod, PREFIX_BOS)),
                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                emitCheckAsciiPrefixChar(k),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.and(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_ASSERT)),
                                mod.i32.eq(get(mod, tmpA), c(mod, ASSERT_BOL)),
                            ),
                            mod.block(null, [
                                set(mod, prefixKind, c(mod, PREFIX_BOL)),
                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                emitCheckAsciiPrefixChar(k),
                            ], binaryen.none),
                            mod.block(null, [
                                emitCheckAsciiPrefixChar(k),
                                mod.if(
                                    mod.i32.ge_s(get(mod, prefixByte), c(mod, 0)),
                                    set(mod, prefixKind, c(mod, PREFIX_LIT)),
                                ),
                            ], binaryen.none),
                        )),
                    ], binaryen.none),
                ),

                // Allocate NFA struct + pre-allocated PikeVM scratch + result buffers
                set(mod, numSlots, mod.i32.shl(get(mod, numCaps), c(mod, 1))),
                set(mod, savesBytes, mod.i32.shl(get(mod, numSlots), c(mod, 2))),
                set(mod, nfaPtr, mod.call("__alloc", [c(mod, NFA_STRUCT_BYTES)], binaryen.i32)),
                mod.i32.store(NFA_OFF_PROG_PTR, 0, get(mod, nfaPtr), get(mod, progPtr)),
                mod.i32.store(NFA_OFF_PROG_LEN, 0, get(mod, nfaPtr), get(mod, progLen)),
                mod.i32.store(NFA_OFF_NUM_CAPS, 0, get(mod, nfaPtr), get(mod, numCaps)),
                mod.i32.store(NFA_OFF_NUM_SLOTS, 0, get(mod, nfaPtr), get(mod, numSlots)),
                mod.i32.store(
                    NFA_OFF_CURR_PCS, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [mod.i32.shl(get(mod, progLen), c(mod, 2))], binaryen.i32),
                ),
                mod.i32.store(
                    NFA_OFF_NEXT_PCS, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [mod.i32.shl(get(mod, progLen), c(mod, 2))], binaryen.i32),
                ),
                set(mod, visitedGen, mod.call("__alloc", [mod.i32.shl(get(mod, progLen), c(mod, 2))], binaryen.i32)),
                mod.i32.store(NFA_OFF_VISITED_GEN, 0, get(mod, nfaPtr), get(mod, visitedGen)),
                mod.i32.store(NFA_OFF_CUR_GEN, 0, get(mod, nfaPtr), c(mod, 0)),
                // Zero-initialize visitedGen
                set(mod, k, c(mod, 0)),
                mod.block(zDone, [
                    mod.loop(zLp, mod.block(null, [
                        mod.br(zDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                        mod.i32.store(0, 0, mod.i32.add(get(mod, visitedGen), mod.i32.shl(get(mod, k), c(mod, 2))), c(mod, 0)),
                        set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                        mod.br(zLp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.i32.store(
                    NFA_OFF_DFS_STACK, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [mod.i32.mul(mod.i32.add(mod.i32.shl(get(mod, progLen), c(mod, 1)), c(mod, 8)), c(mod, 12))], binaryen.i32),
                ),
                mod.i32.store(
                    NFA_OFF_CURR_SAVES, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [mod.i32.mul(get(mod, progLen), get(mod, savesBytes))], binaryen.i32),
                ),
                mod.i32.store(
                    NFA_OFF_NEXT_SAVES, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [mod.i32.mul(get(mod, progLen), get(mod, savesBytes))], binaryen.i32),
                ),
                mod.i32.store(
                    NFA_OFF_WORK_SAVES, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [get(mod, savesBytes)], binaryen.i32),
                ),
                mod.i32.store(
                    NFA_OFF_BEST_SAVES, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [get(mod, savesBytes)], binaryen.i32),
                ),
                mod.i32.store(NFA_OFF_PREFIX_KIND, 0, get(mod, nfaPtr), get(mod, prefixKind)),
                mod.i32.store(NFA_OFF_PREFIX_BYTE, 0, get(mod, nfaPtr), get(mod, prefixByte)),
                mod.i32.store(NFA_OFF_PREFIX_CI, 0, get(mod, nfaPtr), get(mod, prefixCi)),
                mod.i32.store(
                    NFA_OFF_RES_BUF, 0, get(mod, nfaPtr),
                    mod.call("__alloc", [mod.i32.add(c(mod, RES_OFF_GROUPS), get(mod, savesBytes))], binaryen.i32),
                ),
            ], binaryen.none),
        ),
        get(mod, nfaPtr),
    ], binaryen.i32);

    mod.addFunction("__regex_compile", binaryen.createType([binaryen.i32]), binaryen.i32, L.vars, body);
}

// =============================================================================
// 3. Shared Internal Helper: `__regex_exec_compiled(nfaPtr, inputPtr, startByte) -> i32`
// =============================================================================

/**
 * Generate the shared internal WASM helper
 * `__regex_exec_compiled(nfaPtr: i32, inputPtr: i32, startByte: i32) -> i32`.
 * Executes a precompiled NFA against `inputPtr` starting at UTF-8 byte offset
 * `startByte` using a 4-byte SWAR ASCII fast-path (zero allocations on ASCII)
 * and anchor / ASCII literal prefix skipping.
 * Returns `resPtr` (`[numCaps, nextSearchByte, s0, e0, s1, e1, ...]`) in UTF-8
 * byte offsets on match, or `0` on no match.
 * Zero host imports; calls only `__alloc` (for non-ASCII UTF-8 decoding).
 */
export function generateRegexExecCompiled(mod: binaryen.Module): void {
    emittedExecMods.add(mod);
    const nfaPtr = 0;
    const inputPtr = 1;
    const startByte = 2;
    const L = new LocalAlloc(3);
    const lbl = new LabelGen("exec");

    // Unpacked NFA fields
    const progPtr = L.i32();
    const progLen = L.i32();
    const numCaps = L.i32();
    const numSlots = L.i32();
    const savesBytes = L.i32();
    const currPcs = L.i32();
    const nextPcs = L.i32();
    const visitedGen = L.i32();
    const curGen = L.i32();
    const dfsStack = L.i32();
    const currSaves = L.i32();
    const nextSaves = L.i32();
    const workSaves = L.i32();
    const bestSaves = L.i32();
    const prefixKind = L.i32();
    const prefixByte = L.i32();
    const prefixCi = L.i32();
    const resBuf = L.i32();

    // Input & ASCII fast-path state
    const byteLen = L.i32();
    const inputBase = L.i32();
    const isAscii = L.i32();
    const cpBuf = L.i32();
    const offBuf = L.i32();
    const nCps = L.i32();
    const startCp = L.i32();
    const retVal = L.i32();

    // PikeVM search locals
    const matched = L.i32();
    const sp = L.i32();
    const currLen = L.i32();
    const nextLen = L.i32();
    const ti = L.i32();
    const pc = L.i32();
    const op = L.i32();
    const insnPtr = L.i32();
    const a1 = L.i32();
    const a2 = L.i32();
    const a3 = L.i32();
    const curCp = L.i32();
    const altCp = L.i32();
    const didMatch = L.i32();
    const dfsTop = L.i32();
    const dfsPtr = L.i32();
    const dfsKind = L.i32();
    const dfsA = L.i32();
    const dfsB = L.i32();
    const tmpI = L.i32();
    const tmpP = L.i32();
    const tmpW1 = L.i32();
    const tmpW2 = L.i32();
    const candP = L.i32();
    const canSpawn = L.i32();

    // Non-ASCII decoder (invoked only when `isAscii == 0`)
    const inDec = emitDecodeUtf8(mod, L, lbl, inputPtr, true);

    const loadCp = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.if(
            get(mod, isAscii),
            mod.i32.load8_u(0, 0, mod.i32.add(get(mod, inputBase), idxExpr)),
            mod.i32.load(0, 0, mod.i32.add(get(mod, cpBuf), mod.i32.shl(idxExpr, c(mod, 2)))),
        );

    const emitMatchesPrefix = (chExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.if(
            get(mod, prefixCi),
            mod.i32.eq(mod.i32.or(chExpr, c(mod, 32)), get(mod, prefixByte)),
            mod.i32.eq(chExpr, get(mod, prefixByte)),
        );

    // Find smallest candidate start position `>= fromExpr` satisfying prefix/anchor constraint,
    // or `nCps + 1` if no candidate remains. Writes result into `outLocal`.
    const emitFindNextCand = (fromExpr: binaryen.ExpressionRef, outLocal: number): binaryen.ExpressionRef => {
        const bolDone = lbl.next("bol_done");
        const bolLp = lbl.next("bol_lp");
        const nlDone = lbl.next("nl_done");
        const nlLp = lbl.next("nl_lp");
        const litDone = lbl.next("lit_done");
        const litLp = lbl.next("lit_lp");

        return mod.block(null, [
            set(mod, candP, fromExpr),
            mod.if(
                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_NONE)),
                set(mod, outLocal, get(mod, candP)),
            mod.if(
                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOS)),
                mod.if(
                    mod.i32.gt_s(get(mod, candP), c(mod, 0)),
                    set(mod, outLocal, mod.i32.add(get(mod, nCps), c(mod, 1))),
                    mod.if(
                        mod.i32.ge_s(get(mod, prefixByte), c(mod, 0)),
                        mod.if(
                            mod.i32.and(
                                mod.i32.gt_s(get(mod, nCps), c(mod, 0)),
                                emitMatchesPrefix(loadCp(c(mod, 0))),
                            ),
                            set(mod, outLocal, c(mod, 0)),
                            set(mod, outLocal, mod.i32.add(get(mod, nCps), c(mod, 1))),
                        ),
                        set(mod, outLocal, c(mod, 0)),
                    ),
                ),
            mod.if(
                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOL)),
                mod.block(null, [
                    mod.block(bolDone, [
                        mod.loop(bolLp, mod.block(null, [
                            mod.if(
                                mod.i32.ge_s(get(mod, prefixByte), c(mod, 0)),
                                mod.if(
                                    mod.i32.ge_s(get(mod, candP), get(mod, nCps)),
                                    mod.block(null, [
                                        set(mod, candP, mod.i32.add(get(mod, nCps), c(mod, 1))),
                                        mod.br(bolDone),
                                    ], binaryen.none),
                                ),
                                mod.if(
                                    mod.i32.gt_s(get(mod, candP), get(mod, nCps)),
                                    mod.block(null, [
                                        set(mod, candP, mod.i32.add(get(mod, nCps), c(mod, 1))),
                                        mod.br(bolDone),
                                    ], binaryen.none),
                                ),
                            ),
                            // Check if candP is at BOL (0 or preceded by '\n')
                            mod.if(
                                mod.if(
                                    mod.i32.eqz(get(mod, candP)),
                                    c(mod, 1),
                                    mod.i32.eq(loadCp(mod.i32.sub(get(mod, candP), c(mod, 1))), c(mod, 10)),
                                ),
                                mod.if(
                                    mod.i32.lt_s(get(mod, prefixByte), c(mod, 0)),
                                    mod.br(bolDone),
                                    mod.if(
                                        emitMatchesPrefix(loadCp(get(mod, candP))),
                                        mod.br(bolDone),
                                    ),
                                ),
                            ),
                            // Scan forward for next '\n'
                            mod.block(nlDone, [
                                mod.loop(nlLp, mod.block(null, [
                                    mod.if(
                                        mod.i32.ge_s(get(mod, candP), get(mod, nCps)),
                                        mod.block(null, [
                                            set(mod, candP, mod.i32.add(get(mod, nCps), c(mod, 1))),
                                            mod.br(bolDone),
                                        ], binaryen.none),
                                    ),
                                    mod.if(
                                        mod.i32.eq(loadCp(get(mod, candP)), c(mod, 10)),
                                        mod.block(null, [
                                            set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                                            mod.br(nlDone),
                                        ], binaryen.none),
                                    ),
                                    set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                                    mod.br(nlLp),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.br(bolLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, outLocal, get(mod, candP)),
                ], binaryen.none),
                // PREFIX_LIT: scan forward for literal ASCII byte
                mod.block(null, [
                    mod.block(litDone, [
                        mod.loop(litLp, mod.block(null, [
                            mod.if(
                                mod.i32.ge_s(get(mod, candP), get(mod, nCps)),
                                mod.block(null, [
                                    set(mod, candP, mod.i32.add(get(mod, nCps), c(mod, 1))),
                                    mod.br(litDone),
                                ], binaryen.none),
                            ),
                            mod.br(litDone, emitMatchesPrefix(loadCp(get(mod, candP)))),
                            set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                            mod.br(litLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, outLocal, get(mod, candP)),
                ], binaryen.none),
            ))),
        ], binaryen.none);
    };

    const emitResetWorkSaves = (): binaryen.ExpressionRef => {
        const rDone = lbl.next("ws_done");
        const rLp = lbl.next("ws_lp");
        return mod.block(null, [
            set(mod, tmpI, c(mod, 0)),
            mod.block(rDone, [
                mod.loop(rLp, mod.block(null, [
                    mod.br(rDone, mod.i32.ge_s(get(mod, tmpI), get(mod, numSlots))),
                    mod.i32.store(0, 0, mod.i32.add(get(mod, workSaves), mod.i32.shl(get(mod, tmpI), c(mod, 2))), c(mod, -1)),
                    set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                    mod.br(rLp),
                ], binaryen.none)),
            ], binaryen.none),
        ], binaryen.none);
    };

    const emitPushDfs = (
        kindVal: number,
        aExpr: binaryen.ExpressionRef,
        bExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, dfsPtr, mod.i32.add(get(mod, dfsStack), mod.i32.mul(get(mod, dfsTop), c(mod, 12)))),
            mod.i32.store(0, 0, get(mod, dfsPtr), c(mod, kindVal)),
            mod.i32.store(4, 0, get(mod, dfsPtr), aExpr),
            mod.i32.store(8, 0, get(mod, dfsPtr), bExpr),
            set(mod, dfsTop, mod.i32.add(get(mod, dfsTop), c(mod, 1))),
        ], binaryen.none);

    const emitAddThread = (
        initPcExpr: binaryen.ExpressionRef,
        atSpExpr: binaryen.ExpressionRef,
        targetPcsLocal: number,
        targetSavesLocal: number,
        targetLenLocal: number,
    ): binaryen.ExpressionRef => {
        const dDone = lbl.next("at_done");
        const dLp = lbl.next("at_lp");
        const atSp = tmpW1;
        const prevC = tmpI;
        const currC = tmpW2;

        const evalAssert = mod.block(null, [
            set(mod, didMatch, c(mod, 0)),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_BOS)),
                set(mod, didMatch, mod.i32.eqz(get(mod, atSp))),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_EOS)),
                set(mod, didMatch, mod.i32.eq(get(mod, atSp), get(mod, nCps))),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_BOL)),
                set(mod, didMatch, mod.if(
                    mod.i32.eqz(get(mod, atSp)),
                    c(mod, 1),
                    mod.i32.eq(loadCp(mod.i32.sub(get(mod, atSp), c(mod, 1))), c(mod, 10)),
                )),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_EOL)),
                set(mod, didMatch, mod.if(
                    mod.i32.eq(get(mod, atSp), get(mod, nCps)),
                    c(mod, 1),
                    mod.i32.eq(loadCp(get(mod, atSp)), c(mod, 10)),
                )),
                mod.block(null, [
                    mod.if(
                        mod.i32.gt_s(get(mod, atSp), c(mod, 0)),
                        mod.block(null, [
                            set(mod, prevC, loadCp(mod.i32.sub(get(mod, atSp), c(mod, 1)))),
                            set(mod, prevC, emitIsWordChar(mod, prevC)),
                        ], binaryen.none),
                        set(mod, prevC, c(mod, 0)),
                    ),
                    mod.if(
                        mod.i32.lt_s(get(mod, atSp), get(mod, nCps)),
                        mod.block(null, [
                            set(mod, currC, loadCp(get(mod, atSp))),
                            set(mod, currC, emitIsWordChar(mod, currC)),
                        ], binaryen.none),
                        set(mod, currC, c(mod, 0)),
                    ),
                    set(mod, didMatch, mod.if(
                        mod.i32.eq(get(mod, a1), c(mod, ASSERT_WORD_BOUND)),
                        mod.i32.ne(get(mod, prevC), get(mod, currC)),
                        mod.i32.eq(get(mod, prevC), get(mod, currC)),
                    )),
                ], binaryen.none),
            )))),
            mod.if(
                get(mod, didMatch),
                emitPushDfs(0, mod.i32.add(get(mod, dfsA), c(mod, 1)), c(mod, 0)),
            ),
        ], binaryen.none);

        return mod.block(null, [
            set(mod, atSp, atSpExpr),
            set(mod, dfsTop, c(mod, 0)),
            emitPushDfs(0, initPcExpr, c(mod, 0)),
            mod.block(dDone, [
                mod.loop(dLp, mod.block(null, [
                    mod.br(dDone, mod.i32.le_s(get(mod, dfsTop), c(mod, 0))),
                    set(mod, dfsTop, mod.i32.sub(get(mod, dfsTop), c(mod, 1))),
                    set(mod, dfsPtr, mod.i32.add(get(mod, dfsStack), mod.i32.mul(get(mod, dfsTop), c(mod, 12)))),
                    set(mod, dfsKind, mod.i32.load(0, 0, get(mod, dfsPtr))),
                    set(mod, dfsA, mod.i32.load(4, 0, get(mod, dfsPtr))),
                    set(mod, dfsB, mod.i32.load(8, 0, get(mod, dfsPtr))),

                    mod.if(
                        mod.i32.eq(get(mod, dfsKind), c(mod, 1)),
                        mod.i32.store(0, 0, mod.i32.add(get(mod, workSaves), mod.i32.shl(get(mod, dfsA), c(mod, 2))), get(mod, dfsB)),
                        mod.block(null, [
                            set(mod, tmpP, mod.i32.add(get(mod, visitedGen), mod.i32.shl(get(mod, dfsA), c(mod, 2)))),
                            mod.if(
                                mod.i32.ne(mod.i32.load(0, 0, get(mod, tmpP)), get(mod, curGen)),
                                mod.block(null, [
                                    mod.i32.store(0, 0, get(mod, tmpP), get(mod, curGen)),
                                    set(mod, insnPtr, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, dfsA), c(mod, 4)))),
                                    set(mod, op, mod.i32.load(0, 0, get(mod, insnPtr))),
                                    set(mod, a1, mod.i32.load(4, 0, get(mod, insnPtr))),
                                    set(mod, a2, mod.i32.load(8, 0, get(mod, insnPtr))),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_JMP)),
                                        emitPushDfs(0, get(mod, a1), c(mod, 0)),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_SPLIT)),
                                        mod.block(null, [
                                            emitPushDfs(0, get(mod, a2), c(mod, 0)),
                                            emitPushDfs(0, get(mod, a1), c(mod, 0)),
                                        ], binaryen.none),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_SAVE)),
                                        mod.block(null, [
                                            mod.if(
                                                mod.i32.lt_s(get(mod, a1), get(mod, numSlots)),
                                                mod.block(null, [
                                                    set(mod, tmpP, mod.i32.add(get(mod, workSaves), mod.i32.shl(get(mod, a1), c(mod, 2)))),
                                                    emitPushDfs(1, get(mod, a1), mod.i32.load(0, 0, get(mod, tmpP))),
                                                    mod.i32.store(0, 0, get(mod, tmpP), get(mod, atSp)),
                                                ], binaryen.none),
                                            ),
                                            emitPushDfs(0, mod.i32.add(get(mod, dfsA), c(mod, 1)), c(mod, 0)),
                                        ], binaryen.none),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_ASSERT)),
                                        evalAssert,
                                        mod.block(null, [
                                            mod.i32.store(
                                                0, 0,
                                                mod.i32.add(get(mod, targetPcsLocal), mod.i32.shl(get(mod, targetLenLocal), c(mod, 2))),
                                                get(mod, dfsA),
                                            ),
                                            mod.mem.copy(
                                                mod.i32.add(get(mod, targetSavesLocal), mod.i32.mul(get(mod, targetLenLocal), get(mod, savesBytes))),
                                                get(mod, workSaves),
                                                get(mod, savesBytes),
                                            ),
                                            set(mod, targetLenLocal, mod.i32.add(get(mod, targetLenLocal), c(mod, 1))),
                                        ], binaryen.none),
                                    )))),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                    ),
                    mod.br(dLp),
                ], binaryen.none)),
            ], binaryen.none),
        ], binaryen.none);
    };

    const clsScanDone = lbl.next("cm_done");
    const clsScanLp = lbl.next("cm_lp");
    const evalConsume = mod.block(null, [
        set(mod, didMatch, c(mod, 0)),
        mod.if(
            mod.i32.eq(get(mod, op), c(mod, OP_CHAR)),
            mod.if(
                mod.i32.eq(get(mod, curCp), get(mod, a1)),
                set(mod, didMatch, c(mod, 1)),
                mod.if(
                    get(mod, a2),
                    mod.block(null, [
                        set(mod, tmpW1, mod.if(
                            mod.i32.and(mod.i32.ge_s(get(mod, curCp), c(mod, 65)), mod.i32.le_s(get(mod, curCp), c(mod, 90))),
                            mod.i32.add(get(mod, curCp), c(mod, 32)),
                            get(mod, curCp),
                        )),
                        set(mod, tmpW2, mod.if(
                            mod.i32.and(mod.i32.ge_s(get(mod, a1), c(mod, 65)), mod.i32.le_s(get(mod, a1), c(mod, 90))),
                            mod.i32.add(get(mod, a1), c(mod, 32)),
                            get(mod, a1),
                        )),
                        set(mod, didMatch, mod.i32.eq(get(mod, tmpW1), get(mod, tmpW2))),
                    ], binaryen.none),
                ),
            ),
        mod.if(
            mod.i32.eq(get(mod, op), c(mod, OP_ANY)),
            set(mod, didMatch, mod.if(
                get(mod, a1),
                c(mod, 1),
                mod.i32.ne(get(mod, curCp), c(mod, 10)),
            )),
            mod.block(null, [
                set(mod, altCp, c(mod, -1)),
                mod.if(
                    get(mod, a3),
                    mod.if(
                        mod.i32.and(mod.i32.ge_s(get(mod, curCp), c(mod, 65)), mod.i32.le_s(get(mod, curCp), c(mod, 90))),
                        set(mod, altCp, mod.i32.add(get(mod, curCp), c(mod, 32))),
                        mod.if(
                            mod.i32.and(mod.i32.ge_s(get(mod, curCp), c(mod, 97)), mod.i32.le_s(get(mod, curCp), c(mod, 122))),
                            set(mod, altCp, mod.i32.sub(get(mod, curCp), c(mod, 32))),
                        ),
                    ),
                ),
                set(mod, tmpW2, mod.i32.load(0, 0, get(mod, a1))),
                set(mod, tmpI, c(mod, 0)),
                mod.block(clsScanDone, [
                    mod.loop(clsScanLp, mod.block(null, [
                        mod.br(clsScanDone, mod.i32.ge_s(get(mod, tmpI), get(mod, tmpW2))),
                        set(mod, tmpP, mod.i32.add(mod.i32.add(get(mod, a1), c(mod, 4)), mod.i32.shl(get(mod, tmpI), c(mod, 3)))),
                        set(mod, tmpW1, mod.i32.load(0, 0, get(mod, tmpP))),
                        set(mod, dfsB, mod.i32.load(4, 0, get(mod, tmpP))),
                        mod.if(
                            mod.i32.or(
                                mod.i32.and(mod.i32.ge_s(get(mod, curCp), get(mod, tmpW1)), mod.i32.le_s(get(mod, curCp), get(mod, dfsB))),
                                mod.i32.and(
                                    mod.i32.ge_s(get(mod, altCp), c(mod, 0)),
                                    mod.i32.and(mod.i32.ge_s(get(mod, altCp), get(mod, tmpW1)), mod.i32.le_s(get(mod, altCp), get(mod, dfsB))),
                                ),
                            ),
                            mod.block(null, [
                                set(mod, didMatch, c(mod, 1)),
                                mod.br(clsScanDone),
                            ], binaryen.none),
                        ),
                        set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                        mod.br(clsScanLp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.if(
                    get(mod, a2),
                    set(mod, didMatch, mod.i32.xor(get(mod, didMatch), c(mod, 1))),
                ),
            ], binaryen.none),
        )),
    ], binaryen.none);

    const ascW4Done = lbl.next("aw4_done");
    const ascW4Lp = lbl.next("aw4_lp");
    const ascB1Done = lbl.next("ab1_done");
    const ascB1Lp = lbl.next("ab1_lp");
    const scDone = lbl.next("sc_done");
    const scLp = lbl.next("sc_lp");
    const genZDone = lbl.next("gz_done");
    const genZLp = lbl.next("gz_lp");
    const spDone = lbl.next("sp_done");
    const spLp = lbl.next("sp_lp");
    const tiDone = lbl.next("ti_done");
    const tiLp = lbl.next("ti_lp");
    const outDone = lbl.next("out_done");
    const outLp = lbl.next("out_lp");

    const body = mod.block(null, [
        set(mod, retVal, c(mod, 0)),
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
                set(mod, byteLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                mod.if(mod.i32.lt_s(get(mod, byteLen), c(mod, 0)), set(mod, byteLen, c(mod, 0))),
                mod.if(mod.i32.lt_s(get(mod, startByte), c(mod, 0)), set(mod, startByte, c(mod, 0))),
                mod.if(
                    mod.i32.le_s(get(mod, startByte), get(mod, byteLen)),
                    mod.block(null, [
                        // Unpack NFA struct fields
                        set(mod, progPtr, mod.i32.load(NFA_OFF_PROG_PTR, 0, get(mod, nfaPtr))),
                        set(mod, progLen, mod.i32.load(NFA_OFF_PROG_LEN, 0, get(mod, nfaPtr))),
                        set(mod, numCaps, mod.i32.load(NFA_OFF_NUM_CAPS, 0, get(mod, nfaPtr))),
                        set(mod, numSlots, mod.i32.load(NFA_OFF_NUM_SLOTS, 0, get(mod, nfaPtr))),
                        set(mod, savesBytes, mod.i32.shl(get(mod, numSlots), c(mod, 2))),
                        set(mod, currPcs, mod.i32.load(NFA_OFF_CURR_PCS, 0, get(mod, nfaPtr))),
                        set(mod, nextPcs, mod.i32.load(NFA_OFF_NEXT_PCS, 0, get(mod, nfaPtr))),
                        set(mod, visitedGen, mod.i32.load(NFA_OFF_VISITED_GEN, 0, get(mod, nfaPtr))),
                        set(mod, curGen, mod.i32.load(NFA_OFF_CUR_GEN, 0, get(mod, nfaPtr))),
                        set(mod, dfsStack, mod.i32.load(NFA_OFF_DFS_STACK, 0, get(mod, nfaPtr))),
                        set(mod, currSaves, mod.i32.load(NFA_OFF_CURR_SAVES, 0, get(mod, nfaPtr))),
                        set(mod, nextSaves, mod.i32.load(NFA_OFF_NEXT_SAVES, 0, get(mod, nfaPtr))),
                        set(mod, workSaves, mod.i32.load(NFA_OFF_WORK_SAVES, 0, get(mod, nfaPtr))),
                        set(mod, bestSaves, mod.i32.load(NFA_OFF_BEST_SAVES, 0, get(mod, nfaPtr))),
                        set(mod, prefixKind, mod.i32.load(NFA_OFF_PREFIX_KIND, 0, get(mod, nfaPtr))),
                        set(mod, prefixByte, mod.i32.load(NFA_OFF_PREFIX_BYTE, 0, get(mod, nfaPtr))),
                        set(mod, prefixCi, mod.i32.load(NFA_OFF_PREFIX_CI, 0, get(mod, nfaPtr))),
                        set(mod, resBuf, mod.i32.load(NFA_OFF_RES_BUF, 0, get(mod, nfaPtr))),

                        // Guard curGen overflow on long-lived NFA reuse
                        mod.if(
                            mod.i32.gt_s(get(mod, curGen), c(mod, 0x70000000)),
                            mod.block(null, [
                                set(mod, tmpI, c(mod, 0)),
                                mod.block(genZDone, [
                                    mod.loop(genZLp, mod.block(null, [
                                        mod.br(genZDone, mod.i32.ge_s(get(mod, tmpI), get(mod, progLen))),
                                        mod.i32.store(0, 0, mod.i32.add(get(mod, visitedGen), mod.i32.shl(get(mod, tmpI), c(mod, 2))), c(mod, 0)),
                                        set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                        mod.br(genZLp),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                set(mod, curGen, c(mod, 0)),
                            ], binaryen.none),
                        ),

                        // 4-byte SWAR ASCII check on inputPtr
                        set(mod, inputBase, mod.i32.add(get(mod, inputPtr), c(mod, 4))),
                        set(mod, isAscii, c(mod, 1)),
                        set(mod, tmpI, c(mod, 0)),
                        mod.block(ascW4Done, [
                            mod.loop(ascW4Lp, mod.block(null, [
                                mod.br(ascW4Done, mod.i32.gt_s(mod.i32.add(get(mod, tmpI), c(mod, 4)), get(mod, byteLen))),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.load(0, 0, mod.i32.add(get(mod, inputBase), get(mod, tmpI))),
                                        c(mod, ASCII_MASK),
                                    ),
                                    mod.block(null, [
                                        set(mod, isAscii, c(mod, 0)),
                                        mod.br(ascW4Done),
                                    ], binaryen.none),
                                ),
                                set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 4))),
                                mod.br(ascW4Lp),
                            ], binaryen.none)),
                        ], binaryen.none),
                        mod.if(
                            get(mod, isAscii),
                            mod.block(ascB1Done, [
                                mod.loop(ascB1Lp, mod.block(null, [
                                    mod.br(ascB1Done, mod.i32.ge_s(get(mod, tmpI), get(mod, byteLen))),
                                    mod.if(
                                        mod.i32.ge_u(mod.i32.load8_u(0, 0, mod.i32.add(get(mod, inputBase), get(mod, tmpI))), c(mod, 0x80)),
                                        mod.block(null, [
                                            set(mod, isAscii, c(mod, 0)),
                                            mod.br(ascB1Done),
                                        ], binaryen.none),
                                    ),
                                    set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                    mod.br(ascB1Lp),
                                ], binaryen.none)),
                            ], binaryen.none),
                        ),

                        // Setup nCps & startCp (zero allocations in ASCII fast-path!)
                        mod.if(
                            get(mod, isAscii),
                            mod.block(null, [
                                set(mod, nCps, get(mod, byteLen)),
                                set(mod, startCp, get(mod, startByte)),
                            ], binaryen.none),
                            mod.block(null, [
                                inDec.expr,
                                set(mod, cpBuf, get(mod, inDec.cpBuf)),
                                set(mod, offBuf, get(mod, inDec.offBuf)),
                                set(mod, nCps, get(mod, inDec.cpLen)),
                                // Map startByte -> smallest startCp with offBuf[startCp] >= startByte
                                set(mod, startCp, c(mod, 0)),
                                mod.block(scDone, [
                                    mod.loop(scLp, mod.block(null, [
                                        mod.br(scDone, mod.i32.ge_s(get(mod, startCp), get(mod, nCps))),
                                        mod.br(
                                            scDone,
                                            mod.i32.ge_s(
                                                mod.i32.load(0, 0, mod.i32.add(get(mod, offBuf), mod.i32.shl(get(mod, startCp), c(mod, 2)))),
                                                get(mod, startByte),
                                            ),
                                        ),
                                        set(mod, startCp, mod.i32.add(get(mod, startCp), c(mod, 1))),
                                        mod.br(scLp),
                                    ], binaryen.none)),
                                ], binaryen.none),
                            ], binaryen.none),
                        ),

                        // Jump straight to first candidate start position
                        set(mod, matched, c(mod, 0)),
                        set(mod, currLen, c(mod, 0)),
                        emitFindNextCand(get(mod, startCp), sp),
                        mod.if(
                            mod.i32.le_s(get(mod, sp), get(mod, nCps)),
                            mod.block(null, [
                                set(mod, curGen, mod.i32.add(get(mod, curGen), c(mod, 1))),
                                emitResetWorkSaves(),
                                emitAddThread(c(mod, 0), get(mod, sp), currPcs, currSaves, currLen),

                                mod.block(spDone, [
                                    mod.loop(spLp, mod.block(null, [
                                        mod.br(spDone, mod.i32.gt_s(get(mod, sp), get(mod, nCps))),
                                        mod.br(spDone, mod.i32.and(mod.i32.eqz(get(mod, currLen)), get(mod, matched))),
                                        set(mod, nextLen, c(mod, 0)),
                                        set(mod, curGen, mod.i32.add(get(mod, curGen), c(mod, 1))),
                                        mod.if(
                                            mod.i32.lt_s(get(mod, sp), get(mod, nCps)),
                                            set(mod, curCp, loadCp(get(mod, sp))),
                                            set(mod, curCp, c(mod, -1)),
                                        ),

                                        set(mod, ti, c(mod, 0)),
                                        mod.block(tiDone, [
                                            mod.loop(tiLp, mod.block(null, [
                                                mod.br(tiDone, mod.i32.ge_s(get(mod, ti), get(mod, currLen))),
                                                set(mod, pc, mod.i32.load(0, 0, mod.i32.add(get(mod, currPcs), mod.i32.shl(get(mod, ti), c(mod, 2))))),
                                                set(mod, insnPtr, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, pc), c(mod, 4)))),
                                                set(mod, op, mod.i32.load(0, 0, get(mod, insnPtr))),
                                                mod.if(
                                                    mod.i32.eq(get(mod, op), c(mod, OP_MATCH)),
                                                    mod.block(null, [
                                                        set(mod, matched, c(mod, 1)),
                                                        mod.mem.copy(
                                                            get(mod, bestSaves),
                                                            mod.i32.add(get(mod, currSaves), mod.i32.mul(get(mod, ti), get(mod, savesBytes))),
                                                            get(mod, savesBytes),
                                                        ),
                                                        mod.br(tiDone),
                                                    ], binaryen.none),
                                                    mod.if(
                                                        mod.i32.lt_s(get(mod, sp), get(mod, nCps)),
                                                        mod.block(null, [
                                                            set(mod, a1, mod.i32.load(4, 0, get(mod, insnPtr))),
                                                            set(mod, a2, mod.i32.load(8, 0, get(mod, insnPtr))),
                                                            set(mod, a3, mod.i32.load(12, 0, get(mod, insnPtr))),
                                                            evalConsume,
                                                            mod.if(
                                                                get(mod, didMatch),
                                                                mod.block(null, [
                                                                    mod.mem.copy(
                                                                        get(mod, workSaves),
                                                                        mod.i32.add(get(mod, currSaves), mod.i32.mul(get(mod, ti), get(mod, savesBytes))),
                                                                        get(mod, savesBytes),
                                                                    ),
                                                                    emitAddThread(
                                                                        mod.i32.add(get(mod, pc), c(mod, 1)),
                                                                        mod.i32.add(get(mod, sp), c(mod, 1)),
                                                                        nextPcs,
                                                                        nextSaves,
                                                                        nextLen,
                                                                    ),
                                                                ], binaryen.none),
                                                            ),
                                                        ], binaryen.none),
                                                    ),
                                                ),
                                                set(mod, ti, mod.i32.add(get(mod, ti), c(mod, 1))),
                                                mod.br(tiLp),
                                            ], binaryen.none)),
                                        ], binaryen.none),

                                        // Fast skip when no threads survived and no match found yet
                                        mod.if(
                                            mod.i32.eqz(get(mod, nextLen)),
                                            mod.block(null, [
                                                mod.br(spDone, get(mod, matched)),
                                                emitFindNextCand(mod.i32.add(get(mod, sp), c(mod, 1)), sp),
                                                mod.br(spDone, mod.i32.gt_s(get(mod, sp), get(mod, nCps))),
                                                set(mod, currLen, c(mod, 0)),
                                                set(mod, curGen, mod.i32.add(get(mod, curGen), c(mod, 1))),
                                                emitResetWorkSaves(),
                                                emitAddThread(c(mod, 0), get(mod, sp), currPcs, currSaves, currLen),
                                                mod.br(spLp),
                                            ], binaryen.none),
                                            // Active threads carried over into next: optionally spawn new start thread at sp + 1
                                            mod.block(null, [
                                                mod.if(
                                                    mod.i32.and(mod.i32.eqz(get(mod, matched)), mod.i32.lt_s(get(mod, sp), get(mod, nCps))),
                                                    mod.block(null, [
                                                        set(mod, candP, mod.i32.add(get(mod, sp), c(mod, 1))),
                                                        set(mod, canSpawn, c(mod, 0)),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_NONE)),
                                                            set(mod, canSpawn, c(mod, 1)),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOL)),
                                                            mod.if(
                                                                mod.i32.eq(get(mod, curCp), c(mod, 10)),
                                                                mod.if(
                                                                    mod.i32.lt_s(get(mod, prefixByte), c(mod, 0)),
                                                                    set(mod, canSpawn, c(mod, 1)),
                                                                    mod.if(
                                                                        mod.i32.and(
                                                                            mod.i32.lt_s(get(mod, candP), get(mod, nCps)),
                                                                            emitMatchesPrefix(loadCp(get(mod, candP))),
                                                                        ),
                                                                        set(mod, canSpawn, c(mod, 1)),
                                                                    ),
                                                                ),
                                                            ),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_LIT)),
                                                            mod.if(
                                                                mod.i32.and(
                                                                    mod.i32.lt_s(get(mod, candP), get(mod, nCps)),
                                                                    emitMatchesPrefix(loadCp(get(mod, candP))),
                                                                ),
                                                                set(mod, canSpawn, c(mod, 1)),
                                                            ),
                                                        ))),
                                                        mod.if(
                                                            get(mod, canSpawn),
                                                            mod.block(null, [
                                                                emitResetWorkSaves(),
                                                                emitAddThread(c(mod, 0), get(mod, candP), nextPcs, nextSaves, nextLen),
                                                            ], binaryen.none),
                                                        ),
                                                    ], binaryen.none),
                                                ),
                                                // Swap curr <-> next buffers
                                                set(mod, tmpP, get(mod, currPcs)),
                                                set(mod, currPcs, get(mod, nextPcs)),
                                                set(mod, nextPcs, get(mod, tmpP)),
                                                set(mod, tmpP, get(mod, currSaves)),
                                                set(mod, currSaves, get(mod, nextSaves)),
                                                set(mod, nextSaves, get(mod, tmpP)),
                                                set(mod, currLen, get(mod, nextLen)),
                                                set(mod, sp, mod.i32.add(get(mod, sp), c(mod, 1))),
                                                mod.br(spLp),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none)),
                                ], binaryen.none),
                            ], binaryen.none),
                        ),

                        // Persist updated curGen + buffer pointers back into nfaPtr
                        mod.i32.store(NFA_OFF_CUR_GEN, 0, get(mod, nfaPtr), get(mod, curGen)),
                        mod.i32.store(NFA_OFF_CURR_PCS, 0, get(mod, nfaPtr), get(mod, currPcs)),
                        mod.i32.store(NFA_OFF_NEXT_PCS, 0, get(mod, nfaPtr), get(mod, nextPcs)),
                        mod.i32.store(NFA_OFF_CURR_SAVES, 0, get(mod, nfaPtr), get(mod, currSaves)),
                        mod.i32.store(NFA_OFF_NEXT_SAVES, 0, get(mod, nfaPtr), get(mod, nextSaves)),

                        // Populate match result struct in UTF-8 byte offsets
                        mod.if(
                            get(mod, matched),
                            mod.block(null, [
                                mod.i32.store(RES_OFF_NUM_CAPS, 0, get(mod, resBuf), get(mod, numCaps)),
                                set(mod, tmpI, c(mod, 0)),
                                mod.block(outDone, [
                                    mod.loop(outLp, mod.block(null, [
                                        mod.br(outDone, mod.i32.ge_s(get(mod, tmpI), get(mod, numSlots))),
                                        set(mod, tmpW1, mod.i32.load(0, 0, mod.i32.add(get(mod, bestSaves), mod.i32.shl(get(mod, tmpI), c(mod, 2))))),
                                        mod.if(
                                            mod.i32.ge_s(get(mod, tmpW1), c(mod, 0)),
                                            mod.if(
                                                mod.i32.eqz(get(mod, isAscii)),
                                                set(mod, tmpW1, mod.i32.load(0, 0, mod.i32.add(get(mod, offBuf), mod.i32.shl(get(mod, tmpW1), c(mod, 2))))),
                                            ),
                                        ),
                                        mod.i32.store(
                                            RES_OFF_GROUPS, 0,
                                            mod.i32.add(get(mod, resBuf), mod.i32.shl(get(mod, tmpI), c(mod, 2))),
                                            get(mod, tmpW1),
                                        ),
                                        set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                        mod.br(outLp),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                // Compute nextSearchByte for global search loops:
                                //   non-empty match -> endByte0
                                //   empty match at end -> byteLen + 1
                                //   empty match before end -> next UTF-8 codepoint byte offset
                                set(mod, tmpW1, mod.i32.load(RES_OFF_GROUPS, 0, get(mod, resBuf))),
                                set(mod, tmpW2, mod.i32.load(RES_OFF_GROUPS + 4, 0, get(mod, resBuf))),
                                mod.if(
                                    mod.i32.gt_s(get(mod, tmpW2), get(mod, tmpW1)),
                                    mod.i32.store(RES_OFF_NEXT_BYTE, 0, get(mod, resBuf), get(mod, tmpW2)),
                                    mod.if(
                                        mod.i32.ge_s(get(mod, tmpW2), get(mod, byteLen)),
                                        mod.i32.store(RES_OFF_NEXT_BYTE, 0, get(mod, resBuf), mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                        mod.if(
                                            get(mod, isAscii),
                                            mod.i32.store(RES_OFF_NEXT_BYTE, 0, get(mod, resBuf), mod.i32.add(get(mod, tmpW2), c(mod, 1))),
                                            mod.block(null, [
                                                set(mod, tmpP, mod.i32.load(4, 0, get(mod, bestSaves))), // endCp
                                                mod.i32.store(
                                                    RES_OFF_NEXT_BYTE, 0, get(mod, resBuf),
                                                    mod.i32.load(0, 0, mod.i32.add(get(mod, offBuf), mod.i32.shl(mod.i32.add(get(mod, tmpP), c(mod, 1)), c(mod, 2)))),
                                                ),
                                            ], binaryen.none),
                                        ),
                                    ),
                                ),
                                set(mod, retVal, get(mod, resBuf)),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        get(mod, retVal),
    ], binaryen.i32);

    mod.addFunction(
        "__regex_exec_compiled",
        binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
        binaryen.i32,
        L.vars,
        body,
    );
}

// =============================================================================
// 4. Thin Pure-WASM Public Builtin Generators (All 7 Builtins)
// =============================================================================

/**
 * Generate the pure-WASM `regexTest(pattern: i32, input: i32) -> i32` builtin.
 * Returns `1` if `pattern` matches anywhere in `input`, or `0` on no match or
 * invalid pattern. Delegates to `__regex_compile` and `__regex_exec_compiled`.
 */
export function generateRegexTest(mod: binaryen.Module): void {
    ensureRegexHelpers(mod);
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const nfa = L.i32();

    const body = mod.block(null, [
        set(mod, nfa, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
        mod.if(
            mod.i32.eqz(get(mod, nfa)),
            c(mod, 0),
            mod.i32.ne(
                mod.call("__regex_exec_compiled", [get(mod, nfa), get(mod, inputPtr), c(mod, 0)], binaryen.i32),
                c(mod, 0),
            ),
        ),
    ], binaryen.i32);

    mod.addFunction("regexTest", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexMatch(pattern: i32, input: i32) -> i32` builtin.
 * Returns the first matched substring as a fresh Edict string, or `""` on no
 * match or invalid pattern. Delegates to `__regex_compile` and `__regex_exec_compiled`.
 */
export function generateRegexMatch(mod: binaryen.Module): void {
    ensureRegexHelpers(mod);
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const nfa = L.i32();
    const res = L.i32();
    const outPtr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();

    const body = mod.block(null, [
        set(mod, outPtr, c(mod, 0)),
        set(mod, nfa, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
        mod.if(
            mod.i32.ne(get(mod, nfa), c(mod, 0)),
            mod.block(null, [
                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfa), get(mod, inputPtr), c(mod, 0)], binaryen.i32)),
                mod.if(
                    mod.i32.ne(get(mod, res), c(mod, 0)),
                    emitSliceBytes(
                        mod,
                        inputPtr,
                        mod.i32.load(RES_OFF_GROUPS, 0, get(mod, res)),
                        mod.i32.load(RES_OFF_GROUPS + 4, 0, get(mod, res)),
                        outPtr,
                        tmpStart,
                        tmpLen,
                    ),
                ),
            ], binaryen.none),
        ),
        mod.if(mod.i32.eqz(get(mod, outPtr)), emitAllocEmptyString(mod, outPtr)),
        get(mod, outPtr),
    ], binaryen.i32);

    mod.addFunction("regexMatch", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexCaptures(pattern: i32, input: i32) -> i32` builtin.
 * Returns a growable Edict `Array<String>` containing `[fullMatch, g1, g2, ...]`
 * for the first match (unmatched optional groups as `""`), or `[]` on no match
 * or invalid pattern. Delegates to `__regex_compile` and `__regex_exec_compiled`.
 */
export function generateRegexCaptures(mod: binaryen.Module): void {
    ensureRegexHelpers(mod);
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("caps");

    const nfa = L.i32();
    const res = L.i32();
    const arrBase = L.i32();
    const arrPtr = L.i32();
    const numCaps = L.i32();
    const gi = L.i32();
    const capS = L.i32();
    const capE = L.i32();
    const elemPtr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();

    const body = mod.block(null, [
        set(mod, arrPtr, c(mod, 0)),
        set(mod, nfa, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
        mod.if(
            mod.i32.ne(get(mod, nfa), c(mod, 0)),
            mod.block(null, [
                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfa), get(mod, inputPtr), c(mod, 0)], binaryen.i32)),
                mod.if(
                    mod.i32.ne(get(mod, res), c(mod, 0)),
                    emitBuildCapturesArray(
                        mod, lbl, inputPtr, res, arrBase, arrPtr, numCaps,
                        gi, capS, capE, elemPtr, tmpStart, tmpLen,
                    ),
                ),
            ], binaryen.none),
        ),
        mod.if(mod.i32.eqz(get(mod, arrPtr)), emitAllocEmptyArray(mod, arrBase, arrPtr)),
        get(mod, arrPtr),
    ], binaryen.i32);

    mod.addFunction("regexCaptures", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexCapturesAt(pattern: i32, input: i32, startIndex: i32) -> i32` builtin.
 * Finds the first match at or after `startIndex` (in UTF-16 code units matching
 * `string_length`/`substring`/`string_indexOf`, clamped to `>= 0`; returns `[]`
 * if `startIndex > strLen`, no match, or invalid pattern). Anchors `^` match
 * only at byte 0 (or after `\n` in `(?m)` mode), not at arbitrary offsets.
 */
export function generateRegexCapturesAt(mod: binaryen.Module): void {
    ensureRegexHelpers(mod);
    const patPtr = 0;
    const inputPtr = 1;
    const startIndex = 2;
    const L = new LocalAlloc(3);
    const lbl = new LabelGen("capsat");

    const byteLen = L.i32();
    const bi = L.i32();
    const chars = L.i32();
    const b = L.i32();
    const stepBytes = L.i32();
    const stepChars = L.i32();
    const validStart = L.i32();
    const nfa = L.i32();
    const res = L.i32();
    const arrBase = L.i32();
    const arrPtr = L.i32();
    const numCaps = L.i32();
    const gi = L.i32();
    const capS = L.i32();
    const capE = L.i32();
    const elemPtr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();

    const ascDone = lbl.next("ca_done");
    const ascLp = lbl.next("ca_lp");
    const u8Done = lbl.next("cu_done");
    const u8Lp = lbl.next("cu_lp");

    const body = mod.block(null, [
        set(mod, arrPtr, c(mod, 0)),
        mod.if(mod.i32.lt_s(get(mod, startIndex), c(mod, 0)), set(mod, startIndex, c(mod, 0))),
        set(mod, byteLen, mod.i32.load(0, 0, get(mod, inputPtr))),
        mod.if(mod.i32.lt_s(get(mod, byteLen), c(mod, 0)), set(mod, byteLen, c(mod, 0))),
        set(mod, bi, c(mod, 0)),
        set(mod, chars, c(mod, 0)),
        set(mod, validStart, c(mod, 1)),

        // Convert UTF-16 startIndex -> UTF-8 byte offset `bi` (SWAR ASCII fast-path + UTF-8 loop)
        mod.if(
            mod.i32.gt_s(get(mod, startIndex), c(mod, 0)),
            mod.block(null, [
                mod.block(ascDone, [
                    mod.loop(ascLp, mod.block(null, [
                        mod.br(ascDone, mod.i32.gt_s(mod.i32.add(get(mod, bi), c(mod, 4)), get(mod, byteLen))),
                        mod.br(ascDone, mod.i32.gt_s(mod.i32.add(get(mod, chars), c(mod, 4)), get(mod, startIndex))),
                        mod.br(
                            ascDone,
                            mod.i32.and(
                                mod.i32.load(4, 0, mod.i32.add(get(mod, inputPtr), get(mod, bi))),
                                c(mod, ASCII_MASK),
                            ),
                        ),
                        set(mod, bi, mod.i32.add(get(mod, bi), c(mod, 4))),
                        set(mod, chars, mod.i32.add(get(mod, chars), c(mod, 4))),
                        mod.br(ascLp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.block(u8Done, [
                    mod.loop(u8Lp, mod.block(null, [
                        mod.br(u8Done, mod.i32.ge_s(get(mod, chars), get(mod, startIndex))),
                        mod.br(u8Done, mod.i32.ge_s(get(mod, bi), get(mod, byteLen))),
                        set(mod, b, mod.i32.load8_u(4, 0, mod.i32.add(get(mod, inputPtr), get(mod, bi)))),
                        mod.if(
                            mod.i32.lt_s(get(mod, b), c(mod, 0x80)),
                            mod.block(null, [
                                set(mod, stepBytes, c(mod, 1)),
                                set(mod, stepChars, c(mod, 1)),
                            ], binaryen.none),
                            mod.if(
                                mod.i32.ge_s(get(mod, b), c(mod, 0xF0)),
                                mod.block(null, [
                                    set(mod, stepBytes, c(mod, 4)),
                                    set(mod, stepChars, c(mod, 2)),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.ge_s(get(mod, b), c(mod, 0xE0)),
                                    mod.block(null, [
                                        set(mod, stepBytes, c(mod, 3)),
                                        set(mod, stepChars, c(mod, 1)),
                                    ], binaryen.none),
                                    mod.if(
                                        mod.i32.ge_s(get(mod, b), c(mod, 0xC0)),
                                        mod.block(null, [
                                            set(mod, stepBytes, c(mod, 2)),
                                            set(mod, stepChars, c(mod, 1)),
                                        ], binaryen.none),
                                        mod.block(null, [
                                            set(mod, stepBytes, c(mod, 1)),
                                            set(mod, stepChars, c(mod, 0)),
                                        ], binaryen.none),
                                    ),
                                ),
                            ),
                        ),
                        set(mod, bi, mod.i32.add(get(mod, bi), get(mod, stepBytes))),
                        mod.if(mod.i32.gt_s(get(mod, bi), get(mod, byteLen)), set(mod, bi, get(mod, byteLen))),
                        set(mod, chars, mod.i32.add(get(mod, chars), get(mod, stepChars))),
                        mod.br(u8Lp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.if(
                    mod.i32.lt_s(get(mod, chars), get(mod, startIndex)),
                    set(mod, validStart, c(mod, 0)),
                ),
            ], binaryen.none),
        ),

        mod.if(
            get(mod, validStart),
            mod.block(null, [
                set(mod, nfa, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
                mod.if(
                    mod.i32.ne(get(mod, nfa), c(mod, 0)),
                    mod.block(null, [
                        set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfa), get(mod, inputPtr), get(mod, bi)], binaryen.i32)),
                        mod.if(
                            mod.i32.ne(get(mod, res), c(mod, 0)),
                            emitBuildCapturesArray(
                                mod, lbl, inputPtr, res, arrBase, arrPtr, numCaps,
                                gi, capS, capE, elemPtr, tmpStart, tmpLen,
                            ),
                        ),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        mod.if(mod.i32.eqz(get(mod, arrPtr)), emitAllocEmptyArray(mod, arrBase, arrPtr)),
        get(mod, arrPtr),
    ], binaryen.i32);

    mod.addFunction(
        "regexCapturesAt",
        binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
        binaryen.i32,
        L.vars,
        body,
    );
}

/**
 * Generate the pure-WASM `regexMatchAll(pattern: i32, input: i32) -> i32` builtin.
 * Compiles the NFA once and returns all non-overlapping matched substrings as a
 * growable `Array<String>` (advancing 1 codepoint on zero-length matches).
 * Returns `[]` on no match or invalid pattern.
 */
export function generateRegexMatchAll(mod: binaryen.Module): void {
    ensureRegexHelpers(mod);
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("mall");

    const nfa = L.i32();
    const res = L.i32();
    const byteLen = L.i32();
    const searchByte = L.i32();
    const arrBase = L.i32();
    const arrPtr = L.i32();
    const arrLen = L.i32();
    const arrCap = L.i32();
    const matchStr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();
    const tmpNewCap = L.i32();
    const tmpNewBase = L.i32();
    const tmpNewPtr = L.i32();

    const mDone = lbl.next("ma_done");
    const mLp = lbl.next("ma_lp");

    const body = mod.block(null, [
        emitAllocEmptyArray(mod, arrBase, arrPtr),
        set(mod, arrLen, c(mod, 0)),
        set(mod, arrCap, c(mod, 0)),
        set(mod, nfa, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
        mod.if(
            mod.i32.ne(get(mod, nfa), c(mod, 0)),
            mod.block(null, [
                set(mod, byteLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                mod.if(mod.i32.lt_s(get(mod, byteLen), c(mod, 0)), set(mod, byteLen, c(mod, 0))),
                set(mod, searchByte, c(mod, 0)),
                mod.block(mDone, [
                    mod.loop(mLp, mod.block(null, [
                        mod.br(mDone, mod.i32.gt_s(get(mod, searchByte), get(mod, byteLen))),
                        set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfa), get(mod, inputPtr), get(mod, searchByte)], binaryen.i32)),
                        mod.br(mDone, mod.i32.eqz(get(mod, res))),
                        emitSliceBytes(
                            mod,
                            inputPtr,
                            mod.i32.load(RES_OFF_GROUPS, 0, get(mod, res)),
                            mod.i32.load(RES_OFF_GROUPS + 4, 0, get(mod, res)),
                            matchStr,
                            tmpStart,
                            tmpLen,
                        ),
                        emitGrowableArrayPush(
                            mod, arrPtr, arrLen, arrCap, get(mod, matchStr),
                            tmpNewCap, tmpNewBase, tmpNewPtr,
                        ),
                        set(mod, searchByte, mod.i32.load(RES_OFF_NEXT_BYTE, 0, get(mod, res))),
                        mod.br(mLp),
                    ], binaryen.none)),
                ], binaryen.none),
            ], binaryen.none),
        ),
        get(mod, arrPtr),
    ], binaryen.i32);

    mod.addFunction("regexMatchAll", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexFindAllCaptures(pattern: i32, input: i32) -> i32` builtin.
 * Compiles the NFA once and returns all non-overlapping matches with all capture
 * groups as a growable `Array<Array<String>>` (`[[full0, g1, ...], ...]`).
 * Advances 1 codepoint on zero-length matches; returns `[]` on no match or invalid pattern.
 */
export function generateRegexFindAllCaptures(mod: binaryen.Module): void {
    ensureRegexHelpers(mod);
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("fallc");

    const nfa = L.i32();
    const res = L.i32();
    const byteLen = L.i32();
    const searchByte = L.i32();
    const outerBase = L.i32();
    const outerPtr = L.i32();
    const outerLen = L.i32();
    const outerCap = L.i32();
    const innerBase = L.i32();
    const innerPtr = L.i32();
    const numCaps = L.i32();
    const gi = L.i32();
    const capS = L.i32();
    const capE = L.i32();
    const elemPtr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();
    const tmpNewCap = L.i32();
    const tmpNewBase = L.i32();
    const tmpNewPtr = L.i32();

    const fDone = lbl.next("fa_done");
    const fLp = lbl.next("fa_lp");

    const body = mod.block(null, [
        emitAllocEmptyArray(mod, outerBase, outerPtr),
        set(mod, outerLen, c(mod, 0)),
        set(mod, outerCap, c(mod, 0)),
        set(mod, nfa, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
        mod.if(
            mod.i32.ne(get(mod, nfa), c(mod, 0)),
            mod.block(null, [
                set(mod, byteLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                mod.if(mod.i32.lt_s(get(mod, byteLen), c(mod, 0)), set(mod, byteLen, c(mod, 0))),
                set(mod, searchByte, c(mod, 0)),
                mod.block(fDone, [
                    mod.loop(fLp, mod.block(null, [
                        mod.br(fDone, mod.i32.gt_s(get(mod, searchByte), get(mod, byteLen))),
                        set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfa), get(mod, inputPtr), get(mod, searchByte)], binaryen.i32)),
                        mod.br(fDone, mod.i32.eqz(get(mod, res))),
                        emitBuildCapturesArray(
                            mod, lbl, inputPtr, res, innerBase, innerPtr, numCaps,
                            gi, capS, capE, elemPtr, tmpStart, tmpLen,
                        ),
                        emitGrowableArrayPush(
                            mod, outerPtr, outerLen, outerCap, get(mod, innerPtr),
                            tmpNewCap, tmpNewBase, tmpNewPtr,
                        ),
                        set(mod, searchByte, mod.i32.load(RES_OFF_NEXT_BYTE, 0, get(mod, res))),
                        mod.br(fLp),
                    ], binaryen.none)),
                ], binaryen.none),
            ], binaryen.none),
        ),
        get(mod, outerPtr),
    ], binaryen.i32);

    mod.addFunction("regexFindAllCaptures", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexReplace(input: i32, pattern: i32, replacement: i32) -> i32` builtin.
 * Compiles the NFA once and performs global replacement matching
 * `input.replace(new RegExp(pattern, "g"), replacement)`:
 * advances by 1 codepoint on zero-length matches, expands `$&`, `$$`, `` $` ``,
 * `$'`, `$1`..`$31`, and `${1}`..`${31}`, and returns a copy of `input` unchanged
 * on invalid pattern.
 */
export function generateRegexReplace(mod: binaryen.Module): void {
    ensureRegexHelpers(mod);
    const inputPtr = 0;
    const patPtr = 1;
    const replPtr = 2;
    const L = new LocalAlloc(3);
    const lbl = new LabelGen("repl");

    const nfa = L.i32();
    const res = L.i32();
    const inputLen = L.i32();
    const numCaps = L.i32();
    const searchByte = L.i32();
    const outBuf = L.i32();
    const outLen = L.i32();
    const outCap = L.i32();
    const newCap = L.i32();
    const newBuf = L.i32();
    const lastAppendByte = L.i32();
    const matchS = L.i32();
    const matchE = L.i32();
    const capS = L.i32();
    const capE = L.i32();
    const copyLen = L.i32();
    const replLen = L.i32();
    const replBase = L.i32();
    const ri = L.i32();
    const rb = L.i32();
    const nextB = L.i32();
    const gNum = L.i32();
    const d1 = L.i32();
    const d2 = L.i32();
    const bIdx = L.i32();
    const bVal = L.i32();
    const bOk = L.i32();
    const resPtr = L.i32();
    const tmpLen = L.i32();

    const emitEnsureOut = (needExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => {
        const gDone = lbl.next("og_done");
        const gLp = lbl.next("og_lp");
        return mod.block(null, [
            set(mod, tmpLen, mod.i32.add(get(mod, outLen), needExpr)),
            mod.if(
                mod.i32.gt_s(get(mod, tmpLen), get(mod, outCap)),
                mod.block(null, [
                    set(mod, newCap, get(mod, outCap)),
                    mod.block(gDone, [
                        mod.loop(gLp, mod.block(null, [
                            mod.br(gDone, mod.i32.ge_s(get(mod, newCap), get(mod, tmpLen))),
                            set(mod, newCap, mod.i32.shl(get(mod, newCap), c(mod, 1))),
                            mod.br(gLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, newBuf, mod.call("__alloc", [mod.i32.add(c(mod, 4), get(mod, newCap))], binaryen.i32)),
                    mod.if(
                        mod.i32.gt_s(get(mod, outLen), c(mod, 0)),
                        mod.mem.copy(mod.i32.add(get(mod, newBuf), c(mod, 4)), mod.i32.add(get(mod, outBuf), c(mod, 4)), get(mod, outLen)),
                    ),
                    set(mod, outBuf, get(mod, newBuf)),
                    set(mod, outCap, get(mod, newCap)),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const emitAppendInputSpan = (
        startByteExpr: binaryen.ExpressionRef,
        endByteExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, capS, startByteExpr),
            set(mod, copyLen, mod.i32.sub(endByteExpr, get(mod, capS))),
            mod.if(
                mod.i32.gt_s(get(mod, copyLen), c(mod, 0)),
                mod.block(null, [
                    emitEnsureOut(get(mod, copyLen)),
                    mod.mem.copy(
                        mod.i32.add(mod.i32.add(get(mod, outBuf), c(mod, 4)), get(mod, outLen)),
                        mod.i32.add(mod.i32.add(get(mod, inputPtr), c(mod, 4)), get(mod, capS)),
                        get(mod, copyLen),
                    ),
                    set(mod, outLen, mod.i32.add(get(mod, outLen), get(mod, copyLen))),
                ], binaryen.none),
            ),
        ], binaryen.none);

    const emitAppendByte = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            emitEnsureOut(c(mod, 1)),
            mod.i32.store8(4, 0, mod.i32.add(get(mod, outBuf), get(mod, outLen)), byteExpr),
            set(mod, outLen, mod.i32.add(get(mod, outLen), c(mod, 1))),
        ], binaryen.none);

    const emitAppendGroup = (gNumLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, capS, mod.i32.load(
                RES_OFF_GROUPS, 0,
                mod.i32.add(get(mod, res), mod.i32.shl(get(mod, gNumLocal), c(mod, 3))),
            )),
            set(mod, capE, mod.i32.load(
                RES_OFF_GROUPS + 4, 0,
                mod.i32.add(get(mod, res), mod.i32.shl(get(mod, gNumLocal), c(mod, 3))),
            )),
            mod.if(
                mod.i32.and(mod.i32.ge_s(get(mod, capS), c(mod, 0)), mod.i32.gt_s(get(mod, capE), get(mod, capS))),
                emitAppendInputSpan(get(mod, capS), get(mod, capE)),
            ),
        ], binaryen.none);

    const rDone = lbl.next("rp_done");
    const rLp = lbl.next("rp_lp");
    const brDone = lbl.next("rb_done");
    const brLp = lbl.next("rb_lp");

    const emitExpandReplacement = mod.block(null, [
        set(mod, ri, c(mod, 0)),
        mod.block(rDone, [
            mod.loop(rLp, mod.block(null, [
                mod.br(rDone, mod.i32.ge_s(get(mod, ri), get(mod, replLen))),
                set(mod, rb, mod.i32.load8_u(0, 0, mod.i32.add(get(mod, replBase), get(mod, ri)))),
                mod.if(
                    mod.i32.and(
                        mod.i32.eq(get(mod, rb), c(mod, 36)), // '$'
                        mod.i32.lt_s(mod.i32.add(get(mod, ri), c(mod, 1)), get(mod, replLen)),
                    ),
                    mod.block(null, [
                        set(mod, nextB, mod.i32.load8_u(1, 0, mod.i32.add(get(mod, replBase), get(mod, ri)))),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 36)), // '$$'
                            mod.block(null, [
                                emitAppendByte(c(mod, 36)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 38)), // '$&'
                            mod.block(null, [
                                emitAppendInputSpan(get(mod, matchS), get(mod, matchE)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 96)), // '$`'
                            mod.block(null, [
                                emitAppendInputSpan(c(mod, 0), get(mod, matchS)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 39)), // "$'"
                            mod.block(null, [
                                emitAppendInputSpan(get(mod, matchE), get(mod, inputLen)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.and(mod.i32.ge_s(get(mod, nextB), c(mod, 48)), mod.i32.le_s(get(mod, nextB), c(mod, 57))), // '$n' / '$nn'
                            mod.block(null, [
                                set(mod, d1, mod.i32.sub(get(mod, nextB), c(mod, 48))),
                                set(mod, gNum, c(mod, -1)),
                                mod.if(
                                    mod.i32.lt_s(mod.i32.add(get(mod, ri), c(mod, 2)), get(mod, replLen)),
                                    mod.block(null, [
                                        set(mod, d2, mod.i32.load8_u(2, 0, mod.i32.add(get(mod, replBase), get(mod, ri)))),
                                        mod.if(
                                            mod.i32.and(mod.i32.ge_s(get(mod, d2), c(mod, 48)), mod.i32.le_s(get(mod, d2), c(mod, 57))),
                                            mod.block(null, [
                                                set(mod, bVal, mod.i32.add(mod.i32.mul(get(mod, d1), c(mod, 10)), mod.i32.sub(get(mod, d2), c(mod, 48)))),
                                                mod.if(
                                                    mod.i32.and(mod.i32.ge_s(get(mod, bVal), c(mod, 1)), mod.i32.lt_s(get(mod, bVal), get(mod, numCaps))),
                                                    mod.block(null, [
                                                        set(mod, gNum, get(mod, bVal)),
                                                        emitAppendGroup(gNum),
                                                        set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 3))),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none),
                                ),
                                mod.if(
                                    mod.i32.lt_s(get(mod, gNum), c(mod, 0)),
                                    mod.if(
                                        mod.i32.and(mod.i32.ge_s(get(mod, d1), c(mod, 1)), mod.i32.lt_s(get(mod, d1), get(mod, numCaps))),
                                        mod.block(null, [
                                            set(mod, gNum, get(mod, d1)),
                                            emitAppendGroup(gNum),
                                            set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                                        ], binaryen.none),
                                        mod.block(null, [
                                            emitAppendByte(c(mod, 36)),
                                            set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                                        ], binaryen.none),
                                    ),
                                ),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 123)), // '${n}'
                            mod.block(null, [
                                set(mod, bIdx, mod.i32.add(get(mod, ri), c(mod, 2))),
                                set(mod, bVal, c(mod, 0)),
                                set(mod, bOk, c(mod, 0)),
                                mod.block(brDone, [
                                    mod.loop(brLp, mod.block(null, [
                                        mod.br(brDone, mod.i32.ge_s(get(mod, bIdx), get(mod, replLen))),
                                        set(mod, d2, mod.i32.load8_u(0, 0, mod.i32.add(get(mod, replBase), get(mod, bIdx)))),
                                        mod.br(brDone, mod.i32.or(mod.i32.lt_s(get(mod, d2), c(mod, 48)), mod.i32.gt_s(get(mod, d2), c(mod, 57)))),
                                        set(mod, bOk, c(mod, 1)),
                                        mod.if(
                                            mod.i32.lt_s(get(mod, bVal), c(mod, 1000)),
                                            set(mod, bVal, mod.i32.add(mod.i32.mul(get(mod, bVal), c(mod, 10)), mod.i32.sub(get(mod, d2), c(mod, 48)))),
                                        ),
                                        set(mod, bIdx, mod.i32.add(get(mod, bIdx), c(mod, 1))),
                                        mod.br(brLp),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.and(
                                        get(mod, bOk),
                                        mod.i32.and(
                                            mod.i32.lt_s(get(mod, bIdx), get(mod, replLen)),
                                            mod.i32.and(
                                                mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.add(get(mod, replBase), get(mod, bIdx))), c(mod, 125)), // '}'
                                                mod.i32.and(mod.i32.ge_s(get(mod, bVal), c(mod, 1)), mod.i32.lt_s(get(mod, bVal), get(mod, numCaps))),
                                            ),
                                        ),
                                    ),
                                    mod.block(null, [
                                        emitAppendGroup(bVal),
                                        set(mod, ri, mod.i32.add(get(mod, bIdx), c(mod, 1))),
                                    ], binaryen.none),
                                    mod.block(null, [
                                        emitAppendByte(c(mod, 36)),
                                        set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                            mod.block(null, [
                                emitAppendByte(c(mod, 36)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                            ], binaryen.none),
                        )))))),
                    ], binaryen.none),
                    mod.block(null, [
                        emitAppendByte(get(mod, rb)),
                        set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                    ], binaryen.none),
                ),
                mod.br(rLp),
            ], binaryen.none)),
        ], binaryen.none),
    ], binaryen.none);

    const gDone = lbl.next("gr_done");
    const gLp = lbl.next("gr_lp");

    const body = mod.block(null, [
        set(mod, resPtr, c(mod, 0)),
        set(mod, nfa, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
        mod.if(
            mod.i32.ne(get(mod, nfa), c(mod, 0)),
            mod.block(null, [
                set(mod, inputLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                mod.if(mod.i32.lt_s(get(mod, inputLen), c(mod, 0)), set(mod, inputLen, c(mod, 0))),
                set(mod, replLen, mod.i32.load(0, 0, get(mod, replPtr))),
                mod.if(mod.i32.lt_s(get(mod, replLen), c(mod, 0)), set(mod, replLen, c(mod, 0))),
                set(mod, replBase, mod.i32.add(get(mod, replPtr), c(mod, 4))),
                set(mod, outCap, mod.i32.add(get(mod, inputLen), c(mod, 64))),
                set(mod, outBuf, mod.call("__alloc", [mod.i32.add(c(mod, 4), get(mod, outCap))], binaryen.i32)),
                set(mod, outLen, c(mod, 0)),
                set(mod, searchByte, c(mod, 0)),
                set(mod, lastAppendByte, c(mod, 0)),

                mod.block(gDone, [
                    mod.loop(gLp, mod.block(null, [
                        mod.br(gDone, mod.i32.gt_s(get(mod, searchByte), get(mod, inputLen))),
                        set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfa), get(mod, inputPtr), get(mod, searchByte)], binaryen.i32)),
                        mod.br(gDone, mod.i32.eqz(get(mod, res))),
                        set(mod, numCaps, mod.i32.load(RES_OFF_NUM_CAPS, 0, get(mod, res))),
                        set(mod, matchS, mod.i32.load(RES_OFF_GROUPS, 0, get(mod, res))),
                        set(mod, matchE, mod.i32.load(RES_OFF_GROUPS + 4, 0, get(mod, res))),
                        emitAppendInputSpan(get(mod, lastAppendByte), get(mod, matchS)),
                        emitExpandReplacement,
                        set(mod, lastAppendByte, get(mod, matchE)),
                        set(mod, searchByte, mod.i32.load(RES_OFF_NEXT_BYTE, 0, get(mod, res))),
                        mod.br(gLp),
                    ], binaryen.none)),
                ], binaryen.none),

                emitAppendInputSpan(get(mod, lastAppendByte), get(mod, inputLen)),
                mod.i32.store(0, 0, get(mod, outBuf), get(mod, outLen)),
                set(mod, resPtr, get(mod, outBuf)),
            ], binaryen.none),
            emitCopyString(mod, inputPtr, resPtr, tmpLen),
        ),
        get(mod, resPtr),
    ], binaryen.i32);

    mod.addFunction("regexReplace", binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

// =============================================================================
// Combined Registry Exports for Stage 2 Multi-Callee Extraction & Testing
// =============================================================================

/**
 * Shared internal WASM regex helper generators (`__regex_compile`,
 * `__regex_exec_compiled`) that each call only `__alloc`.
 */
export const WASM_NATIVE_REGEX_HELPERS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map<
    string,
    (mod: binaryen.Module) => void
>([
    ["__regex_compile", generateRegexCompile],
    ["__regex_exec_compiled", generateRegexExecCompiled],
]);

/**
 * Combined registry of all 7 zero-import pure-WASM public regex builtin
 * generators for Stage 2 self-hosted compiler extraction and parity testing.
 */
export const WASM_NATIVE_REGEX_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map<
    string,
    (mod: binaryen.Module) => void
>([
    ["regexTest", generateRegexTest],
    ["regexMatch", generateRegexMatch],
    ["regexCaptures", generateRegexCaptures],
    ["regexCapturesAt", generateRegexCapturesAt],
    ["regexMatchAll", generateRegexMatchAll],
    ["regexFindAllCaptures", generateRegexFindAllCaptures],
    ["regexReplace", generateRegexReplace],
]);

const REGEX_COMMON_DEPS: readonly string[] = ["__regex_compile", "__regex_exec_compiled"];

/**
 * Internal helper dependency map for every public regex builtin so Stage 2
 * multi-callee sentinel extraction can import and rewire shared helpers cleanly.
 */
export const WASM_NATIVE_REGEX_DEPS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
    ["regexTest", REGEX_COMMON_DEPS],
    ["regexMatch", REGEX_COMMON_DEPS],
    ["regexCaptures", REGEX_COMMON_DEPS],
    ["regexCapturesAt", REGEX_COMMON_DEPS],
    ["regexMatchAll", REGEX_COMMON_DEPS],
    ["regexFindAllCaptures", REGEX_COMMON_DEPS],
    ["regexReplace", REGEX_COMMON_DEPS],
]);

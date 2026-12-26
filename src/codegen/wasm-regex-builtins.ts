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
//   Shared internal WASM helpers eliminate code duplication and enable
//   compile-time static NFA baking with zero runtime compilation:
//     1. `__regex_compile(patPtr: i32) -> i32`
//        Decodes pattern UTF-8, compiles iterative Thompson NFA bytecode
//        (compact 4 bytes/insn) with deduplicated 128-bit ASCII bitsets +
//        non-ASCII ranges for character classes, threads OP_JMP chains and
//        prunes no-op fallthrough jumps, extracts anchor / multi-byte ASCII
//        literal / char-class prefix metadata, and packs the entire NFA
//        (header + instructions + classes + PikeVM scratch + result buffer)
//        into ONE contiguous, position-independent `__alloc` block using only
//        relative offsets (or returns 0 on invalid syntax).
//     2. `__regex_exec_compiled(nfaPtr: i32, inputPtr: i32, startByte: i32) -> i32`
//        Direct UTF-8 PikeVM: runs directly over raw UTF-8 bytes with
//        per-position inline UTF-8 decoding (2-instruction ASCII fast-path for
//        `b0 < 0x80`, inline 2/3/4-byte decode for `b0 >= 0x80`), O(1) 128-bit
//        ASCII bitset class matching, 4-byte SWAR BOL/literal prefix skipping
//        with up to 4-byte ASCII literal verification, and O(1) ASCII bitset
//        start-class skipping active for ALL inputs including emojis. Supports
//        BOTH:
//          - mutable heap/shadow-header NFAs (`scratchOff !== 0`, 0 allocs), and
//          - immutable read-only static NFAs (`scratchOff === 0`, allocates
//            private scratch of `scratchBytes` via `__alloc` and never writes to
//            `nfaPtr`, ensuring 100% JSPI concurrency safety).
//        Iterative O(n * m) PikeVM guarantees leftmost-first semantics and
//        ReDoS immunity. Returns a pointer to `[numCaps, nextSearchByte, s0,
//        e0, s1, e1, ...]` in UTF-8 byte offsets (or 0 on no match).
//     3. `__regex_precompile_static(patPtr: i32) -> i32`
//        Pure-WASM compile-time helper returning an Edict `Bytes` blob
//        containing ONLY the stripped, 4-byte-aligned read-only `[header][prog]
//        [clsPool]` with `scratchOff = 0` and `scratchBytes` preserved (or empty
//        `Bytes` on invalid syntax). `precompileRegexNfaBytes(pattern)` invokes
//        this exact function for bit-for-bit Stage 0 / Stage 2 identity.
//     4. Seven `__regex_*_nfa` internal helpers execute any compiled or static
//        NFA calling ONLY `__alloc` and `__regex_exec_compiled` (never
//        `__regex_compile`). Multi-match loops allocate a 40-byte shadow header
//        plus scratch ONCE before the loop for immutable static NFAs.
//     5. All 7 public builtins are ultra-thin wrappers delegating to
//        `__regex_*_nfa(..., __regex_compile(pat), ...)`.
//
//   Zero mutable globals beyond Edict's standard `__heap_start`/`__heap_ptr`
//   ensures full re-entrancy, `__heap_reset` safety, JSPI concurrency safety,
//   and Stage 2 compatibility.

import * as binaryen from "./wasm-encoder.js";
import { wasmInstantiate } from "./wasm-interpreter.js";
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
const PREFIX_CLASS = 4;
const PREFIX_BOS_CLASS = 5;

const MAX_CAPS = 32; // group 0 (full match) + groups 1..31
const MAX_PROG_INSNS = 16380; // fits in 14-bit unsigned OP_SPLIT targets (0..16383)
const MAX_GROUP_DEPTH = 256;
const MAX_QUANT_REPEAT = 4096;

// Compact 4-byte (single i32) NFA instruction bit-packing masks:
//   bits 0..2: op (0..7)
//   - OP_CHAR (0):   op | (ci << 3) | (cp << 4)
//   - OP_ANY (1):    op | (dotAll << 3) | (anyLoop << 4)
//   - OP_CLASS (2):  op | (negated << 3) | (clsEntryOff << 4)
//   - OP_SPLIT (3):  op | (target1 << 3) | (target2 << 17)   (14-bit targets)
//   - OP_JMP (4):    op | (target << 3)                      (signed via shr_s)
//   - OP_SAVE (5):   op | (slot << 3)
//   - OP_ASSERT (6): op | (assertKind << 3)
//   - OP_MATCH (7):  op
const INSN_OP_MASK = 7;
const INSN_SAVE0 = OP_SAVE | (0 << 3);
const INSN_SAVE1 = OP_SAVE | (1 << 3);
const INSN_BOS = OP_ASSERT | (ASSERT_BOS << 3);
const INSN_EOS = OP_ASSERT | (ASSERT_EOS << 3);
const INSN_WORD_BOUND = OP_ASSERT | (ASSERT_WORD_BOUND << 3);
const INSN_NON_WORD_BOUND = OP_ASSERT | (ASSERT_NON_WORD_BOUND << 3);
const INSN_SPLIT_1_3 = OP_SPLIT | (1 << 3) | (3 << 17);
const INSN_SPLIT_2_4 = OP_SPLIT | (2 << 3) | (4 << 17);
const INSN_SPLIT_4_2 = OP_SPLIT | (4 << 3) | (2 << 17);
const INSN_SPLIT_3_5 = OP_SPLIT | (3 << 3) | (5 << 17);
const INSN_SPLIT_5_3 = OP_SPLIT | (5 << 3) | (3 << 17);
const INSN_JMP_2 = OP_JMP | (2 << 3);
const ANY_FLAG_LOOP = 16; // bit 4 of OP_ANY: ungrouped single-OP_ANY .*/.+ self-loop with assertion/match-free epsilon exit
const SPLIT_TARGET_MASK = 0x3FFF; // 16383 (14 bits)
/** Feature bit 28 of `prefixMeta` (byte 39 `& 0x10`): `PREFIX_BOS_CLASS` or multi-byte alternation `PREFIX_CLASS` SWAR. */
export const NFA_FEAT_CLASS_SWAR = 1 << 28;
/** Feature bit 29 of `prefixMeta` (byte 39 `& 0x20`): atomic greedy-class `+` exit-set run-skip (`hasGPlus === 1`). */
export const NFA_FEAT_GREEDY_PLUS = 1 << 29;
/** Feature bit 30 of `prefixMeta` (byte 39 `& 0x40`): verified `OP_ANY | ANY_FLAG_LOOP` 4-byte SWAR fast-forward. */
export const NFA_FEAT_LAZY_SWAR = 1 << 30;

const ASCII_MASK = -2139062144; // 0x80808080 as signed i32
const SWAR_ASCII_7 = 0x7F7F7F7F;
const SWAR_ONES = 0x01010101;
const SWAR_NL = 0x0A0A0A0A;
const SWAR_LOWER = 0x20202020;

// Contiguous position-independent compiled NFA header offsets (40 bytes total).
// Every section offset is relative to `nfaPtr` (zero absolute pointers anywhere):
//   Heap NFA:   [header (40B)][prog (progLen*4B)][clsPool (clsBytes)][scratch (scratchBytes)]
//   Static NFA: [header (40B)][prog (progLen*4B)][clsPool (clsBytes)]  (scratchOff === 0, read-only)
const NFA_OFF_TOTAL_BYTES = 0;
const NFA_OFF_PROG_OFF = 4;
const NFA_OFF_PROG_LEN = 8;
const NFA_OFF_NUM_CAPS = 12;
const NFA_OFF_CLS_OFF = 16;
const NFA_OFF_SCRATCH_OFF = 20;
const NFA_OFF_CUR_GEN = 24;
const NFA_OFF_SCRATCH_BYTES = 28;
const NFA_OFF_PREFIX_DATA = 32; // packed 1..4 UTF-8 literal bytes OR clsEntryOff
const NFA_OFF_PREFIX_META = 36; // kind:4 | litLen:4 | ciMask:4 | clsNeg:1 | hasCls:1 | hasGPlus:1 | (gExitClsWordOff:13 when hasGPlus, bosFastKind:2 at bits 15..16 when PREFIX_BOS, or unanchFast:1 at bit 15 when PREFIX_LIT/PREFIX_CLASS with hasGPlus === 0) | featClassSwar:1 | featGreedyPlus:1 | featLazySwar:1 | reserved:1
const NFA_HEADER_BYTES = 40;

/**
 * Inspect an immutable static NFA blob's 40-byte header (`prefixMeta` bits
 * 28..30, byte 39 `(b >>> 4) & 0x07`) and return its 3-bit extended feature mask:
 * - bit 0 (`1`): `NFA_FEAT_CLASS_SWAR` (`PREFIX_BOS_CLASS` or alternation `PREFIX_CLASS` small-set SWAR)
 * - bit 1 (`2`): `NFA_FEAT_GREEDY_PLUS` (atomic greedy-class `+` run-skip)
 * - bit 2 (`4`): `NFA_FEAT_LAZY_SWAR` (verified `ANY_FLAG_LOOP` 4-byte SWAR fast-forward)
 */
export function nfaBlobFeatureMask(blob: Uint8Array): number {
    return blob.length >= NFA_HEADER_BYTES ? (((blob[39] ?? 0) >>> 4) & 0x07) : 0;
}

/**
 * Select the minimal `__regex_exec_compiled` specialization tier for a module:
 * - `3` (`full`): `hasDynamicCompile` or `lazySwar` bit (4) set — emits all 3 fast paths
 * - `2` (`nolazy`): `greedyPlus` bit (2) set — omits `lazySwar`, keeps `greedyPlus` + `classSwar`
 * - `1` (`cls`): `classSwar` bit (1) set — omits `lazySwar` + `greedyPlus`, keeps `classSwar`
 * - `0` (`lean`): `featureMask === 0` — omits all 3 extended fast paths
 */
export function selectRegexExecTier(featureMask: number, hasDynamicCompile: boolean): 0 | 1 | 2 | 3 {
    if (hasDynamicCompile || (featureMask & 4) !== 0) return 3;
    if ((featureMask & 2) !== 0) return 2;
    if ((featureMask & 1) !== 0) return 1;
    return 0;
}

/**
 * Inspect an immutable static NFA blob's 40-byte header to determine whether it
 * uses any extended `__regex_exec_compiled` fast path (`nfaBlobFeatureMask(blob) !== 0`).
 */
export function nfaBlobNeedsExtendedExec(blob: Uint8Array): boolean {
    return nfaBlobFeatureMask(blob) !== 0;
}

// Character-class entry header size inside `clsPool`:
//   +0..+15: 128-bit ASCII bitset (`[4 x i32]`, FLAG_I pre-folded)
//   +16:     non-ASCII range count (`i32`)
//   +20+i*8: non-ASCII `[lo:i32, hi:i32]` ranges (`hi >= 128`)
const CLS_HEADER_BYTES = 20;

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
const emittedNfaMods = new WeakMap<binaryen.Module, Set<string>>();

function modHasFuncOrImport(mod: binaryen.Module, name: string): boolean {
    const m = mod as unknown as {
        functions?: Array<{ name: string }>;
        imports?: Array<{ name: string }>;
    };
    if (Array.isArray(m.functions) && m.functions.some(f => f.name === name)) return true;
    if (Array.isArray(m.imports) && m.imports.some(f => f.name === name)) return true;
    return false;
}

/** Emit `__regex_compile` into `mod` once unless already defined or imported. */
function ensureRegexCompile(mod: binaryen.Module): void {
    if (!emittedCompileMods.has(mod) && !modHasFuncOrImport(mod, "__regex_compile")) {
        generateRegexCompile(mod);
    }
}

/** Emit `__regex_exec_compiled` into `mod` once unless already defined or imported. */
function ensureRegexExecCompiled(mod: binaryen.Module): void {
    if (!emittedExecMods.has(mod) && !modHasFuncOrImport(mod, "__regex_exec_compiled")) {
        generateRegexExecCompiled(mod);
    }
}

/** Record that `nfaName` was emitted into `mod`. */
function markNfaEmitted(mod: binaryen.Module, nfaName: string): void {
    let set = emittedNfaMods.get(mod);
    if (!set) {
        set = new Set<string>();
        emittedNfaMods.set(mod, set);
    }
    set.add(nfaName);
}

/** Emit a `__regex_*_nfa` helper into `mod` once unless already defined or imported. */
function ensureRegexNfaHelper(
    mod: binaryen.Module,
    nfaName: string,
    genFn: (m: binaryen.Module, skipHelpers?: boolean) => void,
): void {
    const emitted = emittedNfaMods.get(mod);
    if ((!emitted || !emitted.has(nfaName)) && !modHasFuncOrImport(mod, nfaName)) {
        genFn(mod);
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

/**
 * Prepare `workNfaLocal` for a multi-match loop over `nfaPtrLocal` (non-zero)
 * AFTER the first match `resLocal` has already succeeded on `nfaPtrLocal`.
 * - Mutable heap NFA (`scratchOff !== 0`): uses `nfaPtrLocal` directly (0 allocs).
 * - Immutable static NFA (`scratchOff === 0`):
 *   - Fast-path NFA (`bosFast` or unanchored `PREFIX_LIT`/`PREFIX_CLASS` fast-path):
 *     allocates a tiny 56-byte `[40B shadow header][16B resBuf]` block with
 *     `scratchOff = 40` and `scratchBytes = 16` (0 PikeVM scratch, 0 `visitedGen` zeroing).
 *   - PikeVM NFA: allocates ONLY a 40-byte shadow header and reuses the
 *     `scratchBytes` block already allocated during Match #1 (`scratchBase =
 *     res + 8 + numCaps*8 - scratchBytes`) via wrapping relative `scratchOff`,
 *     setting `curGen = 0x70000001` so Match #2 performs one fast 8-byte
 *     `i64.store` `visitedGen` reset and Matches #2..N allocate 0 bytes.
 */
function emitPrepareLoopNfa(
    mod: binaryen.Module,
    nfaPtrLocal: number,
    resLocal: number,
    workNfaLocal: number,
    tmpMetaLocal: number,
    tmpIsFastLocal: number,
): binaryen.ExpressionRef {
    return mod.block(null, [
        set(mod, workNfaLocal, get(mod, nfaPtrLocal)),
        mod.if(
            mod.i32.eqz(mod.i32.load(NFA_OFF_SCRATCH_OFF, 0, get(mod, nfaPtrLocal))),
            mod.block(null, [
                set(mod, tmpMetaLocal, mod.i32.load(NFA_OFF_PREFIX_META, 0, get(mod, nfaPtrLocal))),
                set(
                    mod,
                    tmpIsFastLocal,
                    mod.i32.or(
                        mod.i32.and(
                            mod.i32.eq(mod.i32.and(get(mod, tmpMetaLocal), c(mod, 15)), c(mod, PREFIX_BOS)),
                            mod.i32.ne(mod.i32.and(mod.i32.shr_u(get(mod, tmpMetaLocal), c(mod, 15)), c(mod, 3)), c(mod, 0)),
                        ),
                        mod.i32.eq(mod.i32.and(mod.i32.shr_u(get(mod, tmpMetaLocal), c(mod, 14)), c(mod, 3)), c(mod, 2)),
                    ),
                ),
                set(
                    mod,
                    workNfaLocal,
                    mod.call(
                        "__alloc",
                        [mod.if(get(mod, tmpIsFastLocal), c(mod, NFA_HEADER_BYTES + 16), c(mod, NFA_HEADER_BYTES))],
                        binaryen.i32,
                    ),
                ),
                mod.mem.copy(get(mod, workNfaLocal), get(mod, nfaPtrLocal), c(mod, NFA_HEADER_BYTES)),
                // Rebase relative progOff and clsOff back into the immutable data segment
                mod.i32.store(
                    NFA_OFF_PROG_OFF,
                    0,
                    get(mod, workNfaLocal),
                    mod.i32.sub(
                        mod.i32.add(get(mod, nfaPtrLocal), mod.i32.load(NFA_OFF_PROG_OFF, 0, get(mod, nfaPtrLocal))),
                        get(mod, workNfaLocal),
                    ),
                ),
                mod.i32.store(
                    NFA_OFF_CLS_OFF,
                    0,
                    get(mod, workNfaLocal),
                    mod.i32.sub(
                        mod.i32.add(get(mod, nfaPtrLocal), mod.i32.load(NFA_OFF_CLS_OFF, 0, get(mod, nfaPtrLocal))),
                        get(mod, workNfaLocal),
                    ),
                ),
                mod.if(
                    get(mod, tmpIsFastLocal),
                    mod.block(null, [
                        mod.i32.store(NFA_OFF_SCRATCH_OFF, 0, get(mod, workNfaLocal), c(mod, NFA_HEADER_BYTES)),
                        mod.i32.store(NFA_OFF_SCRATCH_BYTES, 0, get(mod, workNfaLocal), c(mod, 16)),
                        mod.i32.store(NFA_OFF_CUR_GEN, 0, get(mod, workNfaLocal), c(mod, 0)),
                    ], binaryen.none),
                    mod.block(null, [
                        // Reuse Match #1's already-allocated scratch block: scratchBase = res + 8 + numCaps*8 - scratchBytes
                        mod.i32.store(
                            NFA_OFF_SCRATCH_OFF,
                            0,
                            get(mod, workNfaLocal),
                            mod.i32.sub(
                                mod.i32.sub(
                                    mod.i32.add(
                                        mod.i32.add(get(mod, resLocal), c(mod, RES_OFF_GROUPS)),
                                        mod.i32.shl(mod.i32.load(NFA_OFF_NUM_CAPS, 0, get(mod, nfaPtrLocal)), c(mod, 3)),
                                    ),
                                    mod.i32.load(NFA_OFF_SCRATCH_BYTES, 0, get(mod, nfaPtrLocal)),
                                ),
                                get(mod, workNfaLocal),
                            ),
                        ),
                        // Trigger one fast 8-byte i64.store visitedGen reset at the start of Match #2
                        mod.i32.store(NFA_OFF_CUR_GEN, 0, get(mod, workNfaLocal), c(mod, 0x70000001)),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
    ], binaryen.none);
}

/** Check if codepoint in `cpLocal` is an ASCII word character `[0-9A-Za-z_]`. */
function emitIsWordChar(mod: binaryen.Module, cpLocal: number): binaryen.ExpressionRef {
    const g = () => get(mod, cpLocal);
    return mod.i32.or(
        mod.i32.or(
            mod.i32.lt_u(mod.i32.sub(g(), c(mod, 48)), c(mod, 10)),
            mod.i32.lt_u(mod.i32.sub(mod.i32.or(g(), c(mod, 32)), c(mod, 97)), c(mod, 26)),
        ),
        mod.i32.eq(g(), c(mod, 95)),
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
// 1. UTF-8 Codepoint Decoding Helpers
// =============================================================================

/**
 * Compute a 128-bit ASCII bitset (`[4 x i32]`) for a static list of inclusive
 * codepoint ranges `[lo, hi]` (only codepoints `0..127` are recorded).
 */
function computeAsciiBitset(
    ranges: ReadonlyArray<readonly [number, number]>,
): readonly [number, number, number, number] {
    const words: [number, number, number, number] = [0, 0, 0, 0];
    for (const [lo, hi] of ranges) {
        const start = Math.max(lo, 0);
        const end = Math.min(hi, 127);
        for (let cp = start; cp <= end; cp++) {
            words[cp >> 5]! |= 1 << (cp & 31);
        }
    }
    return words;
}

/**
 * Emit inline per-position UTF-8 decoding at byte position `posLocal` (`0 <= pos < byteLen`).
 * Fast-path (`b0 < 0x80`): `outCp = b0`, `outStep = 1` (zero allocations).
 * Multi-byte (`b0 >= 0x80`): decodes 2/3/4-byte UTF-8 inline; invalid or truncated
 * sequences fall back safely to `outCp = 0xFFFD`, `outStep = 1`.
 */
function emitDecodeUtf8At(
    mod: binaryen.Module,
    inputBaseLocal: number,
    byteLenLocal: number,
    posLocal: number,
    outCpLocal: number,
    outStepLocal: number,
    b0Local: number,
    b1Local: number,
    b2Local: number,
    b3Local: number,
): binaryen.ExpressionRef {
    const loadB = (offExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load8_u(0, 0, mod.i32.add(get(mod, inputBaseLocal), offExpr));

    return mod.block(null, [
        set(mod, b0Local, loadB(get(mod, posLocal))),
        mod.if(
            mod.i32.lt_u(get(mod, b0Local), c(mod, 0x80)),
            mod.block(null, [
                set(mod, outCpLocal, get(mod, b0Local)),
                set(mod, outStepLocal, c(mod, 1)),
            ], binaryen.none),
            mod.block(null, [
                set(mod, outCpLocal, c(mod, 0xFFFD)),
                set(mod, outStepLocal, c(mod, 1)),
                mod.if(
                    mod.i32.and(
                        mod.i32.eq(mod.i32.and(get(mod, b0Local), c(mod, 0xE0)), c(mod, 0xC0)),
                        mod.i32.lt_s(mod.i32.add(get(mod, posLocal), c(mod, 1)), get(mod, byteLenLocal)),
                    ),
                    mod.block(null, [
                        set(mod, b1Local, loadB(mod.i32.add(get(mod, posLocal), c(mod, 1)))),
                        mod.if(
                            mod.i32.eq(mod.i32.and(get(mod, b1Local), c(mod, 0xC0)), c(mod, 0x80)),
                            mod.block(null, [
                                set(mod, outCpLocal, mod.i32.or(
                                    mod.i32.shl(mod.i32.and(get(mod, b0Local), c(mod, 0x1F)), c(mod, 6)),
                                    mod.i32.and(get(mod, b1Local), c(mod, 0x3F)),
                                )),
                                set(mod, outStepLocal, c(mod, 2)),
                            ], binaryen.none),
                        ),
                    ], binaryen.none),
                    mod.if(
                        mod.i32.and(
                            mod.i32.eq(mod.i32.and(get(mod, b0Local), c(mod, 0xF0)), c(mod, 0xE0)),
                            mod.i32.lt_s(mod.i32.add(get(mod, posLocal), c(mod, 2)), get(mod, byteLenLocal)),
                        ),
                        mod.block(null, [
                            set(mod, b1Local, loadB(mod.i32.add(get(mod, posLocal), c(mod, 1)))),
                            set(mod, b2Local, loadB(mod.i32.add(get(mod, posLocal), c(mod, 2)))),
                            mod.if(
                                mod.i32.and(
                                    mod.i32.eq(mod.i32.and(get(mod, b1Local), c(mod, 0xC0)), c(mod, 0x80)),
                                    mod.i32.eq(mod.i32.and(get(mod, b2Local), c(mod, 0xC0)), c(mod, 0x80)),
                                ),
                                mod.block(null, [
                                    set(mod, outCpLocal, mod.i32.or(
                                        mod.i32.or(
                                            mod.i32.shl(mod.i32.and(get(mod, b0Local), c(mod, 0x0F)), c(mod, 12)),
                                            mod.i32.shl(mod.i32.and(get(mod, b1Local), c(mod, 0x3F)), c(mod, 6)),
                                        ),
                                        mod.i32.and(get(mod, b2Local), c(mod, 0x3F)),
                                    )),
                                    set(mod, outStepLocal, c(mod, 3)),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                        mod.if(
                            mod.i32.and(
                                mod.i32.eq(mod.i32.and(get(mod, b0Local), c(mod, 0xF8)), c(mod, 0xF0)),
                                mod.i32.lt_s(mod.i32.add(get(mod, posLocal), c(mod, 3)), get(mod, byteLenLocal)),
                            ),
                            mod.block(null, [
                                set(mod, b1Local, loadB(mod.i32.add(get(mod, posLocal), c(mod, 1)))),
                                set(mod, b2Local, loadB(mod.i32.add(get(mod, posLocal), c(mod, 2)))),
                                set(mod, b3Local, loadB(mod.i32.add(get(mod, posLocal), c(mod, 3)))),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.eq(mod.i32.and(get(mod, b1Local), c(mod, 0xC0)), c(mod, 0x80)),
                                        mod.i32.and(
                                            mod.i32.eq(mod.i32.and(get(mod, b2Local), c(mod, 0xC0)), c(mod, 0x80)),
                                            mod.i32.eq(mod.i32.and(get(mod, b3Local), c(mod, 0xC0)), c(mod, 0x80)),
                                        ),
                                    ),
                                    mod.block(null, [
                                        set(mod, outCpLocal, mod.i32.or(
                                            mod.i32.or(
                                                mod.i32.shl(mod.i32.and(get(mod, b0Local), c(mod, 0x07)), c(mod, 18)),
                                                mod.i32.shl(mod.i32.and(get(mod, b1Local), c(mod, 0x3F)), c(mod, 12)),
                                            ),
                                            mod.i32.or(
                                                mod.i32.shl(mod.i32.and(get(mod, b2Local), c(mod, 0x3F)), c(mod, 6)),
                                                mod.i32.and(get(mod, b3Local), c(mod, 0x3F)),
                                            ),
                                        )),
                                        set(mod, outStepLocal, c(mod, 4)),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                    ),
                ),
            ], binaryen.none),
        ),
    ], binaryen.none);
}

interface DecodedUtf8 {
    expr: binaryen.ExpressionRef;
    cpBuf: number;
    cpLen: number;
    byteLen: number;
}

/**
 * Decode an Edict UTF-8 pattern string into `cpBuf[0..cpLen-1]` (Unicode codepoints).
 */
function emitDecodeUtf8(
    mod: binaryen.Module,
    L: LocalAlloc,
    lbl: LabelGen,
    strPtrLocal: number,
): DecodedUtf8 {
    const byteLen = L.i32();
    const cpBuf = L.i32();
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

    const bodyStmts: binaryen.ExpressionRef[] = [
        set(mod, byteLen, mod.i32.load(0, 0, get(mod, strPtrLocal))),
        mod.if(
            mod.i32.lt_s(get(mod, byteLen), c(mod, 0)),
            set(mod, byteLen, c(mod, 0)),
        ),
        set(mod, base, mod.i32.add(get(mod, strPtrLocal), c(mod, 4))),
        set(mod, cpBuf, mod.call("__alloc", [mod.i32.shl(mod.i32.add(get(mod, byteLen), c(mod, 1)), c(mod, 2))], binaryen.i32)),
        set(mod, cpLen, c(mod, 0)),
        set(mod, bi, c(mod, 0)),
        mod.block(doneLbl, [
            mod.loop(loopLbl, mod.block(null, [
                mod.br(doneLbl, mod.i32.ge_s(get(mod, bi), get(mod, byteLen))),
                emitDecodeUtf8At(mod, base, byteLen, bi, cp, adv, b0, b1, b2, b3),
                mod.i32.store(0, 0, mod.i32.add(get(mod, cpBuf), mod.i32.shl(get(mod, cpLen), c(mod, 2))), get(mod, cp)),
                set(mod, cpLen, mod.i32.add(get(mod, cpLen), c(mod, 1))),
                set(mod, bi, mod.i32.add(get(mod, bi), get(mod, adv))),
                mod.br(loopLbl),
            ], binaryen.none)),
        ], binaryen.none),
    ];

    return {
        expr: mod.block(null, bodyStmts, binaryen.none),
        cpBuf,
        cpLen,
        byteLen,
    };
}

// =============================================================================
// 2. Shared Internal Helper: `__regex_compile(patPtr: i32) -> i32`
// =============================================================================

/**
 * Generate the shared internal WASM helper `__regex_compile(patPtr: i32) -> i32`.
 * Compiles a UTF-8 regex pattern into a single contiguous, position-independent
 * heap NFA block (`[header][insts][clsPool][scratch]`) using only relative
 * offsets (zero absolute pointers), 128-bit ASCII bitsets + non-ASCII ranges
 * for character classes, and anchor/ASCII-literal prefix skip metadata.
 * Returns `0` on invalid syntax without trapping.
 * Zero host imports; calls only `__alloc`.
 */
export function generateRegexCompile(mod: binaryen.Module): void {
    emittedCompileMods.add(mod);
    const patPtr = 0;
    const L = new LocalAlloc(1);
    const lbl = new LabelGen("cmp");

    const patDec = emitDecodeUtf8(mod, L, lbl, patPtr);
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
    const doQuant = L.i32();
    const atomLen = L.i32();
    const finalEnd = L.i32();

    // Character-class pool locals (contiguous relative-offset pool)
    const clsPoolPtr = L.i32();
    const clsPoolLen = L.i32();
    const clsPoolCap = L.i32();
    const clsEntryOff = L.i32();
    const clsRangeCount = L.i32();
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

    // Output contiguous NFA block + prefix metadata locals
    const nfaPtr = L.i32();
    const numSlots = L.i32();
    const savesBytes = L.i32();
    const progBytes = L.i32();
    const clsOff = L.i32();
    const scratchOff = L.i32();
    const totalBytes = L.i32();
    const visitedGen = L.i32();
    const prefixKind = L.i32();
    const prefixData = L.i32();
    const prefixLitLen = L.i32();
    const prefixCiMask = L.i32();
    const prefixClsNeg = L.i32();
    const prefixHasCls = L.i32();
    const prefixMeta = L.i32();

    // Class-pool deduplication, jump-threading / compaction, and OP_ANY loop verification locals
    const dedupOff = L.i32();
    const dedupCnt = L.i32();
    const dedupWords = L.i32();
    const dedupEq = L.i32();
    const dedupW = L.i32();
    const pcMap = L.i32();
    const newProgLen = L.i32();
    const hops = L.i32();
    const jtTarget = L.i32();
    const hasAnyLoop = L.i32();
    const anyDfsBuf = L.i32();
    const anyDfsTop = L.i32();
    const anySafe = L.i32();
    const altW0 = L.i32();
    const altW1 = L.i32();
    const altW2 = L.i32();
    const altW3 = L.i32();
    const altSteps = L.i32();
    const altCount = L.i32();
    const altSawBos = L.i32();
    const featMask = L.i32();

    const loadPat = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load(0, 0, mod.i32.add(get(mod, patCpBuf), mod.i32.shl(idxExpr, c(mod, 2))));

    const insnAddr = (pcExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.add(get(mod, progPtr), mod.i32.shl(pcExpr, c(mod, 2)));

    const encodeInsn = (
        op: number,
        a1Expr: binaryen.ExpressionRef,
        a2Expr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef => {
        switch (op) {
            case OP_CHAR:
                return mod.i32.or(
                    mod.i32.shl(a1Expr, c(mod, 4)),
                    mod.i32.shl(a2Expr, c(mod, 3)),
                );
            case OP_ANY:
                return mod.i32.or(c(mod, OP_ANY), mod.i32.shl(a1Expr, c(mod, 3)));
            case OP_CLASS:
                return mod.i32.or(
                    c(mod, OP_CLASS),
                    mod.i32.or(
                        mod.i32.shl(a1Expr, c(mod, 4)),
                        mod.i32.shl(a2Expr, c(mod, 3)),
                    ),
                );
            case OP_SPLIT:
                return mod.i32.or(
                    c(mod, OP_SPLIT),
                    mod.i32.or(
                        mod.i32.shl(a1Expr, c(mod, 3)),
                        mod.i32.shl(a2Expr, c(mod, 17)),
                    ),
                );
            case OP_JMP:
                return mod.i32.or(c(mod, OP_JMP), mod.i32.shl(a1Expr, c(mod, 3)));
            case OP_SAVE:
                return mod.i32.or(c(mod, OP_SAVE), mod.i32.shl(a1Expr, c(mod, 3)));
            case OP_ASSERT:
                return mod.i32.or(c(mod, OP_ASSERT), mod.i32.shl(a1Expr, c(mod, 3)));
            default:
                return c(mod, OP_MATCH);
        }
    };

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
                        set(mod, tmpPtr, mod.call("__alloc", [mod.i32.shl(get(mod, tmpCap), c(mod, 2))], binaryen.i32)),
                        mod.if(
                            mod.i32.gt_s(get(mod, progLen), c(mod, 0)),
                            mod.mem.copy(get(mod, tmpPtr), get(mod, progPtr), mod.i32.shl(get(mod, progLen), c(mod, 2))),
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
        op: number,
        a1Expr: binaryen.ExpressionRef,
        a2Expr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.i32.store(0, 0, insnAddr(pcExpr), encodeInsn(op, a1Expr, a2Expr));

    const emitPushInsn = (
        op: number,
        a1Expr: binaryen.ExpressionRef,
        a2Expr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            emitEnsureProg(mod.i32.add(get(mod, progLen), c(mod, 1))),
            mod.if(
                get(mod, valid),
                mod.block(null, [
                    emitWriteInsn(get(mod, progLen), op, a1Expr, a2Expr),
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
                            set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                            set(mod, opTmp, mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK))),
                            mod.if(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                                mod.block(null, [
                                    set(mod, tmpB, mod.i32.shr_s(get(mod, tmpD), c(mod, 3))),
                                    mod.if(
                                        mod.i32.ge_s(get(mod, tmpB), c(mod, 0)),
                                        set(mod, tmpD, encodeInsn(OP_JMP, mod.i32.add(get(mod, tmpB), c(mod, 1)), c(mod, 0))),
                                    ),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                    mod.block(null, [
                                        set(mod, tmpB, mod.i32.add(mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 3)), c(mod, SPLIT_TARGET_MASK)), c(mod, 1))),
                                        set(mod, tmpC, mod.i32.add(mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 17)), c(mod, SPLIT_TARGET_MASK)), c(mod, 1))),
                                        set(mod, tmpD, encodeInsn(OP_SPLIT, get(mod, tmpB), get(mod, tmpC))),
                                    ], binaryen.none),
                                ),
                            ),
                            mod.i32.store(0, 0, insnAddr(mod.i32.add(get(mod, k), c(mod, 1))), get(mod, tmpD)),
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
                            set(mod, tmpD, mod.i32.load(0, 0, insnAddr(mod.i32.add(get(mod, srcStartLocal), get(mod, k))))),
                            set(mod, opTmp, mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK))),
                            mod.if(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                                mod.block(null, [
                                    set(mod, tmpB, mod.i32.shr_s(get(mod, tmpD), c(mod, 3))),
                                    mod.if(
                                        mod.i32.ge_s(get(mod, tmpB), c(mod, 0)),
                                        set(mod, tmpD, encodeInsn(OP_JMP, mod.i32.add(get(mod, tmpB), get(mod, tmpE)), c(mod, 0))),
                                    ),
                                ], binaryen.none),
                                mod.if(
                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                    mod.block(null, [
                                        set(mod, tmpB, mod.i32.add(mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 3)), c(mod, SPLIT_TARGET_MASK)), get(mod, tmpE))),
                                        set(mod, tmpC, mod.i32.add(mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 17)), c(mod, SPLIT_TARGET_MASK)), get(mod, tmpE))),
                                        set(mod, tmpD, encodeInsn(OP_SPLIT, get(mod, tmpB), get(mod, tmpC))),
                                    ], binaryen.none),
                                ),
                            ),
                            mod.i32.store(0, 0, insnAddr(get(mod, progLen)), get(mod, tmpD)),
                            set(mod, progLen, mod.i32.add(get(mod, progLen), c(mod, 1))),
                            set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                            mod.br(cLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const emitEnsureClsPool = (needExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => {
        const cpDone = lbl.next("cp_done");
        const cpLp = lbl.next("cp_lp");
        return mod.block(null, [
            set(mod, tmpA, needExpr),
            mod.if(
                mod.i32.gt_s(get(mod, tmpA), get(mod, clsPoolCap)),
                mod.block(null, [
                    set(mod, tmpCap, mod.if(
                        mod.i32.le_s(get(mod, clsPoolCap), c(mod, 0)),
                        c(mod, 64),
                        get(mod, clsPoolCap),
                    )),
                    mod.block(cpDone, [
                        mod.loop(cpLp, mod.block(null, [
                            mod.br(cpDone, mod.i32.ge_s(get(mod, tmpCap), get(mod, tmpA))),
                            set(mod, tmpCap, mod.i32.shl(get(mod, tmpCap), c(mod, 1))),
                            mod.br(cpLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, tmpPtr, mod.call("__alloc", [get(mod, tmpCap)], binaryen.i32)),
                    mod.if(
                        mod.i32.gt_s(get(mod, clsPoolLen), c(mod, 0)),
                        mod.mem.copy(get(mod, tmpPtr), get(mod, clsPoolPtr), get(mod, clsPoolLen)),
                    ),
                    set(mod, clsPoolPtr, get(mod, tmpPtr)),
                    set(mod, clsPoolCap, get(mod, tmpCap)),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    const emitSetAsciiBit = (cpExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, tmpB, cpExpr),
            set(
                mod,
                tmpPtr,
                mod.i32.add(
                    mod.i32.add(get(mod, clsPoolPtr), get(mod, clsEntryOff)),
                    mod.i32.shl(mod.i32.shr_u(get(mod, tmpB), c(mod, 5)), c(mod, 2)),
                ),
            ),
            mod.i32.store(
                0, 0,
                get(mod, tmpPtr),
                mod.i32.or(
                    mod.i32.load(0, 0, get(mod, tmpPtr)),
                    mod.i32.shl(c(mod, 1), mod.i32.and(get(mod, tmpB), c(mod, 31))),
                ),
            ),
        ], binaryen.none);

    const emitAppendClassRange = (loExpr: binaryen.ExpressionRef, hiExpr: binaryen.ExpressionRef): binaryen.ExpressionRef => {
        const abDone = lbl.next("ab_done");
        const abLp = lbl.next("ab_lp");
        return mod.block(null, [
            set(mod, tmpD, loExpr),
            set(mod, tmpE, hiExpr),
            // Record ASCII portion [lo, min(hi, 127)] into the 128-bit ASCII bitset (pre-folding FLAG_I)
            mod.if(
                mod.i32.lt_s(get(mod, tmpD), c(mod, 128)),
                mod.block(null, [
                    set(mod, tmpF, mod.if(mod.i32.lt_s(get(mod, tmpE), c(mod, 127)), get(mod, tmpE), c(mod, 127))),
                    set(mod, k, mod.if(mod.i32.lt_s(get(mod, tmpD), c(mod, 0)), c(mod, 0), get(mod, tmpD))),
                    mod.block(abDone, [
                        mod.loop(abLp, mod.block(null, [
                            mod.br(abDone, mod.i32.gt_s(get(mod, k), get(mod, tmpF))),
                            emitSetAsciiBit(get(mod, k)),
                            mod.if(
                                mod.i32.and(get(mod, flags), c(mod, FLAG_I)),
                                mod.if(
                                    mod.i32.and(mod.i32.ge_s(get(mod, k), c(mod, 65)), mod.i32.le_s(get(mod, k), c(mod, 90))),
                                    emitSetAsciiBit(mod.i32.add(get(mod, k), c(mod, 32))),
                                    mod.if(
                                        mod.i32.and(mod.i32.ge_s(get(mod, k), c(mod, 97)), mod.i32.le_s(get(mod, k), c(mod, 122))),
                                        emitSetAsciiBit(mod.i32.sub(get(mod, k), c(mod, 32))),
                                    ),
                                ),
                            ),
                            set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                            mod.br(abLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
            // Append non-ASCII portion [max(lo, 128), hi] to the class's range tail
            mod.if(
                mod.i32.ge_s(get(mod, tmpE), c(mod, 128)),
                mod.block(null, [
                    mod.if(mod.i32.lt_s(get(mod, tmpD), c(mod, 128)), set(mod, tmpD, c(mod, 128))),
                    emitEnsureClsPool(mod.i32.add(get(mod, clsPoolLen), c(mod, 8))),
                    set(mod, tmpPtr, mod.i32.add(get(mod, clsPoolPtr), get(mod, clsPoolLen))),
                    mod.i32.store(0, 0, get(mod, tmpPtr), get(mod, tmpD)),
                    mod.i32.store(4, 0, get(mod, tmpPtr), get(mod, tmpE)),
                    set(mod, clsPoolLen, mod.i32.add(get(mod, clsPoolLen), c(mod, 8))),
                    set(mod, clsRangeCount, mod.i32.add(get(mod, clsRangeCount), c(mod, 1))),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    // Deduplicate the just-appended class entry at `clsEntryOff` (with `clsRangeCount`)
    // against all prior entries in `clsPoolPtr[0..clsEntryOff)`. On an exact word-for-word
    // match, rewinds `clsPoolLen` and redirects `clsEntryOff` to the existing entry.
    const emitDedupCurrentClass = (): binaryen.ExpressionRef => {
        const ddDone = lbl.next("dd_done");
        const ddLp = lbl.next("dd_lp");
        const cwDone = lbl.next("cw_done");
        const cwLp = lbl.next("cw_lp");
        return mod.block(null, [
            set(mod, dedupOff, c(mod, 0)),
            mod.block(ddDone, [
                mod.loop(ddLp, mod.block(null, [
                    mod.br(ddDone, mod.i32.ge_s(get(mod, dedupOff), get(mod, clsEntryOff))),
                    set(mod, dedupCnt, mod.i32.load(16, 0, mod.i32.add(get(mod, clsPoolPtr), get(mod, dedupOff)))),
                    mod.if(
                        mod.i32.eq(get(mod, dedupCnt), get(mod, clsRangeCount)),
                        mod.block(null, [
                            set(mod, dedupWords, mod.i32.add(c(mod, 5), mod.i32.shl(get(mod, dedupCnt), c(mod, 1)))),
                            set(mod, dedupEq, c(mod, 1)),
                            set(mod, dedupW, c(mod, 0)),
                            mod.block(cwDone, [
                                mod.loop(cwLp, mod.block(null, [
                                    mod.br(cwDone, mod.i32.ge_s(get(mod, dedupW), get(mod, dedupWords))),
                                    mod.if(
                                        mod.i32.ne(
                                            mod.i32.load(
                                                0, 0,
                                                mod.i32.add(mod.i32.add(get(mod, clsPoolPtr), get(mod, dedupOff)), mod.i32.shl(get(mod, dedupW), c(mod, 2))),
                                            ),
                                            mod.i32.load(
                                                0, 0,
                                                mod.i32.add(mod.i32.add(get(mod, clsPoolPtr), get(mod, clsEntryOff)), mod.i32.shl(get(mod, dedupW), c(mod, 2))),
                                            ),
                                        ),
                                        mod.block(null, [
                                            set(mod, dedupEq, c(mod, 0)),
                                            mod.br(cwDone),
                                        ], binaryen.none),
                                    ),
                                    set(mod, dedupW, mod.i32.add(get(mod, dedupW), c(mod, 1))),
                                    mod.br(cwLp),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.if(
                                get(mod, dedupEq),
                                mod.block(null, [
                                    set(mod, clsPoolLen, get(mod, clsEntryOff)),
                                    set(mod, clsEntryOff, get(mod, dedupOff)),
                                    mod.br(ddDone),
                                ], binaryen.none),
                            ),
                        ], binaryen.none),
                    ),
                    set(mod, dedupOff, mod.i32.add(get(mod, dedupOff), mod.i32.add(c(mod, CLS_HEADER_BYTES), mod.i32.shl(get(mod, dedupCnt), c(mod, 3))))),
                    mod.br(ddLp),
                ], binaryen.none)),
            ], binaryen.none),
        ], binaryen.none);
    };

    const emitStaticClass = (
        ranges: ReadonlyArray<readonly [number, number]>,
        negated: number,
    ): binaryen.ExpressionRef => {
        const [w0, w1, w2, w3] = computeAsciiBitset(ranges);
        return mod.block(null, [
            set(mod, clsEntryOff, get(mod, clsPoolLen)),
            set(mod, clsRangeCount, c(mod, 0)),
            emitEnsureClsPool(mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
            set(mod, tmpPtr, mod.i32.add(get(mod, clsPoolPtr), get(mod, clsEntryOff))),
            mod.i32.store(0, 0, get(mod, tmpPtr), c(mod, w0)),
            mod.i32.store(4, 0, get(mod, tmpPtr), c(mod, w1)),
            mod.i32.store(8, 0, get(mod, tmpPtr), c(mod, w2)),
            mod.i32.store(12, 0, get(mod, tmpPtr), c(mod, w3)),
            mod.i32.store(16, 0, get(mod, tmpPtr), c(mod, 0)),
            set(mod, clsPoolLen, mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
            emitDedupCurrentClass(),
            set(mod, lastAtomStart, get(mod, progLen)),
            emitPushInsn(OP_CLASS, get(mod, clsEntryOff), c(mod, negated)),
            set(mod, hasLastAtom, c(mod, 1)),
        ], binaryen.none);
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
            set(mod, clsEntryOff, get(mod, clsPoolLen)),
            set(mod, clsRangeCount, c(mod, 0)),
            emitEnsureClsPool(mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
            set(mod, tmpPtr, mod.i32.add(get(mod, clsPoolPtr), get(mod, clsEntryOff))),
            mod.i32.store(0, 0, get(mod, tmpPtr), c(mod, 0)),
            mod.i32.store(4, 0, get(mod, tmpPtr), c(mod, 0)),
            mod.i32.store(8, 0, get(mod, tmpPtr), c(mod, 0)),
            mod.i32.store(12, 0, get(mod, tmpPtr), c(mod, 0)),
            mod.i32.store(16, 0, get(mod, tmpPtr), c(mod, 0)),
            set(mod, clsPoolLen, mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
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
                        mod.i32.store(16, 0, mod.i32.add(get(mod, clsPoolPtr), get(mod, clsEntryOff)), get(mod, clsRangeCount)),
                        emitDedupCurrentClass(),
                        set(mod, lastAtomStart, get(mod, progLen)),
                        emitPushInsn(OP_CLASS, get(mod, clsEntryOff), get(mod, clsNeg)),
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
                        mod.if(
                            mod.i32.eq(get(mod, atomLen), c(mod, 1)),
                            mod.block(null, [
                                set(mod, tmpD, mod.i32.load(0, 0, insnAddr(mod.i32.add(get(mod, lastAtomStart), c(mod, 1))))),
                                mod.if(
                                    mod.i32.eq(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_ANY)),
                                    mod.block(null, [
                                        mod.i32.store(
                                            0, 0,
                                            insnAddr(mod.i32.add(get(mod, lastAtomStart), c(mod, 1))),
                                            mod.i32.or(get(mod, tmpD), c(mod, ANY_FLAG_LOOP)),
                                        ),
                                        set(mod, hasAnyLoop, c(mod, 1)),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                        set(mod, tmpF, mod.i32.add(get(mod, progLen), c(mod, 1))),
                        emitWriteInsn(
                            get(mod, lastAtomStart),
                            OP_SPLIT,
                            mod.if(get(mod, qLazy), get(mod, tmpF), mod.i32.add(get(mod, lastAtomStart), c(mod, 1))),
                            mod.if(get(mod, qLazy), mod.i32.add(get(mod, lastAtomStart), c(mod, 1)), get(mod, tmpF)),
                        ),
                        emitPushInsn(OP_JMP, get(mod, lastAtomStart), c(mod, 0)),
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
                                                    OP_SPLIT,
                                                    mod.if(get(mod, qLazy), get(mod, finalEnd), mod.i32.add(get(mod, lastAtomStart), c(mod, 1))),
                                                    mod.if(get(mod, qLazy), mod.i32.add(get(mod, lastAtomStart), c(mod, 1)), get(mod, finalEnd)),
                                                ),
                                                set(mod, savedPos, mod.i32.add(get(mod, lastAtomStart), c(mod, 1))),
                                                set(mod, reqIdx, c(mod, 1)),
                                                mod.block(zOptDone, [
                                                    mod.loop(zOptLp, mod.block(null, [
                                                        mod.br(zOptDone, mod.i32.eqz(get(mod, valid))),
                                                        mod.br(zOptDone, mod.i32.ge_s(get(mod, reqIdx), get(mod, qMax))),
                                                        emitPushInsn(
                                                            OP_SPLIT,
                                                            mod.if(get(mod, qLazy), get(mod, finalEnd), mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                            mod.if(get(mod, qLazy), mod.i32.add(get(mod, progLen), c(mod, 1)), get(mod, finalEnd)),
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
                                        mod.i32.add(mod.i32.mul(get(mod, qMin), get(mod, atomLen)), c(mod, 3)),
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
                                                    mod.if(
                                                        mod.i32.and(
                                                            mod.i32.eq(get(mod, atomLen), c(mod, 1)),
                                                            mod.i32.eq(
                                                                mod.i32.and(mod.i32.load(0, 0, insnAddr(get(mod, savedPos))), c(mod, INSN_OP_MASK)),
                                                                c(mod, OP_ANY),
                                                            ),
                                                        ),
                                                        // Emit `..*` / `..*?` tail so every ANY_FLAG_LOOP OP_ANY is behind its own OP_SPLIT
                                                        mod.block(null, [
                                                            set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, savedPos)))),
                                                            set(mod, savedPos, get(mod, progLen)),
                                                            emitPushInsn(
                                                                OP_SPLIT,
                                                                mod.if(get(mod, qLazy), mod.i32.add(get(mod, savedPos), c(mod, 3)), mod.i32.add(get(mod, savedPos), c(mod, 1))),
                                                                mod.if(get(mod, qLazy), mod.i32.add(get(mod, savedPos), c(mod, 1)), mod.i32.add(get(mod, savedPos), c(mod, 3))),
                                                            ),
                                                            emitEnsureProg(mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                            mod.if(
                                                                get(mod, valid),
                                                                mod.block(null, [
                                                                    mod.i32.store(
                                                                        0, 0,
                                                                        insnAddr(get(mod, progLen)),
                                                                        mod.i32.or(get(mod, tmpD), c(mod, ANY_FLAG_LOOP)),
                                                                    ),
                                                                    set(mod, progLen, mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                                    set(mod, hasAnyLoop, c(mod, 1)),
                                                                ], binaryen.none),
                                                            ),
                                                            emitPushInsn(OP_JMP, get(mod, savedPos), c(mod, 0)),
                                                        ], binaryen.none),
                                                        emitPushInsn(
                                                            OP_SPLIT,
                                                            mod.if(get(mod, qLazy), mod.i32.add(get(mod, progLen), c(mod, 1)), get(mod, savedPos)),
                                                            mod.if(get(mod, qLazy), get(mod, savedPos), mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                        ),
                                                    ),
                                                ], binaryen.none),
                                                mod.block(null, [
                                                    set(mod, reqIdx, get(mod, qMin)),
                                                    mod.block(optDone, [
                                                        mod.loop(optLp, mod.block(null, [
                                                            mod.br(optDone, mod.i32.eqz(get(mod, valid))),
                                                            mod.br(optDone, mod.i32.ge_s(get(mod, reqIdx), get(mod, qMax))),
                                                            emitPushInsn(
                                                                OP_SPLIT,
                                                                mod.if(get(mod, qLazy), get(mod, finalEnd), mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                                mod.if(get(mod, qLazy), mod.i32.add(get(mod, progLen), c(mod, 1)), get(mod, finalEnd)),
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
                    set(mod, tmpC, mod.i32.shr_s(mod.i32.load(0, 0, get(mod, tmpPtr)), c(mod, 3))),
                    mod.i32.store(0, 0, get(mod, tmpPtr), encodeInsn(OP_JMP, get(mod, tmpB), c(mod, 0))),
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
                            emitPushInsn(OP_SAVE, mod.i32.shl(get(mod, tmpE), c(mod, 1)), c(mod, 0)),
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
                    set(mod, doQuant, c(mod, 1)),
                ),
                mod.block(null, [
                    set(mod, patPos, get(mod, savedPos)),
                    set(mod, lastAtomStart, get(mod, progLen)),
                    emitPushInsn(OP_CHAR, c(mod, 123), c(mod, 0)),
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
                    OP_CHAR,
                    cpExpr,
                    respectCi ? mod.i32.and(get(mod, flags), c(mod, FLAG_I)) : c(mod, 0),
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
                    emitPushInsn(OP_ASSERT, c(mod, ASSERT_WORD_BOUND), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, esc), c(mod, 66)), mod.block(null, [ // \B
                    emitPushInsn(OP_ASSERT, c(mod, ASSERT_NON_WORD_BOUND), c(mod, 0)),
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
                set(mod, doQuant, c(mod, 1)),
            ], binaryen.none),
        );

    // Helper: follow OP_JMP chains in `targetLocal` (bounded by 64 hops for cycle safety)
    const emitFollowJmpChain = (targetLocal: number): binaryen.ExpressionRef => {
        const fjDone = lbl.next("fj_done");
        const fjLp = lbl.next("fj_lp");
        return mod.block(null, [
            set(mod, hops, c(mod, 0)),
            mod.block(fjDone, [
                mod.loop(fjLp, mod.block(null, [
                    mod.br(fjDone, mod.i32.ge_s(get(mod, hops), c(mod, 64))),
                    mod.br(fjDone, mod.i32.or(mod.i32.lt_s(get(mod, targetLocal), c(mod, 0)), mod.i32.ge_s(get(mod, targetLocal), get(mod, progLen)))),
                    set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, targetLocal)))),
                    mod.br(fjDone, mod.i32.ne(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_JMP))),
                    set(mod, tmpE, mod.i32.shr_s(get(mod, tmpD), c(mod, 3))),
                    mod.br(fjDone, mod.i32.or(
                        mod.i32.eq(get(mod, tmpE), get(mod, targetLocal)),
                        mod.i32.or(mod.i32.lt_s(get(mod, tmpE), c(mod, 0)), mod.i32.ge_s(get(mod, tmpE), get(mod, progLen))),
                    )),
                    set(mod, targetLocal, get(mod, tmpE)),
                    set(mod, hops, mod.i32.add(get(mod, hops), c(mod, 1))),
                    mod.br(fjLp),
                ], binaryen.none)),
            ], binaryen.none),
        ], binaryen.none);
    };

    // Helper: extract up to 4 mandatory UTF-8 literal bytes (ASCII with per-byte CI mask,
    // or exact 2/3/4-byte UTF-8 encodings for non-ASCII codepoints != U+FFFD) OR a mandatory
    // leading OP_CLASS starting at `pcLocal` (skipping OP_SAVE, and skipping leading
    // OP_ASSERT(WORD_BOUND | NON_WORD_BOUND) while `prefixLitLen === 0`).
    const emitExtractPrefixAtom = (pcLocal: number): binaryen.ExpressionRef => {
        const exDone = lbl.next("px_done");
        const exLp = lbl.next("px_lp");
        const skipDone = lbl.next("ps_done");
        const skipLp = lbl.next("ps_lp");
        return mod.block(exDone, [
            mod.loop(exLp, mod.block(null, [
                mod.br(exDone, mod.i32.ge_s(get(mod, prefixLitLen), c(mod, 4))),
                mod.block(skipDone, [
                    mod.loop(skipLp, mod.block(null, [
                        mod.br(skipDone, mod.i32.ge_s(get(mod, pcLocal), get(mod, progLen))),
                        set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, pcLocal)))),
                        mod.br(
                            skipDone,
                            mod.i32.eqz(
                                mod.i32.or(
                                    mod.i32.eq(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_SAVE)),
                                    mod.i32.and(
                                        mod.i32.eqz(get(mod, prefixLitLen)),
                                        mod.i32.or(
                                            mod.i32.eq(get(mod, tmpD), c(mod, INSN_WORD_BOUND)),
                                            mod.i32.eq(get(mod, tmpD), c(mod, INSN_NON_WORD_BOUND)),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                        set(mod, pcLocal, mod.i32.add(get(mod, pcLocal), c(mod, 1))),
                        mod.br(skipLp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.br(exDone, mod.i32.ge_s(get(mod, pcLocal), get(mod, progLen))),
                set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, pcLocal)))),
                set(mod, opTmp, mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK))),
                mod.if(
                    mod.i32.eq(get(mod, opTmp), c(mod, OP_CHAR)),
                    mod.block(null, [
                        set(mod, tmpA, mod.i32.shr_u(get(mod, tmpD), c(mod, 4))), // cp
                        set(mod, tmpB, mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 3)), c(mod, 1))), // ci
                        // Bail on invalid codepoints or U+FFFD (invalid UTF-8 bytes decode to U+FFFD without matching EF BF BD)
                        mod.br(
                            exDone,
                            mod.i32.or(
                                mod.i32.or(mod.i32.lt_s(get(mod, tmpA), c(mod, 0)), mod.i32.gt_s(get(mod, tmpA), c(mod, 0x10FFFF))),
                                mod.i32.eq(get(mod, tmpA), c(mod, 0xFFFD)),
                            ),
                        ),
                        // Encode cp into little-endian UTF-8 bytes in tmpC (count in tmpE: 1..4)
                        mod.if(
                            mod.i32.lt_s(get(mod, tmpA), c(mod, 128)),
                            mod.block(null, [
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.ne(get(mod, tmpB), c(mod, 0)),
                                        mod.i32.or(
                                            mod.i32.and(mod.i32.ge_s(get(mod, tmpA), c(mod, 65)), mod.i32.le_s(get(mod, tmpA), c(mod, 90))),
                                            mod.i32.and(mod.i32.ge_s(get(mod, tmpA), c(mod, 97)), mod.i32.le_s(get(mod, tmpA), c(mod, 122))),
                                        ),
                                    ),
                                    mod.block(null, [
                                        set(mod, tmpA, mod.i32.or(get(mod, tmpA), c(mod, 32))),
                                        set(mod, prefixCiMask, mod.i32.or(get(mod, prefixCiMask), mod.i32.shl(c(mod, 1), get(mod, prefixLitLen)))),
                                    ], binaryen.none),
                                ),
                                set(mod, tmpC, get(mod, tmpA)),
                                set(mod, tmpE, c(mod, 1)),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.lt_s(get(mod, tmpA), c(mod, 0x800)),
                            mod.block(null, [
                                set(
                                    mod,
                                    tmpC,
                                    mod.i32.or(
                                        mod.i32.or(c(mod, 0xC0), mod.i32.shr_u(get(mod, tmpA), c(mod, 6))),
                                        mod.i32.shl(mod.i32.or(c(mod, 0x80), mod.i32.and(get(mod, tmpA), c(mod, 0x3F))), c(mod, 8)),
                                    ),
                                ),
                                set(mod, tmpE, c(mod, 2)),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.lt_s(get(mod, tmpA), c(mod, 0x10000)),
                            mod.block(null, [
                                set(
                                    mod,
                                    tmpC,
                                    mod.i32.or(
                                        mod.i32.or(
                                            mod.i32.or(c(mod, 0xE0), mod.i32.shr_u(get(mod, tmpA), c(mod, 12))),
                                            mod.i32.shl(mod.i32.or(c(mod, 0x80), mod.i32.and(mod.i32.shr_u(get(mod, tmpA), c(mod, 6)), c(mod, 0x3F))), c(mod, 8)),
                                        ),
                                        mod.i32.shl(mod.i32.or(c(mod, 0x80), mod.i32.and(get(mod, tmpA), c(mod, 0x3F))), c(mod, 16)),
                                    ),
                                ),
                                set(mod, tmpE, c(mod, 3)),
                            ], binaryen.none),
                            mod.block(null, [
                                set(
                                    mod,
                                    tmpC,
                                    mod.i32.or(
                                        mod.i32.or(
                                            mod.i32.or(c(mod, 0xF0), mod.i32.shr_u(get(mod, tmpA), c(mod, 18))),
                                            mod.i32.shl(mod.i32.or(c(mod, 0x80), mod.i32.and(mod.i32.shr_u(get(mod, tmpA), c(mod, 12)), c(mod, 0x3F))), c(mod, 8)),
                                        ),
                                        mod.i32.or(
                                            mod.i32.shl(mod.i32.or(c(mod, 0x80), mod.i32.and(mod.i32.shr_u(get(mod, tmpA), c(mod, 6)), c(mod, 0x3F))), c(mod, 16)),
                                            mod.i32.shl(mod.i32.or(c(mod, 0x80), mod.i32.and(get(mod, tmpA), c(mod, 0x3F))), c(mod, 24)),
                                        ),
                                    ),
                                ),
                                set(mod, tmpE, c(mod, 4)),
                            ], binaryen.none),
                        ))),
                        set(
                            mod,
                            prefixData,
                            mod.i32.or(get(mod, prefixData), mod.i32.shl(get(mod, tmpC), mod.i32.shl(get(mod, prefixLitLen), c(mod, 3)))),
                        ),
                        set(mod, prefixLitLen, mod.i32.add(get(mod, prefixLitLen), get(mod, tmpE))),
                        mod.if(mod.i32.gt_s(get(mod, prefixLitLen), c(mod, 4)), set(mod, prefixLitLen, c(mod, 4))),
                        set(mod, pcLocal, mod.i32.add(get(mod, pcLocal), c(mod, 1))),
                        mod.br(exLp),
                    ], binaryen.none),
                    mod.block(null, [
                        mod.if(
                            mod.i32.and(mod.i32.eq(get(mod, opTmp), c(mod, OP_CLASS)), mod.i32.eqz(get(mod, prefixLitLen))),
                            mod.block(null, [
                                set(mod, prefixData, mod.i32.shr_u(get(mod, tmpD), c(mod, 4))), // clsEntryOff
                                set(mod, prefixClsNeg, mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 3)), c(mod, 1))),
                                set(mod, prefixHasCls, c(mod, 1)),
                            ], binaryen.none),
                        ),
                        mod.br(exDone),
                    ], binaryen.none),
                ),
            ], binaryen.none)),
        ], binaryen.none);
    };

    const emitAnyPushDfs = (pcExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, tmpPtr, pcExpr),
            mod.if(
                mod.i32.and(
                    mod.i32.and(mod.i32.ge_s(get(mod, tmpPtr), c(mod, 0)), mod.i32.lt_s(get(mod, tmpPtr), get(mod, progLen))),
                    mod.i32.ne(
                        mod.i32.load(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(get(mod, tmpPtr), c(mod, 2)))),
                        get(mod, tmpF),
                    ),
                ),
                mod.block(null, [
                    mod.i32.store(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(get(mod, tmpPtr), c(mod, 2))), get(mod, tmpF)),
                    mod.i32.store(0, 0, mod.i32.add(get(mod, anyDfsBuf), mod.i32.shl(get(mod, anyDfsTop), c(mod, 2))), get(mod, tmpPtr)),
                    set(mod, anyDfsTop, mod.i32.add(get(mod, anyDfsTop), c(mod, 1))),
                ], binaryen.none),
            ),
        ], binaryen.none);

    const mainDone = lbl.next("cmp_done");
    const mainLp = lbl.next("cmp_lp");
    const jtDone = lbl.next("jt_done");
    const jtLp = lbl.next("jt_lp");
    const cpDone = lbl.next("dc_done");
    const cpLp = lbl.next("dc_lp");
    const rmDone = lbl.next("rm_done");
    const rmLp = lbl.next("rm_lp");
    const avZDone = lbl.next("avz_done");
    const avZLp = lbl.next("avz_lp");
    const avDone = lbl.next("av_done");
    const avLp = lbl.next("av_lp");
    const avDfsDone = lbl.next("avd_done");
    const avDfsLp = lbl.next("avd_lp");
    const pSkipDone = lbl.next("psk_done");
    const pSkipLp = lbl.next("psk_lp");
    const altDfsDone = lbl.next("alt_done");
    const altDfsLp = lbl.next("alt_lp");
    const gpSpcDone = lbl.next("gpspc_done");
    const gpSpcLp = lbl.next("gpspc_lp");
    const gpDfsDone = lbl.next("gpd_done");
    const gpDfsLp = lbl.next("gpd_lp");
    const bfLitDone = lbl.next("bfl_done");
    const bfLitLp = lbl.next("bfl_lp");
    const ufLitDone = lbl.next("ufl_done");
    const ufLitLp = lbl.next("ufl_lp");
    const zDone = lbl.next("vz_done");
    const zLp = lbl.next("vz_lp");

    const emitSetAltBit = (cpLocal: number): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.lt_u(get(mod, cpLocal), c(mod, 64)),
            mod.if(
                mod.i32.lt_u(get(mod, cpLocal), c(mod, 32)),
                set(mod, altW0, mod.i32.or(get(mod, altW0), mod.i32.shl(c(mod, 1), get(mod, cpLocal)))),
                set(mod, altW1, mod.i32.or(get(mod, altW1), mod.i32.shl(c(mod, 1), mod.i32.sub(get(mod, cpLocal), c(mod, 32))))),
            ),
            mod.if(
                mod.i32.lt_u(get(mod, cpLocal), c(mod, 96)),
                set(mod, altW2, mod.i32.or(get(mod, altW2), mod.i32.shl(c(mod, 1), mod.i32.sub(get(mod, cpLocal), c(mod, 64))))),
                set(mod, altW3, mod.i32.or(get(mod, altW3), mod.i32.shl(c(mod, 1), mod.i32.sub(get(mod, cpLocal), c(mod, 96))))),
            ),
        );

    const emitAltPushDfs = (pcExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, tmpPtr, pcExpr),
            mod.if(
                mod.i32.or(mod.i32.lt_s(get(mod, tmpPtr), c(mod, 0)), mod.i32.ge_s(get(mod, tmpPtr), get(mod, progLen))),
                set(mod, anySafe, c(mod, 0)),
                mod.if(
                    mod.i32.ne(
                        mod.i32.load(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(get(mod, tmpPtr), c(mod, 2)))),
                        get(mod, tmpF),
                    ),
                    mod.if(
                        mod.i32.ge_s(get(mod, anyDfsTop), c(mod, 64)),
                        set(mod, anySafe, c(mod, 0)),
                        mod.block(null, [
                            mod.i32.store(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(get(mod, tmpPtr), c(mod, 2))), get(mod, tmpF)),
                            mod.i32.store(0, 0, mod.i32.add(get(mod, anyDfsBuf), mod.i32.shl(get(mod, anyDfsTop), c(mod, 2))), get(mod, tmpPtr)),
                            set(mod, anyDfsTop, mod.i32.add(get(mod, anyDfsTop), c(mod, 1))),
                        ], binaryen.none),
                    ),
                ),
            ),
        ], binaryen.none);

    const body = mod.block(null, [
        set(mod, nfaPtr, c(mod, 0)),
        patDec.expr,
        set(mod, valid, c(mod, 1)),
        set(mod, progCap, c(mod, 32)),
        set(mod, progPtr, mod.call("__alloc", [c(mod, 32 * 4)], binaryen.i32)),
        set(mod, progLen, c(mod, 0)),
        set(mod, numCaps, c(mod, 1)),
        set(mod, flags, c(mod, 0)),
        set(mod, hasAnyLoop, c(mod, 0)),
        set(mod, featMask, c(mod, 0)),
        set(mod, anyDfsBuf, c(mod, 0)),
        set(mod, clsPoolPtr, c(mod, 0)),
        set(mod, clsPoolLen, c(mod, 0)),
        set(mod, clsPoolCap, c(mod, 0)),
        // Group stack depth can never exceed min(MAX_GROUP_DEPTH, patLen + 1)
        set(mod, tmpA, mod.i32.add(get(mod, patLen), c(mod, 1))),
        mod.if(mod.i32.gt_s(get(mod, tmpA), c(mod, MAX_GROUP_DEPTH)), set(mod, tmpA, c(mod, MAX_GROUP_DEPTH))),
        set(mod, grpStack, mod.call("__alloc", [mod.i32.mul(get(mod, tmpA), c(mod, 24))], binaryen.i32)),
        set(mod, grpDepth, c(mod, 0)),
        set(mod, lastAtomStart, c(mod, 0)),
        set(mod, hasLastAtom, c(mod, 0)),
        set(mod, patPos, c(mod, 0)),

        emitPushInsn(OP_SAVE, c(mod, 0), c(mod, 0)),
        emitPushGroupFrame(c(mod, 0), c(mod, 1), c(mod, 0), c(mod, 0)),

        mod.block(mainDone, [
            mod.loop(mainLp, mod.block(null, [
                mod.br(mainDone, mod.i32.eqz(get(mod, valid))),
                mod.br(mainDone, mod.i32.ge_s(get(mod, patPos), get(mod, patLen))),
                set(mod, ch, loadPat(get(mod, patPos))),
                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))),
                set(mod, doQuant, c(mod, 0)),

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
                            emitPushInsn(OP_SAVE, mod.i32.add(mod.i32.shl(get(mod, tmpE), c(mod, 1)), c(mod, 1)), c(mod, 0)),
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
                            emitPushInsn(OP_JMP, mod.i32.load(8, 0, get(mod, framePtr)), c(mod, 0)),
                            mod.if(
                                get(mod, valid),
                                mod.block(null, [
                                    mod.i32.store(8, 0, get(mod, framePtr), get(mod, tmpE)),
                                    emitWriteInsn(
                                        get(mod, tmpF),
                                        OP_SPLIT,
                                        mod.i32.add(get(mod, tmpF), c(mod, 1)),
                                        get(mod, progLen),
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
                    emitPushInsn(OP_ANY, mod.i32.shr_u(mod.i32.and(get(mod, flags), c(mod, FLAG_S)), c(mod, 2)), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 1)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 94)), mod.block(null, [ // '^'
                    emitPushInsn(
                        OP_ASSERT,
                        mod.if(mod.i32.and(get(mod, flags), c(mod, FLAG_M)), c(mod, ASSERT_BOL), c(mod, ASSERT_BOS)),
                        c(mod, 0),
                    ),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 36)), mod.block(null, [ // '$'
                    emitPushInsn(
                        OP_ASSERT,
                        mod.if(mod.i32.and(get(mod, flags), c(mod, FLAG_M)), c(mod, ASSERT_EOL), c(mod, ASSERT_EOS)),
                        c(mod, 0),
                    ),
                    set(mod, hasLastAtom, c(mod, 0)),
                ], binaryen.none),
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 91)), emitParseCharClass(), // '['
                mod.if(mod.i32.eq(get(mod, ch), c(mod, 92)), emitHandleBackslash(), // '\\'
                mod.block(null, [
                    set(mod, lastAtomStart, get(mod, progLen)),
                    emitPushInsn(OP_CHAR, get(mod, ch), mod.i32.and(get(mod, flags), c(mod, FLAG_I))),
                    set(mod, hasLastAtom, c(mod, 1)),
                ], binaryen.none))))))))))))),

                mod.if(
                    get(mod, doQuant),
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
                    emitPushInsn(OP_SAVE, c(mod, 1), c(mod, 0)),
                    emitPushInsn(OP_MATCH, c(mod, 0), c(mod, 0)),
                ], binaryen.none),
            ),
        ),

        // On valid compilation: thread OP_JMP chains, prune fallthrough no-op JMPs,
        // extract prefix metadata, and pack [header][prog][clsPool][scratch].
        mod.if(
            get(mod, valid),
            mod.block(null, [
                // Pass 1: Jump threading — collapse OP_JMP -> OP_JMP and OP_SPLIT -> OP_JMP chains
                set(mod, k, c(mod, 0)),
                mod.block(jtDone, [
                    mod.loop(jtLp, mod.block(null, [
                        mod.br(jtDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                        set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                        set(mod, opTmp, mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK))),
                        mod.if(
                            mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                            mod.block(null, [
                                set(mod, jtTarget, mod.i32.shr_s(get(mod, tmpD), c(mod, 3))),
                                emitFollowJmpChain(jtTarget),
                                mod.i32.store(0, 0, insnAddr(get(mod, k)), encodeInsn(OP_JMP, get(mod, jtTarget), c(mod, 0))),
                            ], binaryen.none),
                            mod.if(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                mod.block(null, [
                                    set(mod, tmpB, mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 3)), c(mod, SPLIT_TARGET_MASK))),
                                    set(mod, tmpC, mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 17)), c(mod, SPLIT_TARGET_MASK))),
                                    emitFollowJmpChain(tmpB),
                                    emitFollowJmpChain(tmpC),
                                    mod.i32.store(0, 0, insnAddr(get(mod, k)), encodeInsn(OP_SPLIT, get(mod, tmpB), get(mod, tmpC))),
                                ], binaryen.none),
                            ),
                        ),
                        set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                        mod.br(jtLp),
                    ], binaryen.none)),
                ], binaryen.none),

                // Pass 2: Prune trivial fallthrough OP_JMP (target === pc + 1) and remap targets
                set(mod, pcMap, mod.call("__alloc", [mod.i32.shl(mod.i32.add(get(mod, progLen), c(mod, 1)), c(mod, 2))], binaryen.i32)),
                set(mod, newProgLen, c(mod, 0)),
                set(mod, k, c(mod, 0)),
                mod.block(cpDone, [
                    mod.loop(cpLp, mod.block(null, [
                        mod.br(cpDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                        mod.i32.store(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(get(mod, k), c(mod, 2))), get(mod, newProgLen)),
                        set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                        mod.if(
                            mod.i32.and(
                                mod.i32.eq(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_JMP)),
                                mod.i32.eq(mod.i32.shr_s(get(mod, tmpD), c(mod, 3)), mod.i32.add(get(mod, k), c(mod, 1))),
                            ),
                            mod.nop(),
                            mod.block(null, [
                                mod.i32.store(0, 0, insnAddr(get(mod, newProgLen)), get(mod, tmpD)),
                                set(mod, newProgLen, mod.i32.add(get(mod, newProgLen), c(mod, 1))),
                            ], binaryen.none),
                        ),
                        set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                        mod.br(cpLp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.i32.store(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(get(mod, progLen), c(mod, 2))), get(mod, newProgLen)),
                mod.if(
                    mod.i32.lt_s(get(mod, newProgLen), get(mod, progLen)),
                    mod.block(null, [
                        set(mod, progLen, get(mod, newProgLen)),
                        set(mod, k, c(mod, 0)),
                        mod.block(rmDone, [
                            mod.loop(rmLp, mod.block(null, [
                                mod.br(rmDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                                set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                                set(mod, opTmp, mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK))),
                                mod.if(
                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                                    mod.block(null, [
                                        set(mod, tmpB, mod.i32.load(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(mod.i32.shr_s(get(mod, tmpD), c(mod, 3)), c(mod, 2))))),
                                        mod.i32.store(0, 0, insnAddr(get(mod, k)), encodeInsn(OP_JMP, get(mod, tmpB), c(mod, 0))),
                                    ], binaryen.none),
                                    mod.if(
                                        mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                        mod.block(null, [
                                            set(mod, tmpB, mod.i32.load(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 3)), c(mod, SPLIT_TARGET_MASK)), c(mod, 2))))),
                                            set(mod, tmpC, mod.i32.load(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 17)), c(mod, SPLIT_TARGET_MASK)), c(mod, 2))))),
                                            mod.i32.store(0, 0, insnAddr(get(mod, k)), encodeInsn(OP_SPLIT, get(mod, tmpB), get(mod, tmpC))),
                                        ], binaryen.none),
                                    ),
                                ),
                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                mod.br(rmLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),

                // Pass 3: Verify ANY_FLAG_LOOP OP_ANY instructions have no OP_ASSERT or OP_MATCH
                // in their epsilon-closure from pc + 1 (so runtime fast-forward is 100% exact).
                mod.if(
                    get(mod, hasAnyLoop),
                    mod.block(null, [
                        set(mod, anyDfsBuf, mod.call("__alloc", [mod.i32.shl(get(mod, progLen), c(mod, 2))], binaryen.i32)),
                        set(mod, k, c(mod, 0)),
                        mod.block(avZDone, [
                            mod.loop(avZLp, mod.block(null, [
                                mod.br(avZDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                                mod.i32.store(0, 0, mod.i32.add(get(mod, pcMap), mod.i32.shl(get(mod, k), c(mod, 2))), c(mod, 0)),
                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                mod.br(avZLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                        set(mod, k, c(mod, 0)),
                        mod.block(avDone, [
                            mod.loop(avLp, mod.block(null, [
                                mod.br(avDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                                set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                                mod.if(
                                    mod.i32.eq(
                                        mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK | ANY_FLAG_LOOP)),
                                        c(mod, OP_ANY | ANY_FLAG_LOOP),
                                    ),
                                    mod.block(null, [
                                        set(mod, tmpF, mod.i32.add(get(mod, k), c(mod, 1))), // unique generation mark >= 1
                                        set(mod, anyDfsTop, c(mod, 0)),
                                        set(mod, anySafe, c(mod, 1)),
                                        mod.if(
                                            mod.i32.ge_s(get(mod, tmpF), get(mod, progLen)),
                                            set(mod, anySafe, c(mod, 0)),
                                            emitAnyPushDfs(get(mod, tmpF)),
                                        ),
                                        mod.block(avDfsDone, [
                                            mod.loop(avDfsLp, mod.block(null, [
                                                mod.br(avDfsDone, mod.i32.or(mod.i32.eqz(get(mod, anySafe)), mod.i32.le_s(get(mod, anyDfsTop), c(mod, 0)))),
                                                set(mod, anyDfsTop, mod.i32.sub(get(mod, anyDfsTop), c(mod, 1))),
                                                set(mod, tmpA, mod.i32.load(0, 0, mod.i32.add(get(mod, anyDfsBuf), mod.i32.shl(get(mod, anyDfsTop), c(mod, 2))))),
                                                set(mod, tmpE, mod.i32.load(0, 0, insnAddr(get(mod, tmpA)))),
                                                set(mod, opTmp, mod.i32.and(get(mod, tmpE), c(mod, INSN_OP_MASK))),
                                                mod.if(
                                                    mod.i32.or(mod.i32.eq(get(mod, opTmp), c(mod, OP_ASSERT)), mod.i32.eq(get(mod, opTmp), c(mod, OP_MATCH))),
                                                    set(mod, anySafe, c(mod, 0)),
                                                mod.if(
                                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                                                    emitAnyPushDfs(mod.i32.shr_s(get(mod, tmpE), c(mod, 3))),
                                                mod.if(
                                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                                    mod.block(null, [
                                                        set(mod, tmpB, mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 3)), c(mod, SPLIT_TARGET_MASK))),
                                                        set(mod, tmpC, mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 17)), c(mod, SPLIT_TARGET_MASK))),
                                                        emitAnyPushDfs(get(mod, tmpB)),
                                                        emitAnyPushDfs(get(mod, tmpC)),
                                                    ], binaryen.none),
                                                mod.if(
                                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_SAVE)),
                                                    emitAnyPushDfs(mod.i32.add(get(mod, tmpA), c(mod, 1))),
                                                )))),
                                                mod.br(avDfsLp),
                                            ], binaryen.none)),
                                        ], binaryen.none),
                                        mod.if(
                                            mod.i32.eqz(get(mod, anySafe)),
                                            mod.i32.store(0, 0, insnAddr(get(mod, k)), mod.i32.and(get(mod, tmpD), c(mod, ~ANY_FLAG_LOOP))),
                                            set(mod, featMask, mod.i32.or(get(mod, featMask), c(mod, NFA_FEAT_LAZY_SWAR))),
                                        ),
                                    ], binaryen.none),
                                ),
                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                mod.br(avLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),

                // Prefix analysis from pc = 1 (skipping OP_SAVE and leading \b/\B):
                // extracts anchor (BOS/BOL) + up to 4 mandatory UTF-8 literal bytes
                // (with per-byte ASCII CI mask) OR mandatory leading OP_CLASS.
                set(mod, prefixKind, c(mod, PREFIX_NONE)),
                set(mod, prefixData, c(mod, 0)),
                set(mod, prefixLitLen, c(mod, 0)),
                set(mod, prefixCiMask, c(mod, 0)),
                set(mod, prefixClsNeg, c(mod, 0)),
                set(mod, prefixHasCls, c(mod, 0)),
                set(mod, prefixMeta, c(mod, 0)),
                set(mod, k, c(mod, 1)),
                mod.block(pSkipDone, [
                    mod.loop(pSkipLp, mod.block(null, [
                        mod.br(pSkipDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                        set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                        mod.br(
                            pSkipDone,
                            mod.i32.eqz(
                                mod.i32.or(
                                    mod.i32.eq(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_SAVE)),
                                    mod.i32.or(
                                        mod.i32.eq(get(mod, tmpD), c(mod, INSN_WORD_BOUND)),
                                        mod.i32.eq(get(mod, tmpD), c(mod, INSN_NON_WORD_BOUND)),
                                    ),
                                ),
                            ),
                        ),
                        set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                        mod.br(pSkipLp),
                    ], binaryen.none)),
                ], binaryen.none),
                mod.if(
                    mod.i32.lt_s(get(mod, k), get(mod, progLen)),
                    mod.block(null, [
                        set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                        set(mod, opTmp, mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK))),
                        set(mod, tmpA, mod.i32.shr_u(get(mod, tmpD), c(mod, 3))),
                        mod.if(
                            mod.i32.and(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_ASSERT)),
                                mod.i32.eq(get(mod, tmpA), c(mod, ASSERT_BOS)),
                            ),
                            mod.block(null, [
                                set(mod, prefixKind, c(mod, PREFIX_BOS)),
                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.and(
                                mod.i32.eq(get(mod, opTmp), c(mod, OP_ASSERT)),
                                mod.i32.eq(get(mod, tmpA), c(mod, ASSERT_BOL)),
                            ),
                            mod.block(null, [
                                set(mod, prefixKind, c(mod, PREFIX_BOL)),
                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                            ], binaryen.none),
                        )),
                        emitExtractPrefixAtom(k),
                        // Top-level alternation / optional-prefix union extraction + atomic greedy-class `+` exit set:
                        // Helper runs a bounded iterative DFS (cap 64 states) from `startPcExpr` collecting the
                        // union 128-bit ASCII bitset of all reachable leading OP_CHAR / positive ASCII-only OP_CLASS.
                        ...(() => {
                            const emitCollectAsciiFirstSet = (
                                startPcExpr: binaryen.ExpressionRef,
                                markExpr: binaryen.ExpressionRef,
                                allowWordBounds: boolean,
                                allowBos: boolean,
                                doneLbl: string,
                                lpLbl: string,
                            ): binaryen.ExpressionRef => mod.block(null, [
                                mod.if(
                                    mod.i32.or(mod.i32.eqz(get(mod, anyDfsBuf)), mod.i32.lt_s(get(mod, progLen), c(mod, 64))),
                                    set(mod, anyDfsBuf, mod.call("__alloc", [c(mod, 64 * 4)], binaryen.i32)),
                                ),
                                set(mod, tmpF, markExpr),
                                set(mod, anyDfsTop, c(mod, 0)),
                                set(mod, anySafe, c(mod, 1)),
                                set(mod, altSteps, c(mod, 0)),
                                set(mod, altCount, c(mod, 0)),
                                set(mod, altSawBos, c(mod, 0)),
                                set(mod, altW0, c(mod, 0)),
                                set(mod, altW1, c(mod, 0)),
                                set(mod, altW2, c(mod, 0)),
                                set(mod, altW3, c(mod, 0)),
                                emitAltPushDfs(startPcExpr),
                                mod.block(doneLbl, [
                                    mod.loop(lpLbl, mod.block(null, [
                                        mod.br(doneLbl, mod.i32.or(mod.i32.eqz(get(mod, anySafe)), mod.i32.le_s(get(mod, anyDfsTop), c(mod, 0)))),
                                        set(mod, altSteps, mod.i32.add(get(mod, altSteps), c(mod, 1))),
                                        mod.if(
                                            mod.i32.gt_s(get(mod, altSteps), c(mod, 64)),
                                            mod.block(null, [set(mod, anySafe, c(mod, 0)), mod.br(doneLbl)], binaryen.none),
                                        ),
                                        set(mod, anyDfsTop, mod.i32.sub(get(mod, anyDfsTop), c(mod, 1))),
                                        set(mod, tmpA, mod.i32.load(0, 0, mod.i32.add(get(mod, anyDfsBuf), mod.i32.shl(get(mod, anyDfsTop), c(mod, 2))))),
                                        set(mod, tmpE, mod.i32.load(0, 0, insnAddr(get(mod, tmpA)))),
                                        set(mod, opTmp, mod.i32.and(get(mod, tmpE), c(mod, INSN_OP_MASK))),
                                        mod.if(
                                            mod.i32.eq(get(mod, opTmp), c(mod, OP_SPLIT)),
                                            mod.block(null, [
                                                set(mod, tmpB, mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 3)), c(mod, SPLIT_TARGET_MASK))),
                                                set(mod, tmpC, mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 17)), c(mod, SPLIT_TARGET_MASK))),
                                                emitAltPushDfs(get(mod, tmpB)),
                                                emitAltPushDfs(get(mod, tmpC)),
                                            ], binaryen.none),
                                        mod.if(
                                            mod.i32.eq(get(mod, opTmp), c(mod, OP_JMP)),
                                            emitAltPushDfs(mod.i32.shr_s(get(mod, tmpE), c(mod, 3))),
                                        mod.if(
                                            allowWordBounds
                                                ? mod.i32.or(
                                                    mod.i32.eq(get(mod, opTmp), c(mod, OP_SAVE)),
                                                    mod.i32.or(
                                                        mod.i32.eq(get(mod, tmpE), c(mod, INSN_WORD_BOUND)),
                                                        mod.i32.eq(get(mod, tmpE), c(mod, INSN_NON_WORD_BOUND)),
                                                    ),
                                                )
                                                : mod.i32.eq(get(mod, opTmp), c(mod, OP_SAVE)),
                                            emitAltPushDfs(mod.i32.add(get(mod, tmpA), c(mod, 1))),
                                        mod.if(
                                            mod.i32.eq(get(mod, opTmp), c(mod, OP_CHAR)),
                                            mod.block(null, [
                                                set(mod, tmpB, mod.i32.shr_u(get(mod, tmpE), c(mod, 4))), // cp
                                                set(mod, tmpC, mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 3)), c(mod, 1))), // ci
                                                mod.if(
                                                    mod.i32.ge_u(get(mod, tmpB), c(mod, 128)),
                                                    set(mod, anySafe, c(mod, 0)),
                                                    mod.block(null, [
                                                        emitSetAltBit(tmpB),
                                                        mod.if(
                                                            mod.i32.and(
                                                                get(mod, tmpC),
                                                                mod.i32.or(
                                                                    mod.i32.and(mod.i32.ge_s(get(mod, tmpB), c(mod, 65)), mod.i32.le_s(get(mod, tmpB), c(mod, 90))),
                                                                    mod.i32.and(mod.i32.ge_s(get(mod, tmpB), c(mod, 97)), mod.i32.le_s(get(mod, tmpB), c(mod, 122))),
                                                                ),
                                                            ),
                                                            mod.block(null, [
                                                                set(mod, tmpB, mod.i32.xor(get(mod, tmpB), c(mod, 32))),
                                                                emitSetAltBit(tmpB),
                                                            ], binaryen.none),
                                                        ),
                                                        set(mod, altCount, mod.i32.add(get(mod, altCount), c(mod, 1))),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                        mod.if(
                                            mod.i32.eq(get(mod, opTmp), c(mod, OP_CLASS)),
                                            mod.block(null, [
                                                set(mod, tmpB, mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 3)), c(mod, 1))), // neg
                                                set(mod, tmpPtr, mod.i32.add(get(mod, clsPoolPtr), mod.i32.shr_u(get(mod, tmpE), c(mod, 4)))),
                                                mod.if(
                                                    mod.i32.or(get(mod, tmpB), mod.i32.ne(mod.i32.load(16, 0, get(mod, tmpPtr)), c(mod, 0))),
                                                    set(mod, anySafe, c(mod, 0)),
                                                    mod.block(null, [
                                                        set(mod, altW0, mod.i32.or(get(mod, altW0), mod.i32.load(0, 0, get(mod, tmpPtr)))),
                                                        set(mod, altW1, mod.i32.or(get(mod, altW1), mod.i32.load(4, 0, get(mod, tmpPtr)))),
                                                        set(mod, altW2, mod.i32.or(get(mod, altW2), mod.i32.load(8, 0, get(mod, tmpPtr)))),
                                                        set(mod, altW3, mod.i32.or(get(mod, altW3), mod.i32.load(12, 0, get(mod, tmpPtr)))),
                                                        set(mod, altCount, mod.i32.add(get(mod, altCount), c(mod, 1))),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                            allowBos
                                                ? mod.if(
                                                    mod.i32.and(
                                                        mod.i32.eq(get(mod, tmpE), c(mod, INSN_BOS)),
                                                        mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_NONE)),
                                                    ),
                                                    set(mod, altSawBos, c(mod, 1)),
                                                    set(mod, anySafe, c(mod, 0)),
                                                )
                                                : set(mod, anySafe, c(mod, 0)),
                                        ))))),
                                        mod.br(lpLbl),
                                    ], binaryen.none)),
                                ], binaryen.none),
                            ], binaryen.none);

                            return [
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.and(mod.i32.eqz(get(mod, prefixLitLen)), mod.i32.eqz(get(mod, prefixHasCls))),
                                        mod.i32.and(
                                            mod.i32.lt_s(get(mod, k), get(mod, progLen)),
                                            mod.i32.eq(mod.i32.and(mod.i32.load(0, 0, insnAddr(get(mod, k))), c(mod, INSN_OP_MASK)), c(mod, OP_SPLIT)),
                                        ),
                                    ),
                                    mod.block(null, [
                                        emitCollectAsciiFirstSet(get(mod, k), mod.i32.add(get(mod, progLen), c(mod, 2)), true, true, altDfsDone, altDfsLp),
                                        mod.if(
                                            get(mod, anySafe),
                                            mod.if(
                                                mod.i32.and(
                                                    mod.i32.gt_s(get(mod, altCount), c(mod, 0)),
                                                    mod.i32.ne(mod.i32.or(mod.i32.or(get(mod, altW0), get(mod, altW1)), mod.i32.or(get(mod, altW2), get(mod, altW3))), c(mod, 0)),
                                                ),
                                                mod.block(null, [
                                                    set(mod, clsEntryOff, get(mod, clsPoolLen)),
                                                    set(mod, clsRangeCount, c(mod, 0)),
                                                    emitEnsureClsPool(mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
                                                    set(mod, tmpPtr, mod.i32.add(get(mod, clsPoolPtr), get(mod, clsEntryOff))),
                                                    mod.i32.store(0, 0, get(mod, tmpPtr), get(mod, altW0)),
                                                    mod.i32.store(4, 0, get(mod, tmpPtr), get(mod, altW1)),
                                                    mod.i32.store(8, 0, get(mod, tmpPtr), get(mod, altW2)),
                                                    mod.i32.store(12, 0, get(mod, tmpPtr), get(mod, altW3)),
                                                    mod.i32.store(16, 0, get(mod, tmpPtr), c(mod, 0)),
                                                    set(mod, clsPoolLen, mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
                                                    emitDedupCurrentClass(),
                                                    set(mod, prefixData, get(mod, clsEntryOff)),
                                                    set(mod, prefixClsNeg, c(mod, 0)),
                                                    set(mod, prefixHasCls, c(mod, 1)),
                                                    mod.if(
                                                        get(mod, altSawBos),
                                                        mod.block(null, [
                                                            set(mod, prefixKind, c(mod, PREFIX_BOS_CLASS)),
                                                            set(mod, featMask, mod.i32.or(get(mod, featMask), c(mod, NFA_FEAT_CLASS_SWAR))),
                                                        ], binaryen.none),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_NONE)),
                                                            set(mod, featMask, mod.i32.or(get(mod, featMask), c(mod, NFA_FEAT_CLASS_SWAR))),
                                                        ),
                                                    ),
                                                ], binaryen.none),
                                                mod.if(
                                                    get(mod, altSawBos),
                                                    set(mod, prefixKind, c(mod, PREFIX_BOS)),
                                                ),
                                            ),
                                        ),
                                    ], binaryen.none),
                                ),
                                mod.if(
                                    mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_NONE)),
                                    mod.if(
                                        mod.i32.gt_s(get(mod, prefixLitLen), c(mod, 0)),
                                        set(mod, prefixKind, c(mod, PREFIX_LIT)),
                                        mod.if(
                                            get(mod, prefixHasCls),
                                            set(mod, prefixKind, c(mod, PREFIX_CLASS)),
                                        ),
                                    ),
                                ),
                                // Compile-time atomic greedy-class `+` exit-set analysis (encoded in prefixMeta bits 14..27):
                                // When prog[0..k-1] are all OP_SAVE, prog[k] is positive ASCII-only OP_CLASS === prefixData,
                                // prog[k+1] is greedy OP_SPLIT(k, exitPc), and exitPc's first-set is assertion/match-free,
                                // ASCII-only, and disjoint from prefixData, deduplicate exit class into clsPool and record
                                // `(1 << 14) | ((clsEntryOff >>> 2) << 15)` in `prefixMeta` (13-bit word offset -> 32 KB clsPool).
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_CLASS)),
                                        mod.i32.eqz(get(mod, prefixClsNeg)),
                                    ),
                                    mod.if(
                                        mod.i32.eqz(mod.i32.load(16, 0, mod.i32.add(get(mod, clsPoolPtr), get(mod, prefixData)))),
                                        mod.block(null, [
                                        set(mod, k, c(mod, 0)),
                                        mod.block(gpSpcDone, [
                                            mod.loop(gpSpcLp, mod.block(null, [
                                                mod.br(gpSpcDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                                                mod.br(gpSpcDone, mod.i32.ne(mod.i32.and(mod.i32.load(0, 0, insnAddr(get(mod, k))), c(mod, INSN_OP_MASK)), c(mod, OP_SAVE))),
                                                set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                                mod.br(gpSpcLp),
                                            ], binaryen.none)),
                                        ], binaryen.none),
                                        mod.if(
                                            mod.i32.lt_s(mod.i32.add(get(mod, k), c(mod, 1)), get(mod, progLen)),
                                            mod.block(null, [
                                                set(mod, tmpD, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                                                set(mod, tmpE, mod.i32.load(0, 0, insnAddr(mod.i32.add(get(mod, k), c(mod, 1))))),
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.and(
                                                            mod.i32.eq(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_CLASS)),
                                                            mod.i32.and(
                                                                mod.i32.eqz(mod.i32.and(mod.i32.shr_u(get(mod, tmpD), c(mod, 3)), c(mod, 1))),
                                                                mod.i32.eq(mod.i32.shr_u(get(mod, tmpD), c(mod, 4)), get(mod, prefixData)),
                                                            ),
                                                        ),
                                                        mod.i32.and(
                                                            mod.i32.eq(mod.i32.and(get(mod, tmpE), c(mod, INSN_OP_MASK)), c(mod, OP_SPLIT)),
                                                            mod.i32.and(
                                                                mod.i32.eq(mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 3)), c(mod, SPLIT_TARGET_MASK)), get(mod, k)),
                                                                mod.i32.ne(mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 17)), c(mod, SPLIT_TARGET_MASK)), get(mod, k)),
                                                            ),
                                                        ),
                                                    ),
                                                    mod.block(null, [
                                                        emitCollectAsciiFirstSet(
                                                            mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 17)), c(mod, SPLIT_TARGET_MASK)),
                                                            mod.i32.add(get(mod, progLen), c(mod, 3)),
                                                            false,
                                                            false,
                                                            gpDfsDone,
                                                            gpDfsLp,
                                                        ),
                                                        set(mod, tmpPtr, mod.i32.add(get(mod, clsPoolPtr), get(mod, prefixData))),
                                                        mod.if(
                                                            mod.i32.and(
                                                                mod.i32.and(get(mod, anySafe), mod.i32.gt_s(get(mod, altCount), c(mod, 0))),
                                                                mod.i32.and(
                                                                    mod.i32.ne(mod.i32.or(mod.i32.or(get(mod, altW0), get(mod, altW1)), mod.i32.or(get(mod, altW2), get(mod, altW3))), c(mod, 0)),
                                                                    mod.i32.eqz(
                                                                        mod.i32.or(
                                                                            mod.i32.or(
                                                                                mod.i32.and(get(mod, altW0), mod.i32.load(0, 0, get(mod, tmpPtr))),
                                                                                mod.i32.and(get(mod, altW1), mod.i32.load(4, 0, get(mod, tmpPtr))),
                                                                            ),
                                                                            mod.i32.or(
                                                                                mod.i32.and(get(mod, altW2), mod.i32.load(8, 0, get(mod, tmpPtr))),
                                                                                mod.i32.and(get(mod, altW3), mod.i32.load(12, 0, get(mod, tmpPtr))),
                                                                            ),
                                                                        ),
                                                                    ),
                                                                ),
                                                            ),
                                                            mod.block(null, [
                                                                set(mod, clsEntryOff, get(mod, clsPoolLen)),
                                                                set(mod, clsRangeCount, c(mod, 0)),
                                                                emitEnsureClsPool(mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
                                                                set(mod, tmpPtr, mod.i32.add(get(mod, clsPoolPtr), get(mod, clsEntryOff))),
                                                                mod.i32.store(0, 0, get(mod, tmpPtr), get(mod, altW0)),
                                                                mod.i32.store(4, 0, get(mod, tmpPtr), get(mod, altW1)),
                                                                mod.i32.store(8, 0, get(mod, tmpPtr), get(mod, altW2)),
                                                                mod.i32.store(12, 0, get(mod, tmpPtr), get(mod, altW3)),
                                                                mod.i32.store(16, 0, get(mod, tmpPtr), c(mod, 0)),
                                                                set(mod, clsPoolLen, mod.i32.add(get(mod, clsPoolLen), c(mod, CLS_HEADER_BYTES))),
                                                                emitDedupCurrentClass(),
                                                                mod.if(
                                                                    mod.i32.lt_u(mod.i32.shr_u(get(mod, clsEntryOff), c(mod, 2)), c(mod, 1 << 13)),
                                                                    mod.block(null, [
                                                                        set(
                                                                            mod,
                                                                            prefixMeta,
                                                                            mod.i32.or(c(mod, 1 << 14), mod.i32.shl(mod.i32.shr_u(get(mod, clsEntryOff), c(mod, 2)), c(mod, 15))),
                                                                        ),
                                                                        set(mod, featMask, mod.i32.or(get(mod, featMask), c(mod, NFA_FEAT_GREEDY_PLUS))),
                                                                    ], binaryen.none),
                                                                ),
                                                            ], binaryen.none),
                                                        ),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none),
                                    ),
                                ),
                                // Compile-time full-string BOS+EOS fast-path classification (bits 15..16 when PREFIX_BOS & numCaps === 1):
                                //   1: ^[class]+$ (or +? / {1,}, nonAsciiRangeCount === 0, positive or negated)
                                //   2: ^[class]*$ (or *? / {0,}, nonAsciiRangeCount === 0, positive or negated)
                                //   3: ^literal$ / (?i)^literal$ / ^$ (all ASCII OP_CHARs)
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.and(
                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOS)),
                                            mod.i32.eq(get(mod, numCaps), c(mod, 1)),
                                        ),
                                        mod.i32.and(
                                            mod.i32.ge_s(get(mod, progLen), c(mod, 5)),
                                            mod.i32.and(
                                                mod.i32.and(
                                                    mod.i32.eq(mod.i32.load(0, 0, insnAddr(c(mod, 0))), c(mod, INSN_SAVE0)),
                                                    mod.i32.eq(mod.i32.load(0, 0, insnAddr(c(mod, 1))), c(mod, INSN_BOS)),
                                                ),
                                                mod.i32.and(
                                                    mod.i32.eq(mod.i32.load(0, 0, insnAddr(mod.i32.sub(get(mod, progLen), c(mod, 3)))), c(mod, INSN_EOS)),
                                                    mod.i32.and(
                                                        mod.i32.eq(mod.i32.load(0, 0, insnAddr(mod.i32.sub(get(mod, progLen), c(mod, 2)))), c(mod, INSN_SAVE1)),
                                                        mod.i32.eq(mod.i32.load(0, 0, insnAddr(mod.i32.sub(get(mod, progLen), c(mod, 1)))), c(mod, OP_MATCH)),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                    mod.block(null, [
                                        set(mod, tmpD, mod.i32.load(0, 0, insnAddr(c(mod, 2)))),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.eq(get(mod, progLen), c(mod, 7)),
                                                mod.i32.eq(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_CLASS)),
                                            ),
                                            mod.block(null, [
                                                set(mod, tmpE, mod.i32.load(0, 0, insnAddr(c(mod, 3)))),
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.or(
                                                            mod.i32.eq(get(mod, tmpE), c(mod, INSN_SPLIT_2_4)),
                                                            mod.i32.eq(get(mod, tmpE), c(mod, INSN_SPLIT_4_2)),
                                                        ),
                                                        mod.i32.eqz(mod.i32.load(16, 0, mod.i32.add(get(mod, clsPoolPtr), mod.i32.shr_u(get(mod, tmpD), c(mod, 4))))),
                                                    ),
                                                    set(mod, prefixMeta, mod.i32.or(get(mod, prefixMeta), c(mod, 1 << 15))),
                                                ),
                                            ], binaryen.none),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.eq(get(mod, progLen), c(mod, 8)),
                                                mod.i32.or(
                                                    mod.i32.eq(get(mod, tmpD), c(mod, INSN_SPLIT_3_5)),
                                                    mod.i32.eq(get(mod, tmpD), c(mod, INSN_SPLIT_5_3)),
                                                ),
                                            ),
                                            mod.block(null, [
                                                set(mod, tmpE, mod.i32.load(0, 0, insnAddr(c(mod, 3)))),
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.and(
                                                            mod.i32.eq(mod.i32.and(get(mod, tmpE), c(mod, INSN_OP_MASK)), c(mod, OP_CLASS)),
                                                            mod.i32.eq(mod.i32.load(0, 0, insnAddr(c(mod, 4))), c(mod, INSN_JMP_2)),
                                                        ),
                                                        mod.i32.eqz(mod.i32.load(16, 0, mod.i32.add(get(mod, clsPoolPtr), mod.i32.shr_u(get(mod, tmpE), c(mod, 4))))),
                                                    ),
                                                    mod.block(null, [
                                                        set(mod, prefixData, mod.i32.shr_u(get(mod, tmpE), c(mod, 4))),
                                                        set(mod, prefixClsNeg, mod.i32.and(mod.i32.shr_u(get(mod, tmpE), c(mod, 3)), c(mod, 1))),
                                                        set(mod, prefixMeta, mod.i32.or(get(mod, prefixMeta), c(mod, 2 << 15))),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                            mod.block(null, [
                                                set(mod, anySafe, c(mod, 1)),
                                                set(mod, k, c(mod, 2)),
                                                set(mod, tmpB, mod.i32.sub(get(mod, progLen), c(mod, 3))),
                                                mod.block(bfLitDone, [
                                                    mod.loop(bfLitLp, mod.block(null, [
                                                        mod.br(bfLitDone, mod.i32.ge_s(get(mod, k), get(mod, tmpB))),
                                                        set(mod, tmpE, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                                                        mod.if(
                                                            mod.i32.or(
                                                                mod.i32.ne(mod.i32.and(get(mod, tmpE), c(mod, INSN_OP_MASK)), c(mod, OP_CHAR)),
                                                                mod.i32.ge_u(mod.i32.shr_u(get(mod, tmpE), c(mod, 4)), c(mod, 128)),
                                                            ),
                                                            mod.block(null, [
                                                                set(mod, anySafe, c(mod, 0)),
                                                                mod.br(bfLitDone),
                                                            ], binaryen.none),
                                                        ),
                                                        set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                                        mod.br(bfLitLp),
                                                    ], binaryen.none)),
                                                ], binaryen.none),
                                                mod.if(
                                                    get(mod, anySafe),
                                                    set(mod, prefixMeta, mod.i32.or(get(mod, prefixMeta), c(mod, 3 << 15))),
                                                ),
                                            ], binaryen.none),
                                        )),
                                    ], binaryen.none),
                                ),
                                // Compile-time unanchored zero-PikeVM fast-path classification (bit 15 when numCaps === 1 & hasGPlus === 0):
                                //   - PREFIX_LIT: OP_SAVE(0) -> 1..4 ASCII OP_CHARs (progLen === prefixLitLen + 3) -> OP_SAVE(1) -> OP_MATCH
                                //   - PREFIX_CLASS: OP_SAVE(0) -> OP_CLASS(nonAsciiRangeCount === 0, positive or negated) -> greedy OP_SPLIT(1, 3) -> OP_SAVE(1) -> OP_MATCH
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.and(
                                            mod.i32.eq(get(mod, numCaps), c(mod, 1)),
                                            mod.i32.eqz(mod.i32.and(get(mod, prefixMeta), c(mod, 1 << 14))),
                                        ),
                                        mod.i32.and(
                                            mod.i32.ge_s(get(mod, progLen), c(mod, 4)),
                                            mod.i32.and(
                                                mod.i32.eq(mod.i32.load(0, 0, insnAddr(c(mod, 0))), c(mod, INSN_SAVE0)),
                                                mod.i32.and(
                                                    mod.i32.eq(mod.i32.load(0, 0, insnAddr(mod.i32.sub(get(mod, progLen), c(mod, 2)))), c(mod, INSN_SAVE1)),
                                                    mod.i32.eq(mod.i32.load(0, 0, insnAddr(mod.i32.sub(get(mod, progLen), c(mod, 1)))), c(mod, OP_MATCH)),
                                                ),
                                            ),
                                        ),
                                    ),
                                    mod.if(
                                        mod.i32.and(
                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_LIT)),
                                            mod.i32.eq(get(mod, progLen), mod.i32.add(get(mod, prefixLitLen), c(mod, 3))),
                                        ),
                                        mod.block(null, [
                                            set(mod, anySafe, c(mod, 1)),
                                            set(mod, k, c(mod, 1)),
                                            set(mod, tmpB, mod.i32.sub(get(mod, progLen), c(mod, 2))),
                                            mod.block(ufLitDone, [
                                                mod.loop(ufLitLp, mod.block(null, [
                                                    mod.br(ufLitDone, mod.i32.ge_s(get(mod, k), get(mod, tmpB))),
                                                    set(mod, tmpE, mod.i32.load(0, 0, insnAddr(get(mod, k)))),
                                                    mod.if(
                                                        mod.i32.or(
                                                            mod.i32.ne(mod.i32.and(get(mod, tmpE), c(mod, INSN_OP_MASK)), c(mod, OP_CHAR)),
                                                            mod.i32.ge_u(mod.i32.shr_u(get(mod, tmpE), c(mod, 4)), c(mod, 128)),
                                                        ),
                                                        mod.block(null, [
                                                            set(mod, anySafe, c(mod, 0)),
                                                            mod.br(ufLitDone),
                                                        ], binaryen.none),
                                                    ),
                                                    set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                                                    mod.br(ufLitLp),
                                                ], binaryen.none)),
                                            ], binaryen.none),
                                            mod.if(
                                                get(mod, anySafe),
                                                set(mod, prefixMeta, mod.i32.or(get(mod, prefixMeta), c(mod, 1 << 15))),
                                            ),
                                        ], binaryen.none),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_CLASS)),
                                                mod.i32.eq(get(mod, progLen), c(mod, 5)),
                                            ),
                                            mod.block(null, [
                                                set(mod, tmpD, mod.i32.load(0, 0, insnAddr(c(mod, 1)))),
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.and(
                                                            mod.i32.eq(mod.i32.and(get(mod, tmpD), c(mod, INSN_OP_MASK)), c(mod, OP_CLASS)),
                                                            mod.i32.eq(mod.i32.load(0, 0, insnAddr(c(mod, 2))), c(mod, INSN_SPLIT_1_3)),
                                                        ),
                                                        mod.i32.eqz(mod.i32.load(16, 0, mod.i32.add(get(mod, clsPoolPtr), mod.i32.shr_u(get(mod, tmpD), c(mod, 4))))),
                                                    ),
                                                    set(mod, prefixMeta, mod.i32.or(get(mod, prefixMeta), c(mod, 1 << 15))),
                                                ),
                                            ], binaryen.none),
                                        ),
                                    ),
                                ),
                            ];
                        })(),
                    ], binaryen.none),
                ),
                set(mod, prefixMeta, mod.i32.or(get(mod, prefixMeta), get(mod, featMask))),
                set(
                    mod,
                    prefixMeta,
                    mod.i32.or(
                        get(mod, prefixMeta),
                        mod.i32.or(
                            mod.i32.or(
                                get(mod, prefixKind),
                                mod.i32.shl(get(mod, prefixLitLen), c(mod, 4)),
                            ),
                            mod.i32.or(
                                mod.i32.shl(get(mod, prefixCiMask), c(mod, 8)),
                                mod.i32.or(
                                    mod.i32.shl(get(mod, prefixClsNeg), c(mod, 12)),
                                    mod.i32.shl(get(mod, prefixHasCls), c(mod, 13)),
                                ),
                            ),
                        ),
                    ),
                ),

                // Pack [header (40B)][prog (progLen*4B)][clsPool][scratch] into ONE contiguous block
                set(mod, numSlots, mod.i32.shl(get(mod, numCaps), c(mod, 1))),
                set(mod, savesBytes, mod.i32.shl(get(mod, numSlots), c(mod, 2))),
                set(mod, progBytes, mod.i32.shl(get(mod, progLen), c(mod, 2))),
                set(mod, clsOff, mod.i32.add(c(mod, NFA_HEADER_BYTES), get(mod, progBytes))),
                set(mod, scratchOff, mod.i32.add(get(mod, clsOff), get(mod, clsPoolLen))),
                // Scratch layout size:
                //   3 * (progLen * 4)                      [currPcs, nextPcs, visitedGen]
                // + (progLen * 2 + 8) * 12                 [dfsStack]
                // + 2 * (progLen * savesBytes)             [currSaves, nextSaves]
                // + 3 * savesBytes + RES_OFF_GROUPS        [workSaves, bestSaves, resBuf]
                set(mod, tmpA, mod.i32.mul(get(mod, progLen), c(mod, 12))),
                set(mod, tmpB, mod.i32.mul(mod.i32.add(mod.i32.shl(get(mod, progLen), c(mod, 1)), c(mod, 8)), c(mod, 12))),
                set(mod, tmpC, mod.i32.shl(mod.i32.mul(get(mod, progLen), get(mod, savesBytes)), c(mod, 1))),
                set(mod, tmpD, mod.i32.add(mod.i32.mul(get(mod, savesBytes), c(mod, 3)), c(mod, RES_OFF_GROUPS))),
                set(mod, tmpE, mod.i32.add(mod.i32.add(get(mod, tmpA), get(mod, tmpB)), mod.i32.add(get(mod, tmpC), get(mod, tmpD)))),
                set(mod, totalBytes, mod.i32.add(get(mod, scratchOff), get(mod, tmpE))),

                set(mod, nfaPtr, mod.call("__alloc", [get(mod, totalBytes)], binaryen.i32)),
                mod.i32.store(NFA_OFF_TOTAL_BYTES, 0, get(mod, nfaPtr), get(mod, totalBytes)),
                mod.i32.store(NFA_OFF_PROG_OFF, 0, get(mod, nfaPtr), c(mod, NFA_HEADER_BYTES)),
                mod.i32.store(NFA_OFF_PROG_LEN, 0, get(mod, nfaPtr), get(mod, progLen)),
                mod.i32.store(NFA_OFF_NUM_CAPS, 0, get(mod, nfaPtr), get(mod, numCaps)),
                mod.i32.store(NFA_OFF_CLS_OFF, 0, get(mod, nfaPtr), get(mod, clsOff)),
                mod.i32.store(NFA_OFF_SCRATCH_OFF, 0, get(mod, nfaPtr), get(mod, scratchOff)),
                mod.i32.store(NFA_OFF_CUR_GEN, 0, get(mod, nfaPtr), c(mod, 0)),
                mod.i32.store(NFA_OFF_SCRATCH_BYTES, 0, get(mod, nfaPtr), get(mod, tmpE)),
                mod.i32.store(NFA_OFF_PREFIX_DATA, 0, get(mod, nfaPtr), get(mod, prefixData)),
                mod.i32.store(NFA_OFF_PREFIX_META, 0, get(mod, nfaPtr), get(mod, prefixMeta)),

                // Copy NFA bytecode & character-class pool into the contiguous block
                mod.mem.copy(
                    mod.i32.add(get(mod, nfaPtr), c(mod, NFA_HEADER_BYTES)),
                    get(mod, progPtr),
                    get(mod, progBytes),
                ),
                mod.if(
                    mod.i32.gt_s(get(mod, clsPoolLen), c(mod, 0)),
                    mod.mem.copy(
                        mod.i32.add(get(mod, nfaPtr), get(mod, clsOff)),
                        get(mod, clsPoolPtr),
                        get(mod, clsPoolLen),
                    ),
                ),

                // Zero-initialize visitedGen at scratchBase + progLen * 8
                set(mod, visitedGen, mod.i32.add(
                    mod.i32.add(get(mod, nfaPtr), get(mod, scratchOff)),
                    mod.i32.shl(get(mod, progLen), c(mod, 3)),
                )),
                set(mod, k, c(mod, 0)),
                mod.block(zDone, [
                    mod.loop(zLp, mod.block(null, [
                        mod.br(zDone, mod.i32.ge_s(get(mod, k), get(mod, progLen))),
                        mod.i32.store(0, 0, mod.i32.add(get(mod, visitedGen), mod.i32.shl(get(mod, k), c(mod, 2))), c(mod, 0)),
                        set(mod, k, mod.i32.add(get(mod, k), c(mod, 1))),
                        mod.br(zLp),
                    ], binaryen.none)),
                ], binaryen.none),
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
 * Executes a position-independent compiled or immutable static NFA directly
 * over raw UTF-8 bytes starting at UTF-8 byte offset `startByte`:
 * - Mutable heap or shadow-header NFA (`scratchOff !== 0`): uses
 *   `nfaPtr + scratchOff` with zero heap allocations.
 * - Immutable static NFA (`scratchOff === 0`): allocates private scratch via
 *   `__alloc(scratchBytes)` and never mutates `nfaPtr` (100% read-only and
 *   JSPI-concurrent safe).
 * Returns `resPtr` (`[numCaps, nextSearchByte, s0, e0, s1, e1, ...]`) in UTF-8
 * byte offsets on match, or `0` on no match.
 * Zero host imports; calls only `__alloc` (and only when `scratchOff === 0`).
 */
export function generateRegexExecCompiled(
    mod: binaryen.Module,
    options?: { lean?: boolean; lazySwar?: boolean; greedyPlus?: boolean; classSwar?: boolean },
): void {
    const defaultEnabled = options?.lean !== true;
    const enableClassSwar = options?.classSwar ?? defaultEnabled;
    const enableGreedyPlus = options?.greedyPlus ?? defaultEnabled;
    const enableLazySwar = options?.lazySwar ?? defaultEnabled;
    emittedExecMods.add(mod);
    const nfaPtr = 0;
    const inputPtr = 1;
    const startByte = 2;
    const L = new LocalAlloc(3);
    const lbl = new LabelGen("exec");

    // Unpacked NFA fields (all resolved from relative offsets in `nfaPtr`)
    const progPtr = L.i32();
    const progLen = L.i32();
    const numCaps = L.i32();
    const numSlots = L.i32();
    const savesBytes = L.i32();
    const clsBase = L.i32();
    const scratchOff = L.i32();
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
    const prefixData = L.i32();
    const prefixMeta = L.i32();
    const prefixLen = L.i32();
    const prefixCiMask = L.i32();
    const prefixClsNeg = L.i32();
    const prefixHasCls = L.i32();
    const pfxB0 = L.i32();
    const pfxB0Ci = L.i32();
    const pfxB0Mask = L.i32();
    const pfxB0OrMask = L.i32();
    const pfxB0OrByte = L.i32();
    const pfxCiWordMask = L.i32();
    const pfxByteMask = L.i32();
    const pfxClsPtr = L.i32();
    const pfxClsAsciiOnly = L.i32();
    const pfxClsSwar = L.i32();
    const pfxClsAddLo = L.i32();
    const pfxClsAddHi = L.i32();
    const pfxClsM2 = enableClassSwar ? L.i32() : -1;
    const pfxClsOrMask = L.i32();
    const startPc = L.i32();
    const gPlusOk = enableGreedyPlus ? L.i32() : -1;
    const gPlusExitPc = enableGreedyPlus ? L.i32() : -1;
    const gExitClsPtr = enableGreedyPlus ? L.i32() : -1;
    const swarEnd = L.i32();
    const resBuf = L.i32();
    const bosFast = L.i32();

    // Direct UTF-8 input state
    const byteLen = L.i32();
    const inputBase = L.i32();
    const retVal = L.i32();

    // PikeVM search locals (all positions are UTF-8 byte offsets in [0, byteLen])
    const matched = L.i32();
    const sp = L.i32();
    const nextSp = L.i32();
    const curCp = L.i32();
    const curStep = L.i32();
    const b0 = L.i32();
    const b1 = L.i32();
    const b2 = L.i32();
    const b3 = L.i32();
    const currLen = L.i32();
    const nextLen = L.i32();
    const ti = L.i32();
    const pc = L.i32();
    const op = L.i32();
    const insnWord = L.i32();
    const a1 = L.i32();
    const a2 = L.i32();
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
    const swarW = L.i32();
    const swarX = L.i32();
    const swarHz = L.i32();
    const pfxOk = L.i32();
    const scanLimit = L.i32();
    const copyDst = L.i32();
    const copySrc = L.i32();
    const stop0 = L.i32();
    const stop1 = L.i32();
    const stop2 = L.i32();
    const stop3 = L.i32();
    const ffMaybePtr = enableLazySwar ? L.i32() : -1;
    const ffOk = enableLazySwar ? L.i32() : -1;
    const ffAnyCnt = enableLazySwar ? L.i32() : -1;
    const ffDotAll = enableLazySwar ? L.i32() : -1;
    const ffP = enableLazySwar ? L.i32() : -1;
    const ffLastClean = enableLazySwar ? L.i32() : -1;
    const ffMaybeExit = enableLazySwar ? L.i32() : -1;
    const ffHasMaybe = enableLazySwar ? L.i32() : -1;
    const ffAsciiSafe = enableLazySwar ? L.i32() : -1;
    const stopCnt = enableLazySwar ? L.i32() : -1;
    const stopB0 = enableLazySwar ? L.i32() : -1;
    const stopB1 = enableLazySwar ? L.i32() : -1;
    const stopB2 = enableLazySwar ? L.i32() : -1;
    const ffNonAsciiMask = enableLazySwar ? L.i32() : -1;
    const ffExitB0 = enableLazySwar ? L.i32() : -1;
    const ffExitB1 = enableLazySwar ? L.i32() : -1;

    const loadByte = (offExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load8_u(0, 0, mod.i32.add(get(mod, inputBase), offExpr));

    // Inline i64.load/i64.store save-slot copy (savesBytes === numCaps * 8, always >= 8).
    // Fast-paths numCaps === 1 (savesBytes === 8) with a single i64.load/i64.store and zero loop overhead.
    const emitCopySaves = (
        dstExpr: binaryen.ExpressionRef,
        srcExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef => {
        const csDone = lbl.next("cs_done");
        const csLp = lbl.next("cs_lp");
        return mod.block(null, [
            set(mod, copyDst, dstExpr),
            set(mod, copySrc, srcExpr),
            mod.i64.store(0, 0, get(mod, copyDst), mod.i64.load(0, 0, get(mod, copySrc))),
            mod.if(
                mod.i32.gt_s(get(mod, numCaps), c(mod, 1)),
                mod.block(null, [
                    set(mod, tmpI, c(mod, 8)),
                    mod.block(csDone, [
                        mod.loop(csLp, mod.block(null, [
                            mod.br(csDone, mod.i32.ge_s(get(mod, tmpI), get(mod, savesBytes))),
                            mod.i64.store(
                                0, 0,
                                mod.i32.add(get(mod, copyDst), get(mod, tmpI)),
                                mod.i64.load(0, 0, mod.i32.add(get(mod, copySrc), get(mod, tmpI))),
                            ),
                            set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 8))),
                            mod.br(csLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    // Test ASCII byte `bLocal` (0..127) against 128-bit bitset stored at `ptrLocal`.
    const emitTestMemBit128 = (ptrLocal: number, bLocal: number): binaryen.ExpressionRef =>
        mod.i32.and(
            mod.i32.shr_u(
                mod.i32.load(0, 0, mod.i32.add(get(mod, ptrLocal), mod.i32.shl(mod.i32.shr_u(get(mod, bLocal), c(mod, 5)), c(mod, 2)))),
                mod.i32.and(get(mod, bLocal), c(mod, 31)),
            ),
            c(mod, 1),
        );

    // Set ASCII stop bit `bitLocal` (0..127) in the 128-bit bitset stored at `resBuf[0..15]`.
    const emitSetStopBit = (bitLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, tmpP, mod.i32.add(get(mod, resBuf), mod.i32.shl(mod.i32.shr_u(get(mod, bitLocal), c(mod, 5)), c(mod, 2)))),
            mod.i32.store(
                0, 0,
                get(mod, tmpP),
                mod.i32.or(mod.i32.load(0, 0, get(mod, tmpP)), mod.i32.shl(c(mod, 1), mod.i32.and(get(mod, bitLocal), c(mod, 31)))),
            ),
        ], binaryen.none);

    // Extract 1..3 set bit positions from 128-bit memory bitset at `ptrLocal` into SWAR-broadcast
    // masks `(outB0, outB1, outB2)` with count in `outCnt` (aborts as soon as count > 3).
    const emitExtractSmallSetMem = (
        ptrLocal: number,
        skipW2Expr: binaryen.ExpressionRef | null,
        outCnt: number,
        outB0: number,
        outB1: number,
        outB2: number,
    ): binaryen.ExpressionRef => {
        const wDone = lbl.next("esw_done");
        const wLp = lbl.next("esw_lp");
        const bDone = lbl.next("esb_done");
        const bLp = lbl.next("esb_lp");
        return mod.block(null, [
            set(mod, outCnt, c(mod, 0)),
            set(mod, outB0, c(mod, 0)),
            set(mod, ti, c(mod, 0)),
            mod.block(wDone, [
                mod.loop(wLp, mod.block(null, [
                    mod.br(wDone, mod.i32.or(mod.i32.ge_s(get(mod, ti), c(mod, 4)), mod.i32.gt_s(get(mod, outCnt), c(mod, 3)))),
                    set(
                        mod,
                        tmpW1,
                        skipW2Expr
                            ? mod.if(
                                mod.i32.and(mod.i32.eq(get(mod, ti), c(mod, 2)), skipW2Expr),
                                c(mod, 0),
                                mod.i32.load(0, 0, mod.i32.add(get(mod, ptrLocal), mod.i32.shl(get(mod, ti), c(mod, 2)))),
                            )
                            : mod.i32.load(0, 0, mod.i32.add(get(mod, ptrLocal), mod.i32.shl(get(mod, ti), c(mod, 2)))),
                    ),
                    set(mod, pc, mod.i32.shl(get(mod, ti), c(mod, 5))),
                    mod.block(bDone, [
                        mod.loop(bLp, mod.block(null, [
                            mod.br(bDone, mod.i32.eqz(get(mod, tmpW1))),
                            mod.if(
                                mod.i32.and(get(mod, tmpW1), c(mod, 1)),
                                mod.block(null, [
                                    set(mod, outB0, mod.i32.or(mod.i32.shl(get(mod, outB0), c(mod, 8)), get(mod, pc))),
                                    set(mod, outCnt, mod.i32.add(get(mod, outCnt), c(mod, 1))),
                                    mod.br(bDone, mod.i32.gt_s(get(mod, outCnt), c(mod, 3))),
                                ], binaryen.none),
                            ),
                            set(mod, tmpW1, mod.i32.shr_u(get(mod, tmpW1), c(mod, 1))),
                            set(mod, pc, mod.i32.add(get(mod, pc), c(mod, 1))),
                            mod.br(bLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, ti, mod.i32.add(get(mod, ti), c(mod, 1))),
                    mod.br(wLp),
                ], binaryen.none)),
            ], binaryen.none),
            mod.if(
                mod.i32.and(mod.i32.ge_s(get(mod, outCnt), c(mod, 1)), mod.i32.le_s(get(mod, outCnt), c(mod, 3))),
                mod.block(null, [
                    set(mod, tmpW1, get(mod, outB0)),
                    set(mod, outB0, mod.i32.mul(mod.i32.and(get(mod, tmpW1), c(mod, 255)), c(mod, SWAR_ONES))),
                    set(
                        mod,
                        outB1,
                        mod.if(
                            mod.i32.ge_s(get(mod, outCnt), c(mod, 2)),
                            mod.i32.mul(mod.i32.and(mod.i32.shr_u(get(mod, tmpW1), c(mod, 8)), c(mod, 255)), c(mod, SWAR_ONES)),
                            get(mod, outB0),
                        ),
                    ),
                    set(
                        mod,
                        outB2,
                        mod.if(
                            mod.i32.eq(get(mod, outCnt), c(mod, 3)),
                            mod.i32.mul(mod.i32.and(mod.i32.shr_u(get(mod, tmpW1), c(mod, 16)), c(mod, 255)), c(mod, SWAR_ONES)),
                            get(mod, outB0),
                        ),
                    ),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    // Check mandatory UTF-8 literal prefix bytes [startIdx .. prefixLen-1] at `posLocal`.
    // Caller must guarantee `posLocal + prefixLen <= byteLen`.
    // Safe on arbitrary UTF-8: ciBit === 1 only for ASCII letters ('a'..'z'), where (b | 32)
    // preserves bit 7 for non-ASCII bytes; ciBit === 0 compares raw unsigned bytes 0..255.
    // Uses a single branchless 32-bit masked load whenever `posLocal <= swarEnd` (`posLocal + 4 <= byteLen`).
    const emitMatchesPrefixLitAt = (
        posLocal: number,
        startIdx: number,
        outLocal: number,
    ): binaryen.ExpressionRef => {
        const mlDone = lbl.next("ml_done");
        const mlLp = lbl.next("ml_lp");
        return mod.if(
            mod.i32.le_s(get(mod, posLocal), get(mod, swarEnd)),
            set(
                mod,
                outLocal,
                mod.i32.eq(
                    mod.i32.and(
                        mod.i32.or(
                            mod.i32.load(0, 0, mod.i32.add(get(mod, inputBase), get(mod, posLocal))),
                            get(mod, pfxCiWordMask),
                        ),
                        get(mod, pfxByteMask),
                    ),
                    get(mod, prefixData),
                ),
            ),
            mod.block(null, [
                set(mod, outLocal, c(mod, 1)),
                set(mod, tmpI, c(mod, startIdx)),
                mod.block(mlDone, [
                    mod.loop(mlLp, mod.block(null, [
                        mod.br(mlDone, mod.i32.ge_s(get(mod, tmpI), get(mod, prefixLen))),
                        set(mod, tmpW1, loadByte(mod.i32.add(get(mod, posLocal), get(mod, tmpI)))),
                        mod.if(
                            mod.i32.and(mod.i32.shr_u(get(mod, prefixCiMask), get(mod, tmpI)), c(mod, 1)),
                            set(mod, tmpW1, mod.i32.or(get(mod, tmpW1), c(mod, 32))),
                        ),
                        set(mod, tmpW2, mod.i32.and(mod.i32.shr_u(get(mod, prefixData), mod.i32.shl(get(mod, tmpI), c(mod, 3))), c(mod, 255))),
                        mod.if(
                            mod.i32.ne(get(mod, tmpW1), get(mod, tmpW2)),
                            mod.block(null, [
                                set(mod, outLocal, c(mod, 0)),
                                mod.br(mlDone),
                            ], binaryen.none),
                        ),
                        set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                        mod.br(mlLp),
                    ], binaryen.none)),
                ], binaryen.none),
            ], binaryen.none),
        );
    };

    // Check mandatory leading character class at `posLocal` (`posLocal < byteLen`).
    // ASCII bytes (< 0x80) are tested in O(1) via the 128-bit bitset in `clsPool`;
    // non-ASCII lead bytes (>= 0x80) are rejected immediately iff `pfxClsAsciiOnly === 1`.
    const emitMatchesPrefixClassAt = (
        posLocal: number,
        outLocal: number,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, tmpW1, loadByte(get(mod, posLocal))),
            mod.if(
                mod.i32.lt_u(get(mod, tmpW1), c(mod, 128)),
                set(
                    mod,
                    outLocal,
                    mod.i32.xor(
                        mod.i32.and(
                            mod.i32.shr_u(
                                mod.i32.load(
                                    0, 0,
                                    mod.i32.add(get(mod, pfxClsPtr), mod.i32.shl(mod.i32.shr_u(get(mod, tmpW1), c(mod, 5)), c(mod, 2))),
                                ),
                                mod.i32.and(get(mod, tmpW1), c(mod, 31)),
                            ),
                            c(mod, 1),
                        ),
                        get(mod, prefixClsNeg),
                    ),
                ),
                set(mod, outLocal, mod.i32.eqz(get(mod, pfxClsAsciiOnly))),
            ),
        ], binaryen.none);

    // Return index (0..3) of lowest matching lane in non-zero SWAR mask `swarHz`.
    const emitSwarFirstLane = (): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.and(get(mod, swarHz), c(mod, 0x80)),
            c(mod, 0),
            mod.if(
                mod.i32.and(get(mod, swarHz), c(mod, 0x8000)),
                c(mod, 1),
                mod.if(
                    mod.i32.and(get(mod, swarHz), c(mod, 0x800000)),
                    c(mod, 2),
                    c(mod, 3),
                ),
            ),
        );

    // Find smallest UTF-8 codepoint boundary `>= fromExpr` satisfying prefix/anchor
    // constraint, or `byteLen + 1` if no candidate remains. Safe on arbitrary UTF-8
    // because '\n' (0x0A) and ASCII bytes (< 0x80) never appear inside multi-byte
    // UTF-8 sequences, and non-ASCII bytes are never skipped when a class can match them.
    const emitFindNextCand = (fromExpr: binaryen.ExpressionRef, outLocal: number): binaryen.ExpressionRef => {
        const bolDone = lbl.next("bol_done");
        const bolLp = lbl.next("bol_lp");
        const nlFound = lbl.next("nl_fnd");
        const nlTail = lbl.next("nl_tail");
        const nlSwarLp = lbl.next("nl_slp");
        const nlTailLp = lbl.next("nl_tlp");
        const litDone = lbl.next("lit_done");
        const litLp = lbl.next("lit_lp");
        const b0Found = lbl.next("b0_fnd");
        const litTail = lbl.next("lt_tail");
        const litSwarLp = lbl.next("lt_slp");
        const litTailLp = lbl.next("lt_tlp");
        const clsDone = lbl.next("pc_done");
        const clsTail = lbl.next("pc_tail");
        const clsSwarLp = lbl.next("pc_slp");
        const clsSetTail = lbl.next("pcs_tail");
        const clsSetSwarLp = lbl.next("pcs_slp");
        const clsLp = lbl.next("pc_lp");

        return mod.block(null, [
            set(mod, candP, fromExpr),
            mod.if(
                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_NONE)),
                set(mod, outLocal, get(mod, candP)),
            mod.if(
                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOS)),
                mod.if(
                    mod.i32.gt_s(get(mod, candP), c(mod, 0)),
                    set(mod, outLocal, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                    mod.if(
                        mod.i32.gt_s(get(mod, prefixLen), c(mod, 0)),
                        mod.if(
                            mod.i32.le_s(get(mod, prefixLen), get(mod, byteLen)),
                            mod.block(null, [
                                emitMatchesPrefixLitAt(candP, 0, pfxOk),
                                set(mod, outLocal, mod.if(get(mod, pfxOk), c(mod, 0), mod.i32.add(get(mod, byteLen), c(mod, 1)))),
                            ], binaryen.none),
                            set(mod, outLocal, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                        ),
                        mod.if(
                            get(mod, prefixHasCls),
                            mod.if(
                                mod.i32.gt_s(get(mod, byteLen), c(mod, 0)),
                                mod.block(null, [
                                    emitMatchesPrefixClassAt(candP, pfxOk),
                                    set(mod, outLocal, mod.if(get(mod, pfxOk), c(mod, 0), mod.i32.add(get(mod, byteLen), c(mod, 1)))),
                                ], binaryen.none),
                                set(mod, outLocal, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                            ),
                            set(mod, outLocal, c(mod, 0)),
                        ),
                    ),
                ),
            mod.if(
                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOL)),
                mod.block(null, [
                    set(
                        mod,
                        scanLimit,
                        mod.i32.sub(
                            get(mod, byteLen),
                            mod.if(mod.i32.gt_s(get(mod, prefixLen), c(mod, 0)), get(mod, prefixLen), get(mod, prefixHasCls)),
                        ),
                    ),
                    mod.block(bolDone, [
                        mod.loop(bolLp, mod.block(null, [
                            mod.if(
                                mod.i32.gt_s(get(mod, candP), get(mod, scanLimit)),
                                mod.block(null, [
                                    set(mod, candP, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                    mod.br(bolDone),
                                ], binaryen.none),
                            ),
                            // Check if candP is at BOL (0 or preceded by '\n' = 0x0A)
                            mod.if(
                                mod.if(
                                    mod.i32.eqz(get(mod, candP)),
                                    c(mod, 1),
                                    mod.i32.eq(loadByte(mod.i32.sub(get(mod, candP), c(mod, 1))), c(mod, 10)),
                                ),
                                mod.if(
                                    mod.i32.gt_s(get(mod, prefixLen), c(mod, 0)),
                                    mod.block(null, [
                                        emitMatchesPrefixLitAt(candP, 0, pfxOk),
                                        mod.br(bolDone, get(mod, pfxOk)),
                                    ], binaryen.none),
                                    mod.if(
                                        get(mod, prefixHasCls),
                                        mod.block(null, [
                                            emitMatchesPrefixClassAt(candP, pfxOk),
                                            mod.br(bolDone, get(mod, pfxOk)),
                                        ], binaryen.none),
                                        mod.br(bolDone),
                                    ),
                                ),
                            ),
                            // 4-byte SWAR scan forward for next '\n' (0x0A) + byte tail
                            mod.block(nlFound, [
                                mod.block(nlTail, [
                                    mod.loop(nlSwarLp, mod.block(null, [
                                        mod.br(nlTail, mod.i32.gt_s(get(mod, candP), get(mod, swarEnd))),
                                        set(mod, swarW, mod.i32.load(0, 0, mod.i32.add(get(mod, inputBase), get(mod, candP)))),
                                        set(mod, swarX, mod.i32.xor(get(mod, swarW), c(mod, SWAR_NL))),
                                        set(
                                            mod,
                                            swarHz,
                                            mod.i32.and(
                                                mod.i32.and(
                                                    mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)),
                                                    mod.i32.xor(get(mod, swarX), c(mod, -1)),
                                                ),
                                                c(mod, ASCII_MASK),
                                            ),
                                        ),
                                        mod.if(
                                            mod.i32.ne(get(mod, swarHz), c(mod, 0)),
                                            mod.block(null, [
                                                set(mod, candP, mod.i32.add(mod.i32.add(get(mod, candP), emitSwarFirstLane()), c(mod, 1))),
                                                mod.br(nlFound),
                                            ], binaryen.none),
                                        ),
                                        set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 4))),
                                        mod.br(nlSwarLp),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                mod.loop(nlTailLp, mod.block(null, [
                                    mod.if(
                                        mod.i32.ge_s(get(mod, candP), get(mod, byteLen)),
                                        mod.block(null, [
                                            set(mod, candP, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                            mod.br(bolDone),
                                        ], binaryen.none),
                                    ),
                                    mod.if(
                                        mod.i32.eq(loadByte(get(mod, candP)), c(mod, 10)),
                                        mod.block(null, [
                                            set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                                            mod.br(nlFound),
                                        ], binaryen.none),
                                    ),
                                    set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                                    mod.br(nlTailLp),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.br(bolLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, outLocal, get(mod, candP)),
                ], binaryen.none),
            mod.if(
                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_LIT)),
                // PREFIX_LIT: branchless 4-byte SWAR scan for first literal byte (case-sensitive or ASCII CI)
                // + 2..4-byte prefix verification
                mod.block(null, [
                    set(mod, scanLimit, mod.i32.sub(get(mod, byteLen), get(mod, prefixLen))),
                    mod.block(litDone, [
                        mod.loop(litLp, mod.block(null, [
                            mod.if(
                                mod.i32.gt_s(get(mod, candP), get(mod, scanLimit)),
                                mod.block(null, [
                                    set(mod, candP, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                    mod.br(litDone),
                                ], binaryen.none),
                            ),
                            mod.block(b0Found, [
                                mod.block(litTail, [
                                    mod.loop(litSwarLp, mod.block(null, [
                                        mod.br(litTail, mod.i32.gt_s(get(mod, candP), get(mod, swarEnd))),
                                        set(mod, swarW, mod.i32.load(0, 0, mod.i32.add(get(mod, inputBase), get(mod, candP)))),
                                        set(mod, swarX, mod.i32.xor(mod.i32.or(get(mod, swarW), get(mod, pfxB0OrMask)), get(mod, pfxB0Mask))),
                                        set(
                                            mod,
                                            swarHz,
                                            mod.i32.and(
                                                mod.i32.and(
                                                    mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)),
                                                    mod.i32.xor(get(mod, swarX), c(mod, -1)),
                                                ),
                                                c(mod, ASCII_MASK),
                                            ),
                                        ),
                                        mod.if(
                                            mod.i32.ne(get(mod, swarHz), c(mod, 0)),
                                            mod.block(null, [
                                                set(mod, candP, mod.i32.add(get(mod, candP), emitSwarFirstLane())),
                                                mod.br(b0Found),
                                            ], binaryen.none),
                                        ),
                                        set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 4))),
                                        mod.br(litSwarLp),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                mod.loop(litTailLp, mod.block(null, [
                                    mod.if(
                                        mod.i32.gt_s(get(mod, candP), get(mod, scanLimit)),
                                        mod.block(null, [
                                            set(mod, candP, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                            mod.br(litDone),
                                        ], binaryen.none),
                                    ),
                                    mod.br(
                                        b0Found,
                                        mod.i32.eq(mod.i32.or(loadByte(get(mod, candP)), get(mod, pfxB0OrByte)), get(mod, pfxB0)),
                                    ),
                                    set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                                    mod.br(litTailLp),
                                ], binaryen.none)),
                            ], binaryen.none),
                            mod.if(
                                mod.i32.gt_s(get(mod, candP), get(mod, scanLimit)),
                                mod.block(null, [
                                    set(mod, candP, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                    mod.br(litDone),
                                ], binaryen.none),
                            ),
                            mod.br(litDone, mod.i32.le_s(get(mod, prefixLen), c(mod, 1))),
                            emitMatchesPrefixLitAt(candP, 1, pfxOk),
                            mod.br(litDone, get(mod, pfxOk)),
                            set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                            mod.br(litLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                    set(mod, outLocal, get(mod, candP)),
                ], binaryen.none),
                // PREFIX_CLASS (and PREFIX_BOS_CLASS at candP > 0): 4-byte SWAR scan for single-range
                // ASCII classes (pfxClsSwar === 1) or 1..3-byte ASCII/CI-letter sets (pfxClsSwar === 2,
                // extended mode only), falling back to O(1) 128-bit ASCII bitset byte scan for tails.
                (() => {
                    const clsScanBody = mod.block(null, [
                        mod.block(clsDone, [
                            mod.if(
                                mod.i32.eq(get(mod, pfxClsSwar), c(mod, 1)),
                                mod.block(clsTail, [
                                    mod.loop(clsSwarLp, mod.block(null, [
                                        mod.br(clsTail, mod.i32.gt_s(get(mod, candP), get(mod, swarEnd))),
                                        set(mod, swarW, mod.i32.load(0, 0, mod.i32.add(get(mod, inputBase), get(mod, candP)))),
                                        set(mod, swarX, mod.i32.and(mod.i32.or(get(mod, swarW), get(mod, pfxClsOrMask)), c(mod, SWAR_ASCII_7))),
                                        set(
                                            mod,
                                            swarHz,
                                            mod.i32.and(
                                                mod.i32.and(
                                                    mod.i32.and(
                                                        mod.i32.add(get(mod, swarX), get(mod, pfxClsAddLo)),
                                                        mod.i32.xor(mod.i32.add(get(mod, swarX), get(mod, pfxClsAddHi)), c(mod, -1)),
                                                    ),
                                                    mod.i32.xor(get(mod, swarW), c(mod, -1)),
                                                ),
                                                c(mod, ASCII_MASK),
                                            ),
                                        ),
                                        mod.if(
                                            mod.i32.ne(get(mod, swarHz), c(mod, 0)),
                                            mod.block(null, [
                                                set(mod, candP, mod.i32.add(get(mod, candP), emitSwarFirstLane())),
                                                mod.br(clsDone),
                                            ], binaryen.none),
                                        ),
                                        set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 4))),
                                        mod.br(clsSwarLp),
                                    ], binaryen.none)),
                                ], binaryen.none),
                                ...(enableClassSwar ? [mod.if(
                                    mod.i32.eq(get(mod, pfxClsSwar), c(mod, 2)),
                                    mod.block(clsSetTail, [
                                        mod.loop(clsSetSwarLp, mod.block(null, [
                                            mod.br(clsSetTail, mod.i32.gt_s(get(mod, candP), get(mod, swarEnd))),
                                            set(mod, swarW, mod.i32.or(mod.i32.load(0, 0, mod.i32.add(get(mod, inputBase), get(mod, candP))), get(mod, pfxClsOrMask))),
                                            set(mod, swarX, mod.i32.xor(get(mod, swarW), get(mod, pfxClsAddLo))),
                                            set(mod, swarHz, mod.i32.and(mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)), mod.i32.xor(get(mod, swarX), c(mod, -1)))),
                                            set(mod, swarX, mod.i32.xor(get(mod, swarW), get(mod, pfxClsAddHi))),
                                            set(mod, swarHz, mod.i32.or(get(mod, swarHz), mod.i32.and(mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)), mod.i32.xor(get(mod, swarX), c(mod, -1))))),
                                            set(mod, swarX, mod.i32.xor(get(mod, swarW), get(mod, pfxClsM2))),
                                            set(
                                                mod,
                                                swarHz,
                                                mod.i32.and(
                                                    mod.i32.or(get(mod, swarHz), mod.i32.and(mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)), mod.i32.xor(get(mod, swarX), c(mod, -1)))),
                                                    c(mod, ASCII_MASK),
                                                ),
                                            ),
                                            mod.if(
                                                mod.i32.ne(get(mod, swarHz), c(mod, 0)),
                                                mod.block(null, [
                                                    set(mod, candP, mod.i32.add(get(mod, candP), emitSwarFirstLane())),
                                                    mod.br(clsDone),
                                                ], binaryen.none),
                                            ),
                                            set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 4))),
                                            mod.br(clsSetSwarLp),
                                        ], binaryen.none)),
                                    ], binaryen.none),
                                )] : []),
                            ),
                            mod.loop(clsLp, mod.block(null, [
                                mod.if(
                                    mod.i32.ge_s(get(mod, candP), get(mod, byteLen)),
                                    mod.block(null, [
                                        set(mod, candP, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                        mod.br(clsDone),
                                    ], binaryen.none),
                                ),
                                emitMatchesPrefixClassAt(candP, pfxOk),
                                mod.br(clsDone, get(mod, pfxOk)),
                                set(mod, candP, mod.i32.add(get(mod, candP), c(mod, 1))),
                                mod.br(clsLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                        set(mod, outLocal, get(mod, candP)),
                    ], binaryen.none);

                    return enableClassSwar
                        ? mod.if(
                            mod.i32.and(
                                mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOS_CLASS)),
                                mod.i32.eqz(get(mod, candP)),
                            ),
                            set(mod, outLocal, c(mod, 0)),
                            clsScanBody,
                        )
                        : clsScanBody;
                })(),
            )))),
        ], binaryen.none);
    };

    const emitResetWorkSaves = (): binaryen.ExpressionRef => {
        const rDone = lbl.next("ws_done");
        const rLp = lbl.next("ws_lp");
        return mod.block(null, [
            mod.i64.store(0, 0, get(mod, workSaves), mod.i64.const(-1, -1)),
            mod.if(
                mod.i32.gt_s(get(mod, numCaps), c(mod, 1)),
                mod.block(null, [
                    set(mod, tmpI, c(mod, 8)),
                    mod.block(rDone, [
                        mod.loop(rLp, mod.block(null, [
                            mod.br(rDone, mod.i32.ge_s(get(mod, tmpI), get(mod, savesBytes))),
                            mod.i64.store(0, 0, mod.i32.add(get(mod, workSaves), get(mod, tmpI)), mod.i64.const(-1, -1)),
                            set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 8))),
                            mod.br(rLp),
                        ], binaryen.none)),
                    ], binaryen.none),
                ], binaryen.none),
            ),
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

        // Every assertion depends only on ASCII byte values ('\n' = 0x0A or [0-9A-Za-z_]).
        // Multi-byte UTF-8 lead/continuation bytes are >= 0x80, so single-byte loads at
        // `atSp - 1` and `atSp` are 100% exact for all valid UTF-8 inputs.
        const evalAssert = mod.block(null, [
            set(mod, didMatch, c(mod, 0)),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_BOS)),
                set(mod, didMatch, mod.i32.eqz(get(mod, atSp))),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_EOS)),
                set(mod, didMatch, mod.i32.eq(get(mod, atSp), get(mod, byteLen))),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_BOL)),
                set(mod, didMatch, mod.if(
                    mod.i32.eqz(get(mod, atSp)),
                    c(mod, 1),
                    mod.i32.eq(loadByte(mod.i32.sub(get(mod, atSp), c(mod, 1))), c(mod, 10)),
                )),
            mod.if(
                mod.i32.eq(get(mod, a1), c(mod, ASSERT_EOL)),
                set(mod, didMatch, mod.if(
                    mod.i32.eq(get(mod, atSp), get(mod, byteLen)),
                    c(mod, 1),
                    mod.i32.eq(loadByte(get(mod, atSp)), c(mod, 10)),
                )),
                mod.block(null, [
                    mod.if(
                        mod.i32.gt_s(get(mod, atSp), c(mod, 0)),
                        mod.block(null, [
                            set(mod, prevC, loadByte(mod.i32.sub(get(mod, atSp), c(mod, 1)))),
                            set(mod, prevC, emitIsWordChar(mod, prevC)),
                        ], binaryen.none),
                        set(mod, prevC, c(mod, 0)),
                    ),
                    mod.if(
                        mod.i32.lt_s(get(mod, atSp), get(mod, byteLen)),
                        mod.block(null, [
                            set(mod, currC, loadByte(get(mod, atSp))),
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
                                    set(mod, insnWord, mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, dfsA), c(mod, 2))))),
                                    set(mod, op, mod.i32.and(get(mod, insnWord), c(mod, INSN_OP_MASK))),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_JMP)),
                                        emitPushDfs(0, mod.i32.shr_s(get(mod, insnWord), c(mod, 3)), c(mod, 0)),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_SPLIT)),
                                        mod.block(null, [
                                            emitPushDfs(0, mod.i32.and(mod.i32.shr_u(get(mod, insnWord), c(mod, 17)), c(mod, SPLIT_TARGET_MASK)), c(mod, 0)),
                                            emitPushDfs(0, mod.i32.and(mod.i32.shr_u(get(mod, insnWord), c(mod, 3)), c(mod, SPLIT_TARGET_MASK)), c(mod, 0)),
                                        ], binaryen.none),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_SAVE)),
                                        mod.block(null, [
                                            set(mod, a1, mod.i32.shr_u(get(mod, insnWord), c(mod, 3))),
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
                                        mod.block(null, [
                                            set(mod, a1, mod.i32.shr_u(get(mod, insnWord), c(mod, 3))),
                                            evalAssert,
                                        ], binaryen.none),
                                        mod.block(null, [
                                            mod.i32.store(
                                                0, 0,
                                                mod.i32.add(get(mod, targetPcsLocal), mod.i32.shl(get(mod, targetLenLocal), c(mod, 2))),
                                                get(mod, dfsA),
                                            ),
                                            emitCopySaves(
                                                mod.i32.add(get(mod, targetSavesLocal), mod.i32.mul(get(mod, targetLenLocal), get(mod, savesBytes))),
                                                get(mod, workSaves),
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
                        set(mod, tmpW1, mod.i32.or(get(mod, a1), c(mod, 32))),
                        set(
                            mod,
                            didMatch,
                            mod.i32.and(
                                mod.i32.lt_u(mod.i32.sub(get(mod, tmpW1), c(mod, 97)), c(mod, 26)),
                                mod.i32.eq(mod.i32.or(get(mod, curCp), c(mod, 32)), get(mod, tmpW1)),
                            ),
                        ),
                    ], binaryen.none),
                ),
            ),
        mod.if(
            mod.i32.eq(get(mod, op), c(mod, OP_ANY)),
            set(mod, didMatch, mod.if(
                get(mod, a2),
                c(mod, 1),
                mod.i32.ne(get(mod, curCp), c(mod, 10)),
            )),
            // OP_CLASS: O(1) 128-bit ASCII bitset lookup for curCp < 128; non-ASCII range scan otherwise
            mod.block(null, [
                set(mod, tmpP, mod.i32.add(get(mod, clsBase), get(mod, a1))),
                mod.if(
                    mod.i32.lt_u(get(mod, curCp), c(mod, 128)),
                    set(
                        mod,
                        didMatch,
                        mod.i32.and(
                            mod.i32.shr_u(
                                mod.i32.load(
                                    0, 0,
                                    mod.i32.add(get(mod, tmpP), mod.i32.shl(mod.i32.shr_u(get(mod, curCp), c(mod, 5)), c(mod, 2))),
                                ),
                                mod.i32.and(get(mod, curCp), c(mod, 31)),
                            ),
                            c(mod, 1),
                        ),
                    ),
                    mod.block(null, [
                        set(mod, tmpW2, mod.i32.load(16, 0, get(mod, tmpP))),
                        set(mod, tmpI, c(mod, 0)),
                        mod.block(clsScanDone, [
                            mod.loop(clsScanLp, mod.block(null, [
                                mod.br(clsScanDone, mod.i32.ge_s(get(mod, tmpI), get(mod, tmpW2))),
                                set(mod, dfsPtr, mod.i32.add(mod.i32.add(get(mod, tmpP), c(mod, CLS_HEADER_BYTES)), mod.i32.shl(get(mod, tmpI), c(mod, 3)))),
                                set(mod, tmpW1, mod.i32.load(0, 0, get(mod, dfsPtr))),
                                set(mod, dfsB, mod.i32.load(4, 0, get(mod, dfsPtr))),
                                mod.if(
                                    mod.i32.and(mod.i32.ge_s(get(mod, curCp), get(mod, tmpW1)), mod.i32.le_s(get(mod, curCp), get(mod, dfsB))),
                                    mod.block(null, [
                                        set(mod, didMatch, c(mod, 1)),
                                        mod.br(clsScanDone),
                                    ], binaryen.none),
                                ),
                                set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                mod.br(clsScanLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),
                mod.if(
                    get(mod, a2),
                    set(mod, didMatch, mod.i32.xor(get(mod, didMatch), c(mod, 1))),
                ),
            ], binaryen.none),
        )),
    ], binaryen.none);

    const bfClsDone = lbl.next("bfc_done");
    const bfClsLp = lbl.next("bfc_lp");
    const bfLitDone = lbl.next("bfl_done");
    const bfLitLp = lbl.next("bfl_lp");
    const ufClsDone = lbl.next("ufc_done");
    const ufClsLp = lbl.next("ufc_lp");
    const genZDone = lbl.next("gz_done");
    const genZLp = lbl.next("gz_lp");
    const clsLoDone = lbl.next("clo_done");
    const clsLoLp = lbl.next("clo_lp");
    const clsHiDone = lbl.next("chi_done");
    const clsHiLp = lbl.next("chi_lp");
    const spcDone = lbl.next("spc_done");
    const spcLp = lbl.next("spc_lp");
    const gpRunDone = lbl.next("gpr_done");
    const gpRunLp = lbl.next("gpr_lp");
    const gpSavDone = lbl.next("gps_done");
    const gpSavLp = lbl.next("gps_lp");
    const spDone = lbl.next("sp_done");
    const spLp = lbl.next("sp_lp");
    const ffChkDone = lbl.next("ffc_done");
    const ffChkLp = lbl.next("ffc_lp");
    const ffSavDone = lbl.next("ffsv_done");
    const ffSavLp = lbl.next("ffsv_lp");
    const ffExDone = lbl.next("ffe_done");
    const ffExLp = lbl.next("ffe_lp");
    const ffScanDone = lbl.next("ffs_done");
    const ffSwarTail = lbl.next("ffst_tail");
    const ffSwarLp = lbl.next("ffsw_lp");
    const ffScanLp = lbl.next("ffs_lp");
    const ffBackDone = lbl.next("ffb_done");
    const ffBackLp = lbl.next("ffb_lp");
    const ffUtfDone = lbl.next("ffu_done");
    const ffUtfLp = lbl.next("ffu_lp");
    const tiDone = lbl.next("ti_done");
    const tiLp = lbl.next("ti_lp");

    const body = mod.block(null, [
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
                set(mod, byteLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                mod.if(mod.i32.lt_s(get(mod, byteLen), c(mod, 0)), set(mod, byteLen, c(mod, 0))),
                mod.if(mod.i32.lt_s(get(mod, startByte), c(mod, 0)), set(mod, startByte, c(mod, 0))),
                mod.if(
                    mod.i32.le_s(get(mod, startByte), get(mod, byteLen)),
                    mod.block(null, [
                        // Unpack lightweight prefix metadata first (0 heap allocs & 0 visitedGen zeroing on 0-match fast reject;
                        // WASM guarantees all non-param locals start at 0).
                        set(mod, inputBase, mod.i32.add(get(mod, inputPtr), c(mod, 4))),
                        set(mod, clsBase, mod.i32.add(get(mod, nfaPtr), mod.i32.load(NFA_OFF_CLS_OFF, 0, get(mod, nfaPtr)))),
                        set(mod, prefixData, mod.i32.load(NFA_OFF_PREFIX_DATA, 0, get(mod, nfaPtr))),
                        set(mod, prefixMeta, mod.i32.load(NFA_OFF_PREFIX_META, 0, get(mod, nfaPtr))),
                        set(mod, prefixKind, mod.i32.and(get(mod, prefixMeta), c(mod, 15))),
                        set(mod, prefixClsNeg, mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 12)), c(mod, 1))),
                        mod.if(
                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOS)),
                            set(mod, bosFast, mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 15)), c(mod, 3))),
                        ),
                        mod.if(
                            mod.i32.ne(get(mod, bosFast), c(mod, 0)),
                            // Zero-PikeVM exact full-string anchored fast-path (active in all 4 tiers):
                            //   1 = ^[class]+$, 2 = ^[class]*$, 3 = ^literal$ / (?i)^literal$ / ^$
                            // Allocates 0 B on mismatch and only 16 B resBuf on static-NFA match (0 B on mutable NFA).
                            mod.if(
                                mod.i32.eqz(get(mod, startByte)),
                                mod.if(
                                    mod.i32.le_s(get(mod, bosFast), c(mod, 2)),
                                    mod.if(
                                        mod.i32.or(mod.i32.eq(get(mod, bosFast), c(mod, 2)), mod.i32.gt_s(get(mod, byteLen), c(mod, 0))),
                                        mod.block(null, [
                                            set(mod, didMatch, c(mod, 1)),
                                            set(mod, tmpP, mod.i32.add(get(mod, clsBase), get(mod, prefixData))),
                                            set(mod, tmpI, c(mod, 0)),
                                            mod.block(bfClsDone, [
                                                mod.loop(bfClsLp, mod.block(null, [
                                                    mod.br(bfClsDone, mod.i32.ge_s(get(mod, tmpI), get(mod, byteLen))),
                                                    set(mod, b0, loadByte(get(mod, tmpI))),
                                                    mod.if(
                                                        mod.i32.lt_u(get(mod, b0), c(mod, 128)),
                                                        mod.if(
                                                            mod.i32.eq(emitTestMemBit128(tmpP, b0), get(mod, prefixClsNeg)),
                                                            mod.block(null, [set(mod, didMatch, c(mod, 0)), mod.br(bfClsDone)], binaryen.none),
                                                        ),
                                                        mod.if(
                                                            mod.i32.eqz(get(mod, prefixClsNeg)),
                                                            mod.block(null, [set(mod, didMatch, c(mod, 0)), mod.br(bfClsDone)], binaryen.none),
                                                        ),
                                                    ),
                                                    set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                                    mod.br(bfClsLp),
                                                ], binaryen.none)),
                                            ], binaryen.none),
                                        ], binaryen.none),
                                    ),
                                    mod.block(null, [
                                        set(mod, progLen, mod.i32.load(NFA_OFF_PROG_LEN, 0, get(mod, nfaPtr))),
                                        mod.if(
                                            mod.i32.eq(get(mod, byteLen), mod.i32.sub(get(mod, progLen), c(mod, 5))),
                                            mod.block(null, [
                                                set(mod, progPtr, mod.i32.add(get(mod, nfaPtr), mod.i32.load(NFA_OFF_PROG_OFF, 0, get(mod, nfaPtr)))),
                                                set(mod, didMatch, c(mod, 1)),
                                                set(mod, tmpI, c(mod, 0)),
                                                mod.block(bfLitDone, [
                                                    mod.loop(bfLitLp, mod.block(null, [
                                                        mod.br(bfLitDone, mod.i32.ge_s(get(mod, tmpI), get(mod, byteLen))),
                                                        set(mod, insnWord, mod.i32.load(8, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, tmpI), c(mod, 2))))),
                                                        set(mod, a1, mod.i32.shr_u(get(mod, insnWord), c(mod, 4))),
                                                        set(mod, b0, loadByte(get(mod, tmpI))),
                                                        mod.if(
                                                            mod.i32.ne(get(mod, b0), get(mod, a1)),
                                                            mod.block(null, [
                                                                set(mod, tmpW1, mod.i32.or(get(mod, a1), c(mod, 32))),
                                                                mod.if(
                                                                    mod.i32.eqz(
                                                                        mod.i32.and(
                                                                            mod.i32.and(
                                                                                mod.i32.and(mod.i32.shr_u(get(mod, insnWord), c(mod, 3)), c(mod, 1)),
                                                                                mod.i32.lt_u(mod.i32.sub(get(mod, tmpW1), c(mod, 97)), c(mod, 26)),
                                                                            ),
                                                                            mod.i32.eq(mod.i32.or(get(mod, b0), c(mod, 32)), get(mod, tmpW1)),
                                                                        ),
                                                                    ),
                                                                    mod.block(null, [set(mod, didMatch, c(mod, 0)), mod.br(bfLitDone)], binaryen.none),
                                                                ),
                                                            ], binaryen.none),
                                                        ),
                                                        set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                                        mod.br(bfLitLp),
                                                    ], binaryen.none)),
                                                ], binaryen.none),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none),
                                ),
                            ),
                            mod.block(null, [
                        set(mod, swarEnd, mod.i32.sub(get(mod, byteLen), c(mod, 4))),
                        set(mod, prefixLen, mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 4)), c(mod, 15))),
                        set(mod, prefixCiMask, mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 8)), c(mod, 15))),
                        set(mod, prefixHasCls, mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 13)), c(mod, 1))),
                        mod.if(
                            mod.i32.gt_s(get(mod, prefixLen), c(mod, 0)),
                            mod.block(null, [
                                set(mod, pfxB0, mod.i32.and(get(mod, prefixData), c(mod, 255))),
                                set(mod, pfxB0Ci, mod.i32.and(get(mod, prefixCiMask), c(mod, 1))),
                                set(mod, pfxB0Mask, mod.i32.mul(get(mod, pfxB0), c(mod, SWAR_ONES))),
                                set(mod, pfxB0OrMask, mod.i32.mul(get(mod, pfxB0Ci), c(mod, SWAR_LOWER))),
                                set(mod, pfxB0OrByte, mod.i32.shl(get(mod, pfxB0Ci), c(mod, 5))),
                                set(
                                    mod,
                                    pfxCiWordMask,
                                    mod.i32.or(
                                        mod.i32.or(
                                            mod.i32.shl(mod.i32.and(get(mod, prefixCiMask), c(mod, 1)), c(mod, 5)),
                                            mod.i32.shl(mod.i32.and(get(mod, prefixCiMask), c(mod, 2)), c(mod, 12)),
                                        ),
                                        mod.i32.or(
                                            mod.i32.shl(mod.i32.and(get(mod, prefixCiMask), c(mod, 4)), c(mod, 19)),
                                            mod.i32.shl(mod.i32.and(get(mod, prefixCiMask), c(mod, 8)), c(mod, 26)),
                                        ),
                                    ),
                                ),
                                set(
                                    mod,
                                    pfxByteMask,
                                    mod.if(
                                        mod.i32.ge_s(get(mod, prefixLen), c(mod, 4)),
                                        c(mod, -1),
                                        mod.i32.sub(mod.i32.shl(c(mod, 1), mod.i32.shl(get(mod, prefixLen), c(mod, 3))), c(mod, 1)),
                                    ),
                                ),
                            ], binaryen.none),
                        ),
                        mod.if(
                            get(mod, prefixHasCls),
                            mod.block(null, [
                                set(mod, pfxClsPtr, mod.i32.add(get(mod, clsBase), get(mod, prefixData))),
                                set(
                                    mod,
                                    pfxClsAsciiOnly,
                                    mod.i32.and(
                                        mod.i32.eqz(get(mod, prefixClsNeg)),
                                        mod.i32.eqz(mod.i32.load(16, 0, get(mod, pfxClsPtr))),
                                    ),
                                ),
                                // Detect single-word contiguous ASCII range (or CI letter range w2 === w3)
                                // to enable 4-byte SWAR scanning ONLY for PREFIX_CLASS / PREFIX_BOS_CLASS
                                // (never PREFIX_BOS or PREFIX_BOL, and skipped when < 4 bytes remain).
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.and(
                                            enableClassSwar
                                                ? mod.i32.or(
                                                    mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_CLASS)),
                                                    mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOS_CLASS)),
                                                )
                                                : mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_CLASS)),
                                            get(mod, pfxClsAsciiOnly),
                                        ),
                                        mod.i32.le_s(get(mod, startByte), get(mod, swarEnd)),
                                    ),
                                    mod.block(null, [
                                        set(mod, stop0, mod.i32.load(0, 0, get(mod, pfxClsPtr))),
                                        set(mod, stop1, mod.i32.load(4, 0, get(mod, pfxClsPtr))),
                                        set(mod, stop2, mod.i32.load(8, 0, get(mod, pfxClsPtr))),
                                        set(mod, stop3, mod.i32.load(12, 0, get(mod, pfxClsPtr))),
                                        set(mod, tmpW1, c(mod, 0)),
                                        set(mod, tmpW2, c(mod, 0)),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.ne(get(mod, stop0), c(mod, 0)),
                                                mod.i32.eqz(mod.i32.or(get(mod, stop1), mod.i32.or(get(mod, stop2), get(mod, stop3)))),
                                            ),
                                            set(mod, tmpW1, get(mod, stop0)),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.ne(get(mod, stop1), c(mod, 0)),
                                                mod.i32.eqz(mod.i32.or(get(mod, stop0), mod.i32.or(get(mod, stop2), get(mod, stop3)))),
                                            ),
                                            mod.block(null, [
                                                set(mod, tmpW1, get(mod, stop1)),
                                                set(mod, tmpW2, c(mod, 32)),
                                            ], binaryen.none),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.ne(get(mod, stop2), c(mod, 0)),
                                                mod.i32.eqz(mod.i32.or(get(mod, stop0), mod.i32.or(get(mod, stop1), get(mod, stop3)))),
                                            ),
                                            mod.block(null, [
                                                set(mod, tmpW1, get(mod, stop2)),
                                                set(mod, tmpW2, c(mod, 64)),
                                            ], binaryen.none),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.ne(get(mod, stop3), c(mod, 0)),
                                                mod.i32.and(
                                                    mod.i32.eqz(mod.i32.or(get(mod, stop0), get(mod, stop1))),
                                                    mod.i32.or(mod.i32.eqz(get(mod, stop2)), mod.i32.eq(get(mod, stop2), get(mod, stop3))),
                                                ),
                                            ),
                                            mod.block(null, [
                                                set(mod, tmpW1, get(mod, stop3)),
                                                set(mod, tmpW2, c(mod, 96)),
                                                mod.if(mod.i32.ne(get(mod, stop2), c(mod, 0)), set(mod, pfxClsOrMask, c(mod, SWAR_LOWER))),
                                            ], binaryen.none),
                                        )))),
                                        mod.if(
                                            mod.i32.ne(get(mod, tmpW1), c(mod, 0)),
                                            mod.block(null, [
                                                set(mod, a1, c(mod, 0)),
                                                mod.block(clsLoDone, [
                                                    mod.loop(clsLoLp, mod.block(null, [
                                                        mod.br(clsLoDone, mod.i32.and(get(mod, tmpW1), c(mod, 1))),
                                                        set(mod, tmpW1, mod.i32.shr_u(get(mod, tmpW1), c(mod, 1))),
                                                        set(mod, a1, mod.i32.add(get(mod, a1), c(mod, 1))),
                                                        mod.br(clsLoLp),
                                                    ], binaryen.none)),
                                                ], binaryen.none),
                                                mod.if(
                                                    mod.i32.eqz(mod.i32.and(mod.i32.add(get(mod, tmpW1), c(mod, 1)), get(mod, tmpW1))),
                                                    mod.block(null, [
                                                        set(mod, a2, mod.i32.sub(get(mod, a1), c(mod, 1))),
                                                        mod.block(clsHiDone, [
                                                            mod.loop(clsHiLp, mod.block(null, [
                                                                mod.br(clsHiDone, mod.i32.eqz(get(mod, tmpW1))),
                                                                set(mod, tmpW1, mod.i32.shr_u(get(mod, tmpW1), c(mod, 1))),
                                                                set(mod, a2, mod.i32.add(get(mod, a2), c(mod, 1))),
                                                                mod.br(clsHiLp),
                                                            ], binaryen.none)),
                                                        ], binaryen.none),
                                                        set(mod, pfxClsAddLo, mod.i32.mul(mod.i32.sub(c(mod, 128), mod.i32.add(get(mod, tmpW2), get(mod, a1))), c(mod, SWAR_ONES))),
                                                        set(mod, pfxClsAddHi, mod.i32.mul(mod.i32.sub(c(mod, 127), mod.i32.add(get(mod, tmpW2), get(mod, a2))), c(mod, SWAR_ONES))),
                                                        set(mod, pfxClsSwar, c(mod, 1)),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                        ),
                                        ...(enableClassSwar ? [
                                            // Fallback: detect small ASCII set (1..3 distinct bytes, or CI-letter pair w2 === w3)
                                            // to enable 4-byte SWAR scanning for alternation prefixes (e.g. \.\./|\.\.\\|%2e|%2f, (?i)error|warn|fail).
                                            mod.if(
                                                mod.i32.eqz(get(mod, pfxClsSwar)),
                                                mod.block(null, [
                                                    set(mod, pfxClsOrMask, c(mod, 0)),
                                                    mod.if(
                                                        mod.i32.and(
                                                            mod.i32.eqz(mod.i32.or(get(mod, stop0), get(mod, stop1))),
                                                            mod.i32.and(mod.i32.ne(get(mod, stop3), c(mod, 0)), mod.i32.eq(get(mod, stop2), get(mod, stop3))),
                                                        ),
                                                        set(mod, pfxClsOrMask, c(mod, SWAR_LOWER)),
                                                    ),
                                                    emitExtractSmallSetMem(pfxClsPtr, mod.i32.ne(get(mod, pfxClsOrMask), c(mod, 0)), tmpI, pfxClsAddLo, pfxClsAddHi, pfxClsM2),
                                                    mod.if(
                                                        mod.i32.and(mod.i32.ge_s(get(mod, tmpI), c(mod, 1)), mod.i32.le_s(get(mod, tmpI), c(mod, 3))),
                                                        set(mod, pfxClsSwar, c(mod, 2)),
                                                        set(mod, pfxClsOrMask, c(mod, 0)),
                                                    ),
                                                ], binaryen.none),
                                            ),
                                        ] : []),
                                    ], binaryen.none),
                                ),
                            ], binaryen.none),
                        ),
                            ], binaryen.none),
                        ),

                        // Enter PikeVM loop at startByte with currPcs === 0 (WASM zero-init; scratch not yet allocated).
                        // Whenever currLen === 0, jump straight to next prefix candidate; scratch allocation,
                        // 8-byte visitedGen zeroing, and startPc scan are deferred until a candidate `sp <= byteLen`
                        // is actually found (0 heap allocations on 0-match prefix reject!).
                        // When bosFast !== 0: skips straight to the single shared `__alloc(16)` site on match, or skips spLp entirely on mismatch.
                        set(mod, sp, get(mod, startByte)),
                        mod.if(
                            mod.i32.or(mod.i32.eqz(get(mod, bosFast)), get(mod, didMatch)),
                            mod.block(spDone, [
                            mod.loop(spLp, mod.block(null, [
                                mod.br(spDone, mod.i32.gt_s(get(mod, sp), get(mod, byteLen))),
                                mod.if(
                                    mod.i32.eqz(get(mod, currLen)),
                                    mod.block(null, [
                                        mod.if(
                                            mod.i32.eqz(get(mod, bosFast)),
                                            mod.block(null, [
                                                mod.br(spDone, get(mod, matched)),
                                                emitFindNextCand(get(mod, sp), sp),
                                                mod.br(spDone, mod.i32.gt_s(get(mod, sp), get(mod, byteLen))),
                                                // Zero-PikeVM unanchored fast-paths (active in all 4 tiers when numCaps === 1):
                                                //   - PREFIX_LIT (bit 15 = 1): 1..4 B ASCII literal already verified at [sp, sp + prefixLen)
                                                //   - PREFIX_CLASS (bit 14 = 0, bit 15 = 1): greedy ASCII [class]+ (positive or negated)
                                                mod.if(
                                                    mod.i32.eq(mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 14)), c(mod, 3)), c(mod, 2)),
                                                    mod.block(null, [
                                                        set(mod, bosFast, c(mod, 4)),
                                                        set(mod, a1, get(mod, sp)),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_LIT)),
                                                            set(mod, a2, mod.i32.add(get(mod, sp), get(mod, prefixLen))),
                                                            mod.block(null, [
                                                                set(mod, a2, mod.i32.add(get(mod, sp), c(mod, 1))),
                                                                mod.block(ufClsDone, [
                                                                    mod.loop(ufClsLp, mod.block(null, [
                                                                        mod.br(ufClsDone, mod.i32.ge_s(get(mod, a2), get(mod, byteLen))),
                                                                        set(mod, b0, loadByte(get(mod, a2))),
                                                                        mod.if(
                                                                            mod.i32.lt_u(get(mod, b0), c(mod, 128)),
                                                                            mod.br(ufClsDone, mod.i32.eq(emitTestMemBit128(pfxClsPtr, b0), get(mod, prefixClsNeg))),
                                                                            mod.br(ufClsDone, mod.i32.eqz(get(mod, prefixClsNeg))),
                                                                        ),
                                                                        set(mod, a2, mod.i32.add(get(mod, a2), c(mod, 1))),
                                                                        mod.br(ufClsLp),
                                                                    ], binaryen.none)),
                                                                ], binaryen.none),
                                                            ], binaryen.none),
                                                        ),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                        ),
                                        // Lazy one-time PikeVM scratch & header initialization on first surviving candidate
                                        // (shares the single `call $__alloc` site with `bosFast` / unanchored 16-byte result allocation).
                                        mod.if(
                                            mod.i32.eqz(get(mod, currPcs)),
                                            mod.block(null, [
                                                set(mod, scratchOff, mod.i32.load(NFA_OFF_SCRATCH_OFF, 0, get(mod, nfaPtr))),
                                                set(mod, tmpW2, mod.i32.load(NFA_OFF_SCRATCH_BYTES, 0, get(mod, nfaPtr))),
                                                mod.if(
                                                    mod.i32.eqz(get(mod, scratchOff)),
                                                    set(
                                                        mod,
                                                        currPcs,
                                                        mod.call(
                                                            "__alloc",
                                                            [mod.if(get(mod, bosFast), c(mod, 16), get(mod, tmpW2))],
                                                            binaryen.i32,
                                                        ),
                                                    ),
                                                ),
                                                mod.if(
                                                    get(mod, bosFast),
                                                    mod.block(null, [
                                                        set(
                                                            mod,
                                                            resBuf,
                                                            mod.if(
                                                                mod.i32.ne(get(mod, scratchOff), c(mod, 0)),
                                                                mod.i32.sub(
                                                                    mod.i32.add(mod.i32.add(get(mod, nfaPtr), get(mod, scratchOff)), get(mod, tmpW2)),
                                                                    c(mod, 16),
                                                                ),
                                                                get(mod, currPcs),
                                                            ),
                                                        ),
                                                        mod.if(
                                                            mod.i32.le_s(get(mod, bosFast), c(mod, 3)),
                                                            mod.block(null, [
                                                                set(mod, a1, c(mod, 0)),
                                                                set(mod, a2, get(mod, byteLen)),
                                                            ], binaryen.none),
                                                        ),
                                                        mod.i32.store(RES_OFF_NUM_CAPS, 0, get(mod, resBuf), c(mod, 1)),
                                                        mod.i32.store(
                                                            RES_OFF_NEXT_BYTE,
                                                            0,
                                                            get(mod, resBuf),
                                                            mod.if(mod.i32.gt_s(get(mod, a2), get(mod, a1)), get(mod, a2), c(mod, 1)),
                                                        ),
                                                        mod.i32.store(RES_OFF_GROUPS, 0, get(mod, resBuf), get(mod, a1)),
                                                        mod.i32.store(RES_OFF_GROUPS + 4, 0, get(mod, resBuf), get(mod, a2)),
                                                        set(mod, retVal, get(mod, resBuf)),
                                                        mod.br(spDone),
                                                    ], binaryen.none),
                                                ),
                                                set(mod, progPtr, mod.i32.add(get(mod, nfaPtr), mod.i32.load(NFA_OFF_PROG_OFF, 0, get(mod, nfaPtr)))),
                                                set(mod, progLen, mod.i32.load(NFA_OFF_PROG_LEN, 0, get(mod, nfaPtr))),
                                                set(mod, numCaps, mod.i32.load(NFA_OFF_NUM_CAPS, 0, get(mod, nfaPtr))),
                                                set(mod, numSlots, mod.i32.shl(get(mod, numCaps), c(mod, 1))),
                                                set(mod, savesBytes, mod.i32.shl(get(mod, numSlots), c(mod, 2))),
                                                set(mod, tmpW1, mod.i32.shl(get(mod, progLen), c(mod, 2))), // progWords
                                                mod.if(
                                                    mod.i32.ne(get(mod, scratchOff), c(mod, 0)),
                                                    mod.block(null, [
                                                        set(mod, currPcs, mod.i32.add(get(mod, nfaPtr), get(mod, scratchOff))),
                                                        set(mod, curGen, mod.i32.load(NFA_OFF_CUR_GEN, 0, get(mod, nfaPtr))),
                                                    ], binaryen.none),
                                                ),
                                                set(mod, nextPcs, mod.i32.add(get(mod, currPcs), get(mod, tmpW1))),
                                                set(mod, visitedGen, mod.i32.add(get(mod, nextPcs), get(mod, tmpW1))),
                                                set(mod, dfsStack, mod.i32.add(get(mod, visitedGen), get(mod, tmpW1))),
                                                set(
                                                    mod,
                                                    currSaves,
                                                    mod.i32.add(
                                                        get(mod, dfsStack),
                                                        mod.i32.mul(mod.i32.add(mod.i32.shl(get(mod, progLen), c(mod, 1)), c(mod, 8)), c(mod, 12)),
                                                    ),
                                                ),
                                                set(mod, tmpW2, mod.i32.mul(get(mod, progLen), get(mod, savesBytes))), // progSavesBytes
                                                set(mod, nextSaves, mod.i32.add(get(mod, currSaves), get(mod, tmpW2))),
                                                set(mod, workSaves, mod.i32.add(get(mod, nextSaves), get(mod, tmpW2))),
                                                set(mod, bestSaves, mod.i32.add(get(mod, workSaves), get(mod, savesBytes))),
                                                set(mod, resBuf, mod.i32.add(get(mod, bestSaves), get(mod, savesBytes))),

                                                // Fast 8-byte i64.store zeroing of visitedGen on fresh static-NFA scratch or curGen overflow
                                                mod.if(
                                                    mod.i32.or(
                                                        mod.i32.eqz(get(mod, scratchOff)),
                                                        mod.i32.gt_s(get(mod, curGen), c(mod, 0x70000000)),
                                                    ),
                                                    mod.block(null, [
                                                        set(mod, tmpI, c(mod, 0)),
                                                        set(mod, tmpP, mod.i32.and(get(mod, tmpW1), c(mod, -8))),
                                                        mod.block(genZDone, [
                                                            mod.loop(genZLp, mod.block(null, [
                                                                mod.br(genZDone, mod.i32.ge_s(get(mod, tmpI), get(mod, tmpP))),
                                                                mod.i64.store(0, 0, mod.i32.add(get(mod, visitedGen), get(mod, tmpI)), mod.i64.const(0, 0)),
                                                                set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 8))),
                                                                mod.br(genZLp),
                                                            ], binaryen.none)),
                                                        ], binaryen.none),
                                                        mod.if(
                                                            mod.i32.lt_s(get(mod, tmpP), get(mod, tmpW1)),
                                                            mod.i32.store(0, 0, mod.i32.add(get(mod, visitedGen), get(mod, tmpP)), c(mod, 0)),
                                                        ),
                                                        set(mod, curGen, c(mod, 0)),
                                                    ], binaryen.none),
                                                ),

                                                // Compute startPc: first non-OP_SAVE instruction from pc = 0 (starts at 0 via WASM zero-init)
                                                mod.block(spcDone, [
                                                    mod.loop(spcLp, mod.block(null, [
                                                        mod.br(spcDone, mod.i32.ge_s(get(mod, startPc), get(mod, progLen))),
                                                        mod.br(
                                                            spcDone,
                                                            mod.i32.ne(
                                                                mod.i32.and(mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, startPc), c(mod, 2)))), c(mod, INSN_OP_MASK)),
                                                                c(mod, OP_SAVE),
                                                            ),
                                                        ),
                                                        set(mod, startPc, mod.i32.add(get(mod, startPc), c(mod, 1))),
                                                        mod.br(spcLp),
                                                    ], binaryen.none)),
                                                ], binaryen.none),

                                                // Unpack compile-time atomic greedy-class `+` exit-set metadata from prefixMeta bits 14..27 (greedyPlus mode)
                                                ...(enableGreedyPlus ? [
                                                    set(mod, gPlusOk, mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 14)), c(mod, 1))),
                                                    mod.if(
                                                        get(mod, gPlusOk),
                                                        mod.block(null, [
                                                            set(
                                                                mod,
                                                                gExitClsPtr,
                                                                mod.i32.add(
                                                                    get(mod, clsBase),
                                                                    mod.i32.shl(mod.i32.and(mod.i32.shr_u(get(mod, prefixMeta), c(mod, 15)), c(mod, 0x1FFF)), c(mod, 2)),
                                                                ),
                                                            ),
                                                            set(
                                                                mod,
                                                                gPlusExitPc,
                                                                mod.i32.and(
                                                                    mod.i32.shr_u(
                                                                        mod.i32.load(4, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, startPc), c(mod, 2)))),
                                                                        c(mod, 17),
                                                                    ),
                                                                    c(mod, SPLIT_TARGET_MASK),
                                                                ),
                                                            ),
                                                        ], binaryen.none),
                                                    ),
                                                ] : []),
                                            ], binaryen.none),
                                        ),
                                        ...(enableGreedyPlus
                                            ? [mod.if(
                                                get(mod, gPlusOk),
                                                mod.block(null, [
                                                    set(mod, tmpP, get(mod, sp)), // runStart
                                                    set(mod, sp, mod.i32.add(get(mod, sp), c(mod, 1))),
                                                    mod.block(gpRunDone, [
                                                        mod.loop(gpRunLp, mod.block(null, [
                                                            mod.br(gpRunDone, mod.i32.ge_s(get(mod, sp), get(mod, byteLen))),
                                                            set(mod, b0, loadByte(get(mod, sp))),
                                                            mod.br(gpRunDone, mod.i32.ge_u(get(mod, b0), c(mod, 128))),
                                                            mod.br(
                                                                gpRunDone,
                                                                mod.i32.eqz(
                                                                    mod.i32.and(
                                                                        mod.i32.shr_u(
                                                                            mod.i32.load(
                                                                                0, 0,
                                                                                mod.i32.add(get(mod, pfxClsPtr), mod.i32.shl(mod.i32.shr_u(get(mod, b0), c(mod, 5)), c(mod, 2))),
                                                                            ),
                                                                            mod.i32.and(get(mod, b0), c(mod, 31)),
                                                                        ),
                                                                        c(mod, 1),
                                                                    ),
                                                                ),
                                                            ),
                                                            set(mod, sp, mod.i32.add(get(mod, sp), c(mod, 1))),
                                                            mod.br(gpRunLp),
                                                        ], binaryen.none)),
                                                    ], binaryen.none),
                                                    mod.br(spDone, mod.i32.ge_s(get(mod, sp), get(mod, byteLen))),
                                                    set(mod, b0, loadByte(get(mod, sp))),
                                                    mod.if(
                                                        mod.i32.or(
                                                            mod.i32.ge_u(get(mod, b0), c(mod, 128)),
                                                            mod.i32.eqz(
                                                                mod.i32.and(
                                                                    mod.i32.shr_u(
                                                                        mod.i32.load(
                                                                            0, 0,
                                                                            mod.i32.add(get(mod, gExitClsPtr), mod.i32.shl(mod.i32.shr_u(get(mod, b0), c(mod, 5)), c(mod, 2))),
                                                                        ),
                                                                        mod.i32.and(get(mod, b0), c(mod, 31)),
                                                                    ),
                                                                    c(mod, 1),
                                                                ),
                                                            ),
                                                        ),
                                                        mod.block(null, [
                                                            set(mod, sp, mod.i32.add(get(mod, sp), c(mod, 1))),
                                                            mod.br(spLp),
                                                        ], binaryen.none),
                                                        mod.block(null, [
                                                            set(mod, curGen, mod.i32.add(get(mod, curGen), c(mod, 1))),
                                                            emitResetWorkSaves(),
                                                            set(mod, tmpI, c(mod, 0)),
                                                            mod.block(gpSavDone, [
                                                                mod.loop(gpSavLp, mod.block(null, [
                                                                    mod.br(gpSavDone, mod.i32.ge_s(get(mod, tmpI), get(mod, startPc))),
                                                                    set(mod, a1, mod.i32.shr_u(mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, tmpI), c(mod, 2)))), c(mod, 3))),
                                                                    mod.if(
                                                                        mod.i32.lt_s(get(mod, a1), get(mod, numSlots)),
                                                                        mod.i32.store(0, 0, mod.i32.add(get(mod, workSaves), mod.i32.shl(get(mod, a1), c(mod, 2))), get(mod, tmpP)),
                                                                    ),
                                                                    set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                                                    mod.br(gpSavLp),
                                                                ], binaryen.none)),
                                                            ], binaryen.none),
                                                            emitAddThread(get(mod, gPlusExitPc), get(mod, sp), currPcs, currSaves, currLen),
                                                        ], binaryen.none),
                                                    ),
                                                ], binaryen.none),
                                                mod.block(null, [
                                                    set(mod, curGen, mod.i32.add(get(mod, curGen), c(mod, 1))),
                                                    emitResetWorkSaves(),
                                                    emitAddThread(c(mod, 0), get(mod, sp), currPcs, currSaves, currLen),
                                                ], binaryen.none),
                                            )]
                                            : [
                                                set(mod, curGen, mod.i32.add(get(mod, curGen), c(mod, 1))),
                                                emitResetWorkSaves(),
                                                emitAddThread(c(mod, 0), get(mod, sp), currPcs, currSaves, currLen),
                                            ]),
                                    ], binaryen.none),
                                ),

                                        // Exact OP_ANY(ANY_FLAG_LOOP) 4-byte SWAR fast-forward (lazySwar mode only):
                                        ...(enableLazySwar ? [mod.if(
                                            mod.i32.and(
                                                mod.i32.and(
                                                    mod.i32.eqz(get(mod, matched)),
                                                    mod.i32.lt_s(mod.i32.add(get(mod, sp), c(mod, 1)), get(mod, byteLen)),
                                                ),
                                                mod.i32.and(
                                                    mod.i32.and(
                                                        mod.i32.ge_s(get(mod, currLen), c(mod, 1)),
                                                        mod.i32.le_s(get(mod, currLen), c(mod, 4)),
                                                    ),
                                                    mod.i32.and(
                                                        mod.i32.ge_s(get(mod, prefixKind), c(mod, PREFIX_BOS)),
                                                        mod.i32.le_s(get(mod, prefixKind), c(mod, PREFIX_LIT)),
                                                    ),
                                                ),
                                            ),
                                            mod.block(null, [
                                                set(mod, ffOk, c(mod, 1)),
                                                set(mod, ffAnyCnt, c(mod, 0)),
                                                set(mod, ffDotAll, c(mod, 0)),
                                                set(mod, ffAsciiSafe, c(mod, 1)),
                                                set(mod, ffExitB0, c(mod, -1)),
                                                set(mod, ffExitB1, c(mod, -1)),
                                                mod.i64.store(0, 0, get(mod, resBuf), mod.i64.const(0, 0)),
                                                mod.i64.store(8, 0, get(mod, resBuf), mod.i64.const(0, 0)),
                                                set(mod, ffMaybePtr, c(mod, 0)),
                                                set(mod, ffHasMaybe, c(mod, 0)),
                                                set(mod, ti, c(mod, 0)),
                                                mod.block(ffChkDone, [
                                                    mod.loop(ffChkLp, mod.block(null, [
                                                        mod.br(ffChkDone, mod.i32.ge_s(get(mod, ti), get(mod, currLen))),
                                                        set(mod, pc, mod.i32.load(0, 0, mod.i32.add(get(mod, currPcs), mod.i32.shl(get(mod, ti), c(mod, 2))))),
                                                        set(mod, insnWord, mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, pc), c(mod, 2))))),
                                                        set(mod, op, mod.i32.and(get(mod, insnWord), c(mod, INSN_OP_MASK))),
                                                        mod.if(
                                                            mod.i32.eq(
                                                                mod.i32.and(get(mod, insnWord), c(mod, INSN_OP_MASK | ANY_FLAG_LOOP)),
                                                                c(mod, OP_ANY | ANY_FLAG_LOOP),
                                                            ),
                                                            mod.block(null, [
                                                                set(mod, ffAnyCnt, mod.i32.add(get(mod, ffAnyCnt), c(mod, 1))),
                                                                set(mod, ffDotAll, mod.i32.and(mod.i32.shr_u(get(mod, insnWord), c(mod, 3)), c(mod, 1))),
                                                                mod.if(
                                                                    mod.i32.gt_s(get(mod, ffAnyCnt), c(mod, 1)),
                                                                    mod.block(null, [set(mod, ffOk, c(mod, 0)), mod.br(ffChkDone)], binaryen.none),
                                                                ),
                                                            ], binaryen.none),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, op), c(mod, OP_CHAR)),
                                                            mod.block(null, [
                                                                set(mod, a1, mod.i32.shr_u(get(mod, insnWord), c(mod, 4))),
                                                                set(mod, a2, mod.i32.and(mod.i32.shr_u(get(mod, insnWord), c(mod, 3)), c(mod, 1))),
                                                                mod.if(
                                                                    mod.i32.lt_u(get(mod, a1), c(mod, 128)),
                                                                    mod.if(
                                                                        mod.i32.and(
                                                                            get(mod, a2),
                                                                            mod.i32.or(
                                                                                mod.i32.and(mod.i32.ge_s(get(mod, a1), c(mod, 65)), mod.i32.le_s(get(mod, a1), c(mod, 90))),
                                                                                mod.i32.and(mod.i32.ge_s(get(mod, a1), c(mod, 97)), mod.i32.le_s(get(mod, a1), c(mod, 122))),
                                                                            ),
                                                                        ),
                                                                        mod.block(null, [
                                                                            set(mod, tmpW1, mod.i32.shl(c(mod, 1), mod.i32.and(get(mod, a1), c(mod, 31)))),
                                                                            mod.i32.store(8, 0, get(mod, resBuf), mod.i32.or(mod.i32.load(8, 0, get(mod, resBuf)), get(mod, tmpW1))),
                                                                            mod.i32.store(12, 0, get(mod, resBuf), mod.i32.or(mod.i32.load(12, 0, get(mod, resBuf)), get(mod, tmpW1))),
                                                                            mod.if(
                                                                                mod.i32.eq(mod.i32.or(get(mod, a1), c(mod, 32)), mod.i32.or(get(mod, ffExitB0), c(mod, 32))),
                                                                                set(mod, ffExitB1, c(mod, -1)),
                                                                            ),
                                                                        ], binaryen.none),
                                                                        mod.block(null, [
                                                                            // Detect unique 2-byte literal exit (e.g. `-->`, `end`) for false-hit skipping
                                                                            mod.if(
                                                                                mod.i32.lt_s(get(mod, ffExitB0), c(mod, 0)),
                                                                                mod.if(
                                                                                    mod.i32.and(
                                                                                        mod.i64.eqz(mod.i64.or(mod.i64.load(0, 0, get(mod, resBuf)), mod.i64.load(8, 0, get(mod, resBuf)))),
                                                                                        mod.i32.lt_s(mod.i32.add(get(mod, pc), c(mod, 1)), get(mod, progLen)),
                                                                                    ),
                                                                                    mod.block(null, [
                                                                                        set(mod, tmpW1, mod.i32.load(4, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, pc), c(mod, 2))))),
                                                                                        mod.if(
                                                                                            mod.i32.and(
                                                                                                mod.i32.eqz(mod.i32.and(get(mod, tmpW1), c(mod, INSN_OP_MASK | 8))),
                                                                                                mod.i32.lt_u(mod.i32.shr_u(get(mod, tmpW1), c(mod, 4)), c(mod, 128)),
                                                                                            ),
                                                                                            mod.block(null, [
                                                                                                set(mod, ffExitB0, get(mod, a1)),
                                                                                                set(mod, ffExitB1, mod.i32.shr_u(get(mod, tmpW1), c(mod, 4))),
                                                                                            ], binaryen.none),
                                                                                        ),
                                                                                    ], binaryen.none),
                                                                                ),
                                                                                mod.if(
                                                                                    mod.i32.eq(get(mod, a1), get(mod, ffExitB0)),
                                                                                    set(mod, ffExitB1, c(mod, -1)),
                                                                                ),
                                                                            ),
                                                                            emitSetStopBit(a1),
                                                                        ], binaryen.none),
                                                                    ),
                                                                    set(mod, ffAsciiSafe, c(mod, 0)),
                                                                ),
                                                            ], binaryen.none),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, op), c(mod, OP_CLASS)),
                                                            mod.block(null, [
                                                                set(mod, tmpP, mod.i32.add(get(mod, clsBase), mod.i32.shr_u(get(mod, insnWord), c(mod, 4)))),
                                                                mod.if(
                                                                    mod.i32.and(mod.i32.shr_u(get(mod, insnWord), c(mod, 3)), c(mod, 1)),
                                                                    mod.block(null, [
                                                                        set(mod, ffAsciiSafe, c(mod, 0)),
                                                                        set(mod, ffExitB1, c(mod, -1)),
                                                                        mod.i64.store(0, 0, get(mod, resBuf), mod.i64.or(mod.i64.load(0, 0, get(mod, resBuf)), mod.i64.xor(mod.i64.load(0, 0, get(mod, tmpP)), mod.i64.const(-1, -1)))),
                                                                        mod.i64.store(8, 0, get(mod, resBuf), mod.i64.or(mod.i64.load(8, 0, get(mod, resBuf)), mod.i64.xor(mod.i64.load(8, 0, get(mod, tmpP)), mod.i64.const(-1, -1)))),
                                                                    ], binaryen.none),
                                                                    mod.block(null, [
                                                                        mod.if(
                                                                            mod.i32.ne(mod.i32.load(16, 0, get(mod, tmpP)), c(mod, 0)),
                                                                            set(mod, ffAsciiSafe, c(mod, 0)),
                                                                        ),
                                                                        // Detect self-looping positive class (e.g. `\s*` before `-->`):
                                                                        //   prog[pc-1] = OP_SPLIT(pc, exitPc) or OP_SPLIT(exitPc, pc)
                                                                        //   prog[pc+1] = OP_JMP(pc-1)
                                                                        //   exitPc (after skipping any OP_SAVE) is OP_CHAR/OP_CLASS in currPcs
                                                                        set(mod, ffMaybeExit, c(mod, -1)),
                                                                        mod.if(
                                                                            mod.i32.and(
                                                                                mod.i32.eqz(get(mod, ffHasMaybe)),
                                                                                mod.i32.and(
                                                                                    mod.i32.ge_s(get(mod, pc), c(mod, 1)),
                                                                                    mod.i32.lt_s(mod.i32.add(get(mod, pc), c(mod, 1)), get(mod, progLen)),
                                                                                ),
                                                                            ),
                                                                            mod.block(null, [
                                                                                set(mod, tmpW1, mod.i32.load(4, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, pc), c(mod, 2))))),
                                                                                set(mod, tmpW2, mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(mod.i32.sub(get(mod, pc), c(mod, 1)), c(mod, 2))))),
                                                                                mod.if(
                                                                                    mod.i32.and(
                                                                                        mod.i32.and(
                                                                                            mod.i32.eq(mod.i32.and(get(mod, tmpW1), c(mod, INSN_OP_MASK)), c(mod, OP_JMP)),
                                                                                            mod.i32.eq(mod.i32.shr_s(get(mod, tmpW1), c(mod, 3)), mod.i32.sub(get(mod, pc), c(mod, 1))),
                                                                                        ),
                                                                                        mod.i32.eq(mod.i32.and(get(mod, tmpW2), c(mod, INSN_OP_MASK)), c(mod, OP_SPLIT)),
                                                                                    ),
                                                                                    mod.block(null, [
                                                                                        set(mod, a1, mod.i32.and(mod.i32.shr_u(get(mod, tmpW2), c(mod, 3)), c(mod, SPLIT_TARGET_MASK))),
                                                                                        set(mod, a2, mod.i32.and(mod.i32.shr_u(get(mod, tmpW2), c(mod, 17)), c(mod, SPLIT_TARGET_MASK))),
                                                                                        mod.if(
                                                                                            mod.i32.and(mod.i32.eq(get(mod, a1), get(mod, pc)), mod.i32.ne(get(mod, a2), get(mod, pc))),
                                                                                            set(mod, ffMaybeExit, get(mod, a2)),
                                                                                            mod.if(
                                                                                                mod.i32.and(mod.i32.eq(get(mod, a2), get(mod, pc)), mod.i32.ne(get(mod, a1), get(mod, pc))),
                                                                                                set(mod, ffMaybeExit, get(mod, a1)),
                                                                                            ),
                                                                                        ),
                                                                                        mod.if(
                                                                                            mod.i32.ge_s(get(mod, ffMaybeExit), c(mod, 0)),
                                                                                            mod.block(ffSavDone, [
                                                                                                mod.loop(ffSavLp, mod.block(null, [
                                                                                                    mod.br(ffSavDone, mod.i32.ge_s(get(mod, ffMaybeExit), get(mod, progLen))),
                                                                                                    mod.br(
                                                                                                        ffSavDone,
                                                                                                        mod.i32.ne(
                                                                                                            mod.i32.and(mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, ffMaybeExit), c(mod, 2)))), c(mod, INSN_OP_MASK)),
                                                                                                            c(mod, OP_SAVE),
                                                                                                        ),
                                                                                                    ),
                                                                                                    set(mod, ffMaybeExit, mod.i32.add(get(mod, ffMaybeExit), c(mod, 1))),
                                                                                                    mod.br(ffSavLp),
                                                                                                ], binaryen.none)),
                                                                                            ], binaryen.none),
                                                                                        ),
                                                                                        mod.if(
                                                                                            mod.i32.and(mod.i32.ge_s(get(mod, ffMaybeExit), c(mod, 0)), mod.i32.lt_s(get(mod, ffMaybeExit), get(mod, progLen))),
                                                                                            mod.block(null, [
                                                                                                set(mod, tmpW1, mod.i32.and(mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, ffMaybeExit), c(mod, 2)))), c(mod, INSN_OP_MASK))),
                                                                                                mod.if(
                                                                                                    mod.i32.or(mod.i32.eq(get(mod, tmpW1), c(mod, OP_CHAR)), mod.i32.eq(get(mod, tmpW1), c(mod, OP_CLASS))),
                                                                                                    mod.block(null, [
                                                                                                        set(mod, tmpI, c(mod, 0)),
                                                                                                        mod.block(ffExDone, [
                                                                                                            mod.loop(ffExLp, mod.block(null, [
                                                                                                                mod.br(ffExDone, mod.i32.ge_s(get(mod, tmpI), get(mod, currLen))),
                                                                                                                mod.if(
                                                                                                                    mod.i32.eq(
                                                                                                                        mod.i32.load(0, 0, mod.i32.add(get(mod, currPcs), mod.i32.shl(get(mod, tmpI), c(mod, 2)))),
                                                                                                                        get(mod, ffMaybeExit),
                                                                                                                    ),
                                                                                                                    mod.block(null, [
                                                                                                                        set(mod, ffHasMaybe, c(mod, 1)),
                                                                                                                        mod.br(ffExDone),
                                                                                                                    ], binaryen.none),
                                                                                                                ),
                                                                                                                set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                                                                                                mod.br(ffExLp),
                                                                                                            ], binaryen.none)),
                                                                                                        ], binaryen.none),
                                                                                                    ], binaryen.none),
                                                                                                ),
                                                                                            ], binaryen.none),
                                                                                        ),
                                                                                    ], binaryen.none),
                                                                                ),
                                                                            ], binaryen.none),
                                                                        ),
                                                                        mod.if(
                                                                            mod.i32.and(get(mod, ffHasMaybe), mod.i32.ge_s(get(mod, ffMaybeExit), c(mod, 0))),
                                                                            set(mod, ffMaybePtr, get(mod, tmpP)),
                                                                            mod.block(null, [
                                                                                set(mod, ffExitB1, c(mod, -1)),
                                                                                mod.i64.store(0, 0, get(mod, resBuf), mod.i64.or(mod.i64.load(0, 0, get(mod, resBuf)), mod.i64.load(0, 0, get(mod, tmpP)))),
                                                                                mod.i64.store(8, 0, get(mod, resBuf), mod.i64.or(mod.i64.load(8, 0, get(mod, resBuf)), mod.i64.load(8, 0, get(mod, tmpP)))),
                                                                            ], binaryen.none),
                                                                        ),
                                                                    ], binaryen.none),
                                                                ),
                                                            ], binaryen.none),
                                                            mod.block(null, [set(mod, ffOk, c(mod, 0)), mod.br(ffChkDone)], binaryen.none),
                                                        ))),
                                                        set(mod, ti, mod.i32.add(get(mod, ti), c(mod, 1))),
                                                        mod.br(ffChkLp),
                                                    ], binaryen.none)),
                                                ], binaryen.none),

                                                mod.if(
                                                    mod.i32.and(get(mod, ffOk), mod.i32.eq(get(mod, ffAnyCnt), c(mod, 1))),
                                                    mod.block(null, [
                                                        mod.if(
                                                            mod.i32.or(mod.i32.eqz(get(mod, ffDotAll)), mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOL))),
                                                            mod.block(null, [
                                                                mod.i32.store(0, 0, get(mod, resBuf), mod.i32.or(mod.i32.load(0, 0, get(mod, resBuf)), c(mod, 1 << 10))),
                                                                mod.if(mod.i32.eq(get(mod, ffExitB0), c(mod, 10)), set(mod, ffExitB1, c(mod, -1))),
                                                            ], binaryen.none),
                                                        ),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_LIT)),
                                                            mod.if(
                                                                mod.i32.lt_u(get(mod, pfxB0), c(mod, 128)),
                                                                mod.if(
                                                                    get(mod, pfxB0Ci),
                                                                    mod.block(null, [
                                                                        set(mod, tmpW1, mod.i32.shl(c(mod, 1), mod.i32.and(get(mod, pfxB0), c(mod, 31)))),
                                                                        mod.i32.store(8, 0, get(mod, resBuf), mod.i32.or(mod.i32.load(8, 0, get(mod, resBuf)), get(mod, tmpW1))),
                                                                        mod.i32.store(12, 0, get(mod, resBuf), mod.i32.or(mod.i32.load(12, 0, get(mod, resBuf)), get(mod, tmpW1))),
                                                                        mod.if(
                                                                            mod.i32.eq(mod.i32.or(get(mod, ffExitB0), c(mod, 32)), get(mod, pfxB0)),
                                                                            set(mod, ffExitB1, c(mod, -1)),
                                                                        ),
                                                                    ], binaryen.none),
                                                                    mod.block(null, [
                                                                        emitSetStopBit(pfxB0),
                                                                        mod.if(mod.i32.eq(get(mod, ffExitB0), get(mod, pfxB0)), set(mod, ffExitB1, c(mod, -1))),
                                                                    ], binaryen.none),
                                                                ),
                                                                set(mod, ffAsciiSafe, c(mod, 0)),
                                                            ),
                                                        ),
                                                        mod.if(
                                                            mod.i32.and(get(mod, ffHasMaybe), mod.i32.ge_s(get(mod, ffExitB1), c(mod, 0))),
                                                            mod.if(
                                                                emitTestMemBit128(ffMaybePtr, ffExitB0),
                                                                set(mod, ffExitB1, c(mod, -1)),
                                                            ),
                                                        ),
                                                        emitExtractSmallSetMem(resBuf, null, stopCnt, stopB0, stopB1, stopB2),
                                                        set(mod, ffP, get(mod, sp)),
                                                        set(mod, ffNonAsciiMask, mod.if(get(mod, ffAsciiSafe), c(mod, 0), c(mod, ASCII_MASK))),
                                                        mod.block(ffScanDone, [
                                                            // Branchless 4-byte SWAR scan for 1..3 distinct ASCII stop bytes
                                                            mod.if(
                                                                mod.i32.and(mod.i32.ge_s(get(mod, stopCnt), c(mod, 1)), mod.i32.le_s(get(mod, stopCnt), c(mod, 3))),
                                                                mod.block(ffSwarTail, [
                                                                    mod.loop(ffSwarLp, mod.block(null, [
                                                                        mod.br(ffSwarTail, mod.i32.gt_s(get(mod, ffP), get(mod, swarEnd))),
                                                                        set(mod, swarW, mod.i32.load(0, 0, mod.i32.add(get(mod, inputBase), get(mod, ffP)))),
                                                                        set(mod, swarX, mod.i32.xor(get(mod, swarW), get(mod, stopB0))),
                                                                        set(
                                                                            mod,
                                                                            swarHz,
                                                                            mod.i32.or(
                                                                                mod.i32.and(mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)), mod.i32.xor(get(mod, swarX), c(mod, -1))),
                                                                                mod.i32.and(get(mod, swarW), get(mod, ffNonAsciiMask)),
                                                                            ),
                                                                        ),
                                                                        set(mod, swarX, mod.i32.xor(get(mod, swarW), get(mod, stopB1))),
                                                                        set(mod, swarHz, mod.i32.or(get(mod, swarHz), mod.i32.and(mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)), mod.i32.xor(get(mod, swarX), c(mod, -1))))),
                                                                        set(mod, swarX, mod.i32.xor(get(mod, swarW), get(mod, stopB2))),
                                                                        set(
                                                                            mod,
                                                                            swarHz,
                                                                            mod.i32.and(
                                                                                mod.i32.or(get(mod, swarHz), mod.i32.and(mod.i32.sub(get(mod, swarX), c(mod, SWAR_ONES)), mod.i32.xor(get(mod, swarX), c(mod, -1)))),
                                                                                c(mod, ASCII_MASK),
                                                                            ),
                                                                        ),
                                                                        mod.if(
                                                                            mod.i32.ne(get(mod, swarHz), c(mod, 0)),
                                                                            mod.block(null, [
                                                                                set(mod, ffP, mod.i32.add(get(mod, ffP), emitSwarFirstLane())),
                                                                                mod.if(
                                                                                    mod.i32.and(
                                                                                        mod.i32.and(mod.i32.ge_s(get(mod, ffExitB1), c(mod, 0)), mod.i32.eq(loadByte(get(mod, ffP)), get(mod, ffExitB0))),
                                                                                        mod.i32.and(
                                                                                            mod.i32.lt_s(mod.i32.add(get(mod, ffP), c(mod, 1)), get(mod, byteLen)),
                                                                                            mod.i32.ne(loadByte(mod.i32.add(get(mod, ffP), c(mod, 1))), get(mod, ffExitB1)),
                                                                                        ),
                                                                                    ),
                                                                                    mod.block(null, [
                                                                                        set(mod, ffP, mod.i32.add(get(mod, ffP), c(mod, 1))),
                                                                                        mod.br(ffSwarLp),
                                                                                    ], binaryen.none),
                                                                                    mod.br(ffScanDone),
                                                                                ),
                                                                            ], binaryen.none),
                                                                        ),
                                                                        set(mod, ffP, mod.i32.add(get(mod, ffP), c(mod, 4))),
                                                                        mod.br(ffSwarLp),
                                                                    ], binaryen.none)),
                                                                ], binaryen.none),
                                                            ),
                                                            // Scalar tail / general bitset fallback
                                                            mod.loop(ffScanLp, mod.block(null, [
                                                                mod.br(ffScanDone, mod.i32.ge_s(get(mod, ffP), get(mod, byteLen))),
                                                                set(mod, b0, loadByte(get(mod, ffP))),
                                                                mod.if(
                                                                    mod.i32.ge_u(get(mod, b0), c(mod, 128)),
                                                                    mod.br(ffScanDone, mod.i32.eqz(get(mod, ffAsciiSafe))),
                                                                    mod.br(ffScanDone, emitTestMemBit128(resBuf, b0)),
                                                                ),
                                                                set(mod, ffP, mod.i32.add(get(mod, ffP), c(mod, 1))),
                                                                mod.br(ffScanLp),
                                                            ], binaryen.none)),
                                                        ], binaryen.none),
                                                        // Walk backwards from hitP - 1 skipping `maybe` bytes and aligning to UTF-8 char start
                                                        mod.if(
                                                            mod.i32.gt_s(get(mod, ffP), mod.i32.add(get(mod, sp), c(mod, 1))),
                                                            mod.block(null, [
                                                                set(mod, ffLastClean, mod.i32.sub(get(mod, ffP), c(mod, 1))),
                                                                mod.if(
                                                                    get(mod, ffHasMaybe),
                                                                    mod.block(ffBackDone, [
                                                                        mod.loop(ffBackLp, mod.block(null, [
                                                                            mod.br(ffBackDone, mod.i32.le_s(get(mod, ffLastClean), get(mod, sp))),
                                                                            set(mod, b0, loadByte(get(mod, ffLastClean))),
                                                                            mod.br(ffBackDone, mod.i32.ge_u(get(mod, b0), c(mod, 128))),
                                                                            mod.br(ffBackDone, mod.i32.eqz(emitTestMemBit128(ffMaybePtr, b0))),
                                                                            set(mod, ffLastClean, mod.i32.sub(get(mod, ffLastClean), c(mod, 1))),
                                                                            mod.br(ffBackLp),
                                                                        ], binaryen.none)),
                                                                    ], binaryen.none),
                                                                ),
                                                                set(mod, tmpI, c(mod, 0)),
                                                                mod.block(ffUtfDone, [
                                                                    mod.loop(ffUtfLp, mod.block(null, [
                                                                        mod.br(ffUtfDone, mod.i32.or(mod.i32.ge_s(get(mod, tmpI), c(mod, 3)), mod.i32.le_s(get(mod, ffLastClean), get(mod, sp)))),
                                                                        mod.br(ffUtfDone, mod.i32.ne(mod.i32.and(loadByte(get(mod, ffLastClean)), c(mod, 0xC0)), c(mod, 0x80))),
                                                                        mod.br(ffUtfDone, mod.i32.eqz(mod.i32.and(loadByte(mod.i32.sub(get(mod, ffLastClean), c(mod, 1))), c(mod, 0x80)))),
                                                                        set(mod, ffLastClean, mod.i32.sub(get(mod, ffLastClean), c(mod, 1))),
                                                                        set(mod, tmpI, mod.i32.add(get(mod, tmpI), c(mod, 1))),
                                                                        mod.br(ffUtfLp),
                                                                    ], binaryen.none)),
                                                                ], binaryen.none),
                                                                mod.if(
                                                                    mod.i32.gt_s(get(mod, ffLastClean), get(mod, sp)),
                                                                    set(mod, sp, get(mod, ffLastClean)),
                                                                ),
                                                            ], binaryen.none),
                                                        ),
                                                    ], binaryen.none),
                                                ),
                                            ], binaryen.none),
                                        )] : []),

                                        set(mod, nextLen, c(mod, 0)),
                                        set(mod, curGen, mod.i32.add(get(mod, curGen), c(mod, 1))),
                                        mod.if(
                                            mod.i32.lt_s(get(mod, sp), get(mod, byteLen)),
                                            mod.block(null, [
                                                emitDecodeUtf8At(mod, inputBase, byteLen, sp, curCp, curStep, b0, b1, b2, b3),
                                                set(mod, nextSp, mod.i32.add(get(mod, sp), get(mod, curStep))),
                                            ], binaryen.none),
                                            mod.block(null, [
                                                set(mod, curCp, c(mod, -1)),
                                                set(mod, nextSp, mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                            ], binaryen.none),
                                        ),

                                        set(mod, ti, c(mod, 0)),
                                        mod.block(tiDone, [
                                            mod.loop(tiLp, mod.block(null, [
                                                mod.br(tiDone, mod.i32.ge_s(get(mod, ti), get(mod, currLen))),
                                                set(mod, pc, mod.i32.load(0, 0, mod.i32.add(get(mod, currPcs), mod.i32.shl(get(mod, ti), c(mod, 2))))),
                                                set(mod, insnWord, mod.i32.load(0, 0, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, pc), c(mod, 2))))),
                                                set(mod, op, mod.i32.and(get(mod, insnWord), c(mod, INSN_OP_MASK))),
                                                mod.if(
                                                    mod.i32.eq(get(mod, op), c(mod, OP_MATCH)),
                                                    mod.block(null, [
                                                        set(mod, matched, c(mod, 1)),
                                                        set(mod, copySrc, mod.i32.add(get(mod, currSaves), mod.i32.mul(get(mod, ti), get(mod, savesBytes)))),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, numCaps), c(mod, 1)),
                                                            mod.i64.store(0, 0, get(mod, bestSaves), mod.i64.load(0, 0, get(mod, copySrc))),
                                                            mod.mem.copy(get(mod, bestSaves), get(mod, copySrc), get(mod, savesBytes)),
                                                        ),
                                                        mod.br(tiDone),
                                                    ], binaryen.none),
                                                    mod.if(
                                                        mod.i32.lt_s(get(mod, sp), get(mod, byteLen)),
                                                        mod.block(null, [
                                                            set(mod, a1, mod.i32.shr_u(get(mod, insnWord), c(mod, 4))),
                                                            set(mod, a2, mod.i32.and(mod.i32.shr_u(get(mod, insnWord), c(mod, 3)), c(mod, 1))),
                                                            evalConsume,
                                                            mod.if(
                                                                get(mod, didMatch),
                                                                mod.block(null, [
                                                                    emitCopySaves(
                                                                        get(mod, workSaves),
                                                                        mod.i32.add(get(mod, currSaves), mod.i32.mul(get(mod, ti), get(mod, savesBytes))),
                                                                    ),
                                                                    emitAddThread(
                                                                        mod.i32.add(get(mod, pc), c(mod, 1)),
                                                                        get(mod, nextSp),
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

                                        // Fast skip when no threads survived: loop back with currLen = 0 to find next candidate
                                        mod.if(
                                            mod.i32.eqz(get(mod, nextLen)),
                                            mod.block(null, [
                                                mod.br(spDone, get(mod, matched)),
                                                set(mod, currLen, c(mod, 0)),
                                                set(mod, sp, get(mod, nextSp)),
                                                mod.br(spLp),
                                            ], binaryen.none),
                                            // Active threads carried over into next: optionally spawn new start thread at nextSp
                                            mod.block(null, [
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.and(mod.i32.eqz(get(mod, matched)), mod.i32.lt_s(get(mod, sp), get(mod, byteLen))),
                                                        mod.i32.or(
                                                            mod.i32.ge_s(get(mod, startPc), get(mod, progLen)),
                                                            mod.i32.ne(
                                                                mod.i32.load(0, 0, mod.i32.add(get(mod, visitedGen), mod.i32.shl(get(mod, startPc), c(mod, 2)))),
                                                                get(mod, curGen),
                                                            ),
                                                        ),
                                                    ),
                                                    mod.block(null, [
                                                        set(mod, candP, get(mod, nextSp)),
                                                        set(mod, canSpawn, c(mod, 0)),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_NONE)),
                                                            set(mod, canSpawn, c(mod, 1)),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOL)),
                                                            mod.if(
                                                                mod.i32.eq(get(mod, curCp), c(mod, 10)),
                                                                mod.if(
                                                                    mod.i32.gt_s(get(mod, prefixLen), c(mod, 0)),
                                                                    mod.if(
                                                                        mod.i32.le_s(mod.i32.add(get(mod, candP), get(mod, prefixLen)), get(mod, byteLen)),
                                                                        emitMatchesPrefixLitAt(candP, 0, canSpawn),
                                                                    ),
                                                                    mod.if(
                                                                        get(mod, prefixHasCls),
                                                                        mod.if(
                                                                            mod.i32.lt_s(get(mod, candP), get(mod, byteLen)),
                                                                            emitMatchesPrefixClassAt(candP, canSpawn),
                                                                        ),
                                                                        set(mod, canSpawn, c(mod, 1)),
                                                                    ),
                                                                ),
                                                            ),
                                                        mod.if(
                                                            mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_LIT)),
                                                            mod.if(
                                                                mod.i32.le_s(mod.i32.add(get(mod, candP), get(mod, prefixLen)), get(mod, byteLen)),
                                                                mod.if(
                                                                    mod.i32.eq(mod.i32.or(loadByte(get(mod, candP)), get(mod, pfxB0OrByte)), get(mod, pfxB0)),
                                                                    mod.if(
                                                                        mod.i32.le_s(get(mod, prefixLen), c(mod, 1)),
                                                                        set(mod, canSpawn, c(mod, 1)),
                                                                        emitMatchesPrefixLitAt(candP, 1, canSpawn),
                                                                    ),
                                                                ),
                                                            ),
                                                        mod.if(
                                                            enableClassSwar
                                                                ? mod.i32.or(
                                                                    mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_CLASS)),
                                                                    mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_BOS_CLASS)),
                                                                )
                                                                : mod.i32.eq(get(mod, prefixKind), c(mod, PREFIX_CLASS)),
                                                            mod.if(
                                                                mod.i32.lt_s(get(mod, candP), get(mod, byteLen)),
                                                                emitMatchesPrefixClassAt(candP, canSpawn),
                                                            ),
                                                        )))),
                                                        mod.if(
                                                            get(mod, canSpawn),
                                                            mod.block(null, [
                                                                emitResetWorkSaves(),
                                                                emitAddThread(c(mod, 0), get(mod, candP), nextPcs, nextSaves, nextLen),
                                                            ], binaryen.none),
                                                        ),
                                                    ], binaryen.none),
                                                ),
                                                // Swap curr <-> next buffers (transient within this call)
                                                set(mod, tmpP, get(mod, currPcs)),
                                                set(mod, currPcs, get(mod, nextPcs)),
                                                set(mod, nextPcs, get(mod, tmpP)),
                                                set(mod, tmpP, get(mod, currSaves)),
                                                set(mod, currSaves, get(mod, nextSaves)),
                                                set(mod, nextSaves, get(mod, tmpP)),
                                                set(mod, currLen, get(mod, nextLen)),
                                                set(mod, sp, get(mod, nextSp)),
                                                mod.br(spLp),
                                            ], binaryen.none),
                                        ),
                                    ], binaryen.none)),
                                ], binaryen.none),
                        ),

                        // Persist updated curGen only when scratch was initialized AND mutable (never mutate read-only static NFAs)
                        mod.if(
                            mod.i32.and(mod.i32.ne(get(mod, currPcs), c(mod, 0)), mod.i32.ne(get(mod, scratchOff), c(mod, 0))),
                            mod.i32.store(NFA_OFF_CUR_GEN, 0, get(mod, nfaPtr), get(mod, curGen)),
                        ),

                        // Populate match result struct directly (bestSaves already stores UTF-8 byte offsets!)
                        mod.if(
                            get(mod, matched),
                            mod.block(null, [
                                mod.i32.store(RES_OFF_NUM_CAPS, 0, get(mod, resBuf), get(mod, numCaps)),
                                mod.if(
                                    mod.i32.eq(get(mod, numCaps), c(mod, 1)),
                                    mod.i64.store(RES_OFF_GROUPS, 0, get(mod, resBuf), mod.i64.load(0, 0, get(mod, bestSaves))),
                                    mod.mem.copy(
                                        mod.i32.add(get(mod, resBuf), c(mod, RES_OFF_GROUPS)),
                                        get(mod, bestSaves),
                                        get(mod, savesBytes),
                                    ),
                                ),
                                // Compute nextSearchByte for global search loops:
                                //   non-empty match -> endByte0
                                //   empty match at end -> byteLen + 1
                                //   empty match before end -> endByte0 + utf8Step(endByte0)
                                set(mod, tmpW1, mod.i32.load(RES_OFF_GROUPS, 0, get(mod, resBuf))),
                                set(mod, tmpW2, mod.i32.load(RES_OFF_GROUPS + 4, 0, get(mod, resBuf))),
                                mod.if(
                                    mod.i32.gt_s(get(mod, tmpW2), get(mod, tmpW1)),
                                    mod.i32.store(RES_OFF_NEXT_BYTE, 0, get(mod, resBuf), get(mod, tmpW2)),
                                    mod.if(
                                        mod.i32.ge_s(get(mod, tmpW2), get(mod, byteLen)),
                                        mod.i32.store(RES_OFF_NEXT_BYTE, 0, get(mod, resBuf), mod.i32.add(get(mod, byteLen), c(mod, 1))),
                                        mod.block(null, [
                                            // Compact UTF-8 codepoint step length (1..4) without full codepoint decode
                                            set(mod, b0, loadByte(get(mod, tmpW2))),
                                            set(mod, curStep, c(mod, 1)),
                                            mod.if(
                                                mod.i32.ge_u(get(mod, b0), c(mod, 0xC0)),
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.eq(mod.i32.and(get(mod, b0), c(mod, 0xE0)), c(mod, 0xC0)),
                                                        mod.i32.lt_s(mod.i32.add(get(mod, tmpW2), c(mod, 1)), get(mod, byteLen)),
                                                    ),
                                                    mod.if(
                                                        mod.i32.eq(mod.i32.and(loadByte(mod.i32.add(get(mod, tmpW2), c(mod, 1))), c(mod, 0xC0)), c(mod, 0x80)),
                                                        set(mod, curStep, c(mod, 2)),
                                                    ),
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.eq(mod.i32.and(get(mod, b0), c(mod, 0xF0)), c(mod, 0xE0)),
                                                        mod.i32.lt_s(mod.i32.add(get(mod, tmpW2), c(mod, 2)), get(mod, byteLen)),
                                                    ),
                                                    mod.if(
                                                        mod.i32.and(
                                                            mod.i32.eq(mod.i32.and(loadByte(mod.i32.add(get(mod, tmpW2), c(mod, 1))), c(mod, 0xC0)), c(mod, 0x80)),
                                                            mod.i32.eq(mod.i32.and(loadByte(mod.i32.add(get(mod, tmpW2), c(mod, 2))), c(mod, 0xC0)), c(mod, 0x80)),
                                                        ),
                                                        set(mod, curStep, c(mod, 3)),
                                                    ),
                                                mod.if(
                                                    mod.i32.and(
                                                        mod.i32.eq(mod.i32.and(get(mod, b0), c(mod, 0xF8)), c(mod, 0xF0)),
                                                        mod.i32.lt_s(mod.i32.add(get(mod, tmpW2), c(mod, 3)), get(mod, byteLen)),
                                                    ),
                                                    mod.if(
                                                        mod.i32.and(
                                                            mod.i32.eq(mod.i32.and(loadByte(mod.i32.add(get(mod, tmpW2), c(mod, 1))), c(mod, 0xC0)), c(mod, 0x80)),
                                                            mod.i32.and(
                                                                mod.i32.eq(mod.i32.and(loadByte(mod.i32.add(get(mod, tmpW2), c(mod, 2))), c(mod, 0xC0)), c(mod, 0x80)),
                                                                mod.i32.eq(mod.i32.and(loadByte(mod.i32.add(get(mod, tmpW2), c(mod, 3))), c(mod, 0xC0)), c(mod, 0x80)),
                                                            ),
                                                        ),
                                                        set(mod, curStep, c(mod, 4)),
                                                    ),
                                                ))),
                                            ),
                                            mod.i32.store(
                                                RES_OFF_NEXT_BYTE, 0, get(mod, resBuf),
                                                mod.i32.add(get(mod, tmpW2), get(mod, curStep)),
                                            ),
                                        ], binaryen.none),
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

/**
 * Generate the tier-0 (`lean`) variant of `__regex_exec_compiled(nfaPtr: i32,
 * inputPtr: i32, startByte: i32) -> i32` (still named `"__regex_exec_compiled"`,
 * same signature, calling only `__alloc`). Omits all 3 extended fast paths
 * (`classSwar`, `greedyPlus`, `lazySwar`) for static-NFA-only modules whose
 * `nfaBlobFeatureMask` is `0`.
 */
export function generateRegexExecCompiledLean(mod: binaryen.Module): void {
    generateRegexExecCompiled(mod, { lean: true });
}

/**
 * Generate the tier-1 (`cls`) variant of `__regex_exec_compiled(nfaPtr: i32,
 * inputPtr: i32, startByte: i32) -> i32` (still named `"__regex_exec_compiled"`,
 * same signature, calling only `__alloc`). Keeps `classSwar` (`PREFIX_BOS_CLASS`
 * and alternation `PREFIX_CLASS` small-set SWAR) while omitting `greedyPlus`
 * and `lazySwar`.
 */
export function generateRegexExecCompiledCls(mod: binaryen.Module): void {
    generateRegexExecCompiled(mod, { classSwar: true, greedyPlus: false, lazySwar: false });
}

/**
 * Generate the tier-2 (`nolazy`) variant of `__regex_exec_compiled(nfaPtr: i32,
 * inputPtr: i32, startByte: i32) -> i32` (still named `"__regex_exec_compiled"`,
 * same signature, calling only `__alloc`). Keeps `classSwar` and `greedyPlus`
 * while omitting the `lazySwar` (`OP_ANY | ANY_FLAG_LOOP` SWAR) fast path.
 */
export function generateRegexExecCompiledNoLazy(mod: binaryen.Module): void {
    generateRegexExecCompiled(mod, { classSwar: true, greedyPlus: true, lazySwar: false });
}

// =============================================================================
// 4. Static NFA Precompiler Helper: `__regex_precompile_static(patPtr) -> Bytes`
// =============================================================================

/**
 * Generate the pure-WASM compile-time helper
 * `__regex_precompile_static(patPtr: i32) -> i32`.
 * Compiles `patPtr` via `__regex_compile`, strips the trailing mutable PikeVM
 * scratch tail so only `[header][prog][clsPool]` (4-byte aligned) remains, sets
 * `scratchOff = 0` and `curGen = 0` while preserving `scratchBytes` in the
 * header, updates `totalBytes` to the stripped immutable size, and returns an
 * Edict `Bytes` `[len: i32][immutableNfaBlob]` (or empty `Bytes` `[0]` on
 * invalid syntax).
 *
 * Calls only `__alloc` and `__regex_compile` (Stage 2 extractable).
 */
export function generateRegexPrecompileStatic(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexCompile(mod);
    const patPtr = 0;
    const L = new LocalAlloc(1);

    const nfaPtr = L.i32();
    const rawBytes = L.i32();
    const paddedBytes = L.i32();
    const outPtr = L.i32();
    const blobPtr = L.i32();

    const body = mod.block(null, [
        set(mod, nfaPtr, mod.call("__regex_compile", [get(mod, patPtr)], binaryen.i32)),
        mod.if(
            mod.i32.eqz(get(mod, nfaPtr)),
            mod.block(null, [
                set(mod, outPtr, mod.call("__alloc", [c(mod, 4)], binaryen.i32)),
                mod.i32.store(0, 0, get(mod, outPtr), c(mod, 0)),
            ], binaryen.none),
            mod.block(null, [
                // rawBytes = scratchOff (= end of [header][prog][clsPool])
                set(mod, rawBytes, mod.i32.load(NFA_OFF_SCRATCH_OFF, 0, get(mod, nfaPtr))),
                set(mod, paddedBytes, mod.i32.and(mod.i32.add(get(mod, rawBytes), c(mod, 3)), c(mod, -4))),
                set(mod, outPtr, mod.call("__alloc", [mod.i32.add(c(mod, 4), get(mod, paddedBytes))], binaryen.i32)),
                mod.i32.store(0, 0, get(mod, outPtr), get(mod, paddedBytes)),
                set(mod, blobPtr, mod.i32.add(get(mod, outPtr), c(mod, 4))),
                mod.if(
                    mod.i32.gt_s(get(mod, paddedBytes), get(mod, rawBytes)),
                    mod.i32.store(
                        0,
                        0,
                        mod.i32.add(get(mod, blobPtr), mod.i32.sub(get(mod, paddedBytes), c(mod, 4))),
                        c(mod, 0),
                    ),
                ),
                mod.mem.copy(get(mod, blobPtr), get(mod, nfaPtr), get(mod, rawBytes)),
                // Mark header as immutable read-only static NFA (scratchBytes at +28 preserved!)
                mod.i32.store(NFA_OFF_TOTAL_BYTES, 0, get(mod, blobPtr), get(mod, paddedBytes)),
                mod.i32.store(NFA_OFF_SCRATCH_OFF, 0, get(mod, blobPtr), c(mod, 0)),
                mod.i32.store(NFA_OFF_CUR_GEN, 0, get(mod, blobPtr), c(mod, 0)),
            ], binaryen.none),
        ),
        get(mod, outPtr),
    ], binaryen.i32);

    mod.addFunction("__regex_precompile_static", binaryen.createType([binaryen.i32]), binaryen.i32, L.vars, body);
}

// =============================================================================
// 5. Internal Precompiled-NFA Execution Helpers (`__regex_*_nfa`, ZERO `__regex_compile`)
// =============================================================================

/**
 * Generate the internal WASM helper `__regex_test_nfa(nfaPtr: i32, inputPtr: i32) -> i32`.
 * Executes a compiled or immutable static NFA without referencing `__regex_compile`.
 * Returns `1` on match, or `0` on no match or invalid NFA (`nfaPtr === 0`).
 */
export function generateRegexTestNfa(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexExecCompiled(mod);
    markNfaEmitted(mod, "__regex_test_nfa");
    const nfaPtr = 0;
    const inputPtr = 1;

    const body = mod.if(
        mod.i32.eqz(get(mod, nfaPtr)),
        c(mod, 0),
        mod.i32.ne(
            mod.call("__regex_exec_compiled", [get(mod, nfaPtr), get(mod, inputPtr), c(mod, 0)], binaryen.i32),
            c(mod, 0),
        ),
    );

    mod.addFunction("__regex_test_nfa", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, [], body);
}

/**
 * Generate the internal WASM helper `__regex_match_nfa(nfaPtr: i32, inputPtr: i32) -> i32`.
 * Executes a compiled or immutable static NFA without referencing `__regex_compile`.
 * Returns the first matched substring as a fresh Edict string, or `""` on no
 * match or invalid NFA (`nfaPtr === 0`).
 */
export function generateRegexMatchNfa(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexExecCompiled(mod);
    markNfaEmitted(mod, "__regex_match_nfa");
    const nfaPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const res = L.i32();
    const outPtr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();

    const body = mod.block(null, [
        set(mod, outPtr, c(mod, 0)),
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfaPtr), get(mod, inputPtr), c(mod, 0)], binaryen.i32)),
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

    mod.addFunction("__regex_match_nfa", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the internal WASM helper `__regex_captures_nfa(nfaPtr: i32, inputPtr: i32) -> i32`.
 * Executes a compiled or immutable static NFA without referencing `__regex_compile`.
 * Returns a growable Edict `Array<String>` `[fullMatch, g1, ...]` for the first
 * match, or `[]` on no match or invalid NFA (`nfaPtr === 0`).
 */
export function generateRegexCapturesNfa(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexExecCompiled(mod);
    markNfaEmitted(mod, "__regex_captures_nfa");
    const nfaPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("caps");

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
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfaPtr), get(mod, inputPtr), c(mod, 0)], binaryen.i32)),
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

    mod.addFunction("__regex_captures_nfa", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the internal WASM helper
 * `__regex_captures_at_nfa(nfaPtr: i32, inputPtr: i32, startIndex: i32) -> i32`.
 * Executes a compiled or immutable static NFA at or after UTF-16 `startIndex`
 * without referencing `__regex_compile`. Returns `[]` on invalid NFA
 * (`nfaPtr === 0`), out-of-bounds `startIndex`, or no match.
 */
export function generateRegexCapturesAtNfa(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexExecCompiled(mod);
    markNfaEmitted(mod, "__regex_captures_at_nfa");
    const nfaPtr = 0;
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
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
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
                        set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfaPtr), get(mod, inputPtr), get(mod, bi)], binaryen.i32)),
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
        "__regex_captures_at_nfa",
        binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
        binaryen.i32,
        L.vars,
        body,
    );
}

/**
 * Generate the internal WASM helper `__regex_match_all_nfa(nfaPtr: i32, inputPtr: i32) -> i32`.
 * Executes a compiled or immutable static NFA globally without referencing
 * `__regex_compile`. Runs the first match directly on `nfaPtr` so 0-match calls
 * skip shadow-header cloning completely; only when a second match can follow
 * does it allocate a single 40-byte shadow header + scratch once before the
 * remaining loop iterations. Returns `[]` on invalid NFA (`nfaPtr === 0`) or
 * no match.
 */
export function generateRegexMatchAllNfa(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexExecCompiled(mod);
    markNfaEmitted(mod, "__regex_match_all_nfa");
    const nfaPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("mall");

    const workNfa = L.i32();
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
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfaPtr), get(mod, inputPtr), c(mod, 0)], binaryen.i32)),
                mod.if(
                    mod.i32.ne(get(mod, res), c(mod, 0)),
                    mod.block(null, [
                        set(mod, byteLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                        mod.if(mod.i32.lt_s(get(mod, byteLen), c(mod, 0)), set(mod, byteLen, c(mod, 0))),
                        set(mod, workNfa, c(mod, 0)),
                        mod.block(mDone, [
                            mod.loop(mLp, mod.block(null, [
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
                                mod.br(mDone, mod.i32.gt_s(get(mod, searchByte), get(mod, byteLen))),
                                mod.if(
                                    mod.i32.eqz(get(mod, workNfa)),
                                    emitPrepareLoopNfa(mod, nfaPtr, res, workNfa, tmpNewCap, tmpNewBase),
                                ),
                                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, workNfa), get(mod, inputPtr), get(mod, searchByte)], binaryen.i32)),
                                mod.br(mDone, mod.i32.eqz(get(mod, res))),
                                mod.br(mLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        get(mod, arrPtr),
    ], binaryen.i32);

    mod.addFunction("__regex_match_all_nfa", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the internal WASM helper
 * `__regex_find_all_captures_nfa(nfaPtr: i32, inputPtr: i32) -> i32`.
 * Executes a compiled or immutable static NFA globally without referencing
 * `__regex_compile`. Runs the first match directly on `nfaPtr` so 0-match calls
 * skip shadow-header cloning completely; only when a second match can follow
 * does it allocate a single 40-byte shadow header + scratch once before the
 * remaining loop iterations. Returns `[]` on invalid NFA (`nfaPtr === 0`) or
 * no match.
 */
export function generateRegexFindAllCapturesNfa(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexExecCompiled(mod);
    markNfaEmitted(mod, "__regex_find_all_captures_nfa");
    const nfaPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("fallc");

    const workNfa = L.i32();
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
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfaPtr), get(mod, inputPtr), c(mod, 0)], binaryen.i32)),
                mod.if(
                    mod.i32.ne(get(mod, res), c(mod, 0)),
                    mod.block(null, [
                        set(mod, byteLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                        mod.if(mod.i32.lt_s(get(mod, byteLen), c(mod, 0)), set(mod, byteLen, c(mod, 0))),
                        set(mod, workNfa, c(mod, 0)),
                        mod.block(fDone, [
                            mod.loop(fLp, mod.block(null, [
                                emitBuildCapturesArray(
                                    mod, lbl, inputPtr, res, innerBase, innerPtr, numCaps,
                                    gi, capS, capE, elemPtr, tmpStart, tmpLen,
                                ),
                                emitGrowableArrayPush(
                                    mod, outerPtr, outerLen, outerCap, get(mod, innerPtr),
                                    tmpNewCap, tmpNewBase, tmpNewPtr,
                                ),
                                set(mod, searchByte, mod.i32.load(RES_OFF_NEXT_BYTE, 0, get(mod, res))),
                                mod.br(fDone, mod.i32.gt_s(get(mod, searchByte), get(mod, byteLen))),
                                mod.if(
                                    mod.i32.eqz(get(mod, workNfa)),
                                    emitPrepareLoopNfa(mod, nfaPtr, res, workNfa, tmpNewCap, tmpNewBase),
                                ),
                                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, workNfa), get(mod, inputPtr), get(mod, searchByte)], binaryen.i32)),
                                mod.br(fDone, mod.i32.eqz(get(mod, res))),
                                mod.br(fLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        get(mod, outerPtr),
    ], binaryen.i32);

    mod.addFunction("__regex_find_all_captures_nfa", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the internal WASM helper
 * `__regex_replace_nfa(inputPtr: i32, nfaPtr: i32, replPtr: i32) -> i32`.
 * Note parameter order matches `regexReplace(input, pattern, replacement)`.
 * Executes global replacement without referencing `__regex_compile`. Runs the
 * first match directly on `nfaPtr` and returns `inputPtr` unchanged with zero
 * allocations and zero copies when `nfaPtr === 0` or on 0 matches (Edict
 * strings are immutable). On match 1, scans `replPtr` once for `$` so `$`-free
 * replacements use a single bulk `memory.copy` (or zero ops for `""`), and only
 * prepares the loop shadow NFA once when a second match can follow.
 */
export function generateRegexReplaceNfa(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) ensureRegexExecCompiled(mod);
    markNfaEmitted(mod, "__regex_replace_nfa");
    const inputPtr = 0;
    const nfaPtr = 1;
    const replPtr = 2;
    const L = new LocalAlloc(3);
    const lbl = new LabelGen("repl");

    const workNfa = L.i32();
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
    const hasDollar = L.i32();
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

    const rDone = lbl.next("rp_done");
    const rLp = lbl.next("rp_lp");
    const brDone = lbl.next("rb_done");
    const brLp = lbl.next("rb_lp");

    // Single-dispatch replacement expander: sets `bOk` (0 = append byte `rb`, 1 = append input span
    // `[capS, capE)`, 2 = resolve capture group `gNum`) and calls `emitAppendByte`/`emitAppendInputSpan`
    // ONCE at the bottom of the loop, keeping `__regex_replace_nfa` compact (~1.2 KB smaller).
    const emitExpandReplacement = mod.block(null, [
        set(mod, ri, c(mod, 0)),
        mod.block(rDone, [
            mod.loop(rLp, mod.block(null, [
                mod.br(rDone, mod.i32.ge_s(get(mod, ri), get(mod, replLen))),
                set(mod, rb, mod.i32.load8_u(0, 0, mod.i32.add(get(mod, replBase), get(mod, ri)))),
                set(mod, bOk, c(mod, 0)),
                mod.if(
                    mod.i32.and(
                        mod.i32.eq(get(mod, rb), c(mod, 36)), // '$'
                        mod.i32.lt_s(mod.i32.add(get(mod, ri), c(mod, 1)), get(mod, replLen)),
                    ),
                    mod.block(null, [
                        set(mod, nextB, mod.i32.load8_u(1, 0, mod.i32.add(get(mod, replBase), get(mod, ri)))),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 36)), // '$$'
                            set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 38)), // '$&'
                            mod.block(null, [
                                set(mod, bOk, c(mod, 1)),
                                set(mod, capS, get(mod, matchS)),
                                set(mod, capE, get(mod, matchE)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 96)), // '$`'
                            mod.block(null, [
                                set(mod, bOk, c(mod, 1)),
                                set(mod, capS, c(mod, 0)),
                                set(mod, capE, get(mod, matchS)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 39)), // "$'"
                            mod.block(null, [
                                set(mod, bOk, c(mod, 1)),
                                set(mod, capS, get(mod, matchE)),
                                set(mod, capE, get(mod, inputLen)),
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
                                                        set(mod, bOk, c(mod, 2)),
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
                                            set(mod, bOk, c(mod, 2)),
                                            set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                                        ], binaryen.none),
                                        set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                                    ),
                                ),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 123)), // '${n}'
                            mod.block(null, [
                                set(mod, bIdx, mod.i32.add(get(mod, ri), c(mod, 2))),
                                set(mod, bVal, c(mod, 0)),
                                set(mod, d1, c(mod, 0)),
                                mod.block(brDone, [
                                    mod.loop(brLp, mod.block(null, [
                                        mod.br(brDone, mod.i32.ge_s(get(mod, bIdx), get(mod, replLen))),
                                        set(mod, d2, mod.i32.load8_u(0, 0, mod.i32.add(get(mod, replBase), get(mod, bIdx)))),
                                        mod.br(brDone, mod.i32.or(mod.i32.lt_s(get(mod, d2), c(mod, 48)), mod.i32.gt_s(get(mod, d2), c(mod, 57)))),
                                        set(mod, d1, c(mod, 1)),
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
                                        get(mod, d1),
                                        mod.i32.and(
                                            mod.i32.lt_s(get(mod, bIdx), get(mod, replLen)),
                                            mod.i32.and(
                                                mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.add(get(mod, replBase), get(mod, bIdx))), c(mod, 125)), // '}'
                                                mod.i32.and(mod.i32.ge_s(get(mod, bVal), c(mod, 1)), mod.i32.lt_s(get(mod, bVal), get(mod, numCaps))),
                                            ),
                                        ),
                                    ),
                                    mod.block(null, [
                                        set(mod, gNum, get(mod, bVal)),
                                        set(mod, bOk, c(mod, 2)),
                                        set(mod, ri, mod.i32.add(get(mod, bIdx), c(mod, 1))),
                                    ], binaryen.none),
                                    set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                                ),
                            ], binaryen.none),
                            set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                        )))))),
                    ], binaryen.none),
                    set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                ),
                mod.if(
                    mod.i32.eq(get(mod, bOk), c(mod, 2)),
                    mod.block(null, [
                        set(mod, capS, mod.i32.load(
                            RES_OFF_GROUPS, 0,
                            mod.i32.add(get(mod, res), mod.i32.shl(get(mod, gNum), c(mod, 3))),
                        )),
                        set(mod, capE, mod.i32.load(
                            RES_OFF_GROUPS + 4, 0,
                            mod.i32.add(get(mod, res), mod.i32.shl(get(mod, gNum), c(mod, 3))),
                        )),
                        mod.if(
                            mod.i32.and(mod.i32.ge_s(get(mod, capS), c(mod, 0)), mod.i32.gt_s(get(mod, capE), get(mod, capS))),
                            set(mod, bOk, c(mod, 1)),
                        ),
                    ], binaryen.none),
                ),
                mod.if(
                    mod.i32.eqz(get(mod, bOk)),
                    emitAppendByte(get(mod, rb)),
                    mod.if(
                        mod.i32.eq(get(mod, bOk), c(mod, 1)),
                        emitAppendInputSpan(get(mod, capS), get(mod, capE)),
                    ),
                ),
                mod.br(rLp),
            ], binaryen.none)),
        ], binaryen.none),
    ], binaryen.none);

    const hdDone = lbl.next("hd_done");
    const hdLp = lbl.next("hd_lp");
    const gDone = lbl.next("gr_done");
    const gLp = lbl.next("gr_lp");

    const body = mod.block(null, [
        set(mod, resPtr, get(mod, inputPtr)),
        mod.if(
            mod.i32.ne(get(mod, nfaPtr), c(mod, 0)),
            mod.block(null, [
                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, nfaPtr), get(mod, inputPtr), c(mod, 0)], binaryen.i32)),
                mod.if(
                    mod.i32.ne(get(mod, res), c(mod, 0)),
                    mod.block(null, [
                        set(mod, inputLen, mod.i32.load(0, 0, get(mod, inputPtr))),
                        mod.if(mod.i32.lt_s(get(mod, inputLen), c(mod, 0)), set(mod, inputLen, c(mod, 0))),
                        set(mod, replLen, mod.i32.load(0, 0, get(mod, replPtr))),
                        mod.if(mod.i32.lt_s(get(mod, replLen), c(mod, 0)), set(mod, replLen, c(mod, 0))),
                        set(mod, replBase, mod.i32.add(get(mod, replPtr), c(mod, 4))),
                        // Scan replPtr once for '$' (36); $-free replacements use a single bulk mem.copy (or 0 ops when empty)
                        set(mod, hasDollar, c(mod, 0)),
                        set(mod, ri, c(mod, 0)),
                        mod.block(hdDone, [
                            mod.loop(hdLp, mod.block(null, [
                                mod.br(hdDone, mod.i32.ge_s(get(mod, ri), get(mod, replLen))),
                                mod.if(
                                    mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.add(get(mod, replBase), get(mod, ri))), c(mod, 36)),
                                    mod.block(null, [
                                        set(mod, hasDollar, c(mod, 1)),
                                        mod.br(hdDone),
                                    ], binaryen.none),
                                ),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 1))),
                                mod.br(hdLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                        set(mod, outCap, mod.i32.add(get(mod, inputLen), c(mod, 64))),
                        set(mod, outBuf, mod.call("__alloc", [mod.i32.add(c(mod, 4), get(mod, outCap))], binaryen.i32)),
                        set(mod, outLen, c(mod, 0)),
                        set(mod, lastAppendByte, c(mod, 0)),
                        set(mod, workNfa, c(mod, 0)),

                        mod.block(gDone, [
                            mod.loop(gLp, mod.block(null, [
                                set(mod, numCaps, mod.i32.load(RES_OFF_NUM_CAPS, 0, get(mod, res))),
                                set(mod, matchS, mod.i32.load(RES_OFF_GROUPS, 0, get(mod, res))),
                                set(mod, matchE, mod.i32.load(RES_OFF_GROUPS + 4, 0, get(mod, res))),
                                emitAppendInputSpan(get(mod, lastAppendByte), get(mod, matchS)),
                                mod.if(
                                    get(mod, hasDollar),
                                    emitExpandReplacement,
                                    mod.if(
                                        mod.i32.gt_s(get(mod, replLen), c(mod, 0)),
                                        mod.block(null, [
                                            emitEnsureOut(get(mod, replLen)),
                                            mod.mem.copy(
                                                mod.i32.add(mod.i32.add(get(mod, outBuf), c(mod, 4)), get(mod, outLen)),
                                                get(mod, replBase),
                                                get(mod, replLen),
                                            ),
                                            set(mod, outLen, mod.i32.add(get(mod, outLen), get(mod, replLen))),
                                        ], binaryen.none),
                                    ),
                                ),
                                set(mod, lastAppendByte, get(mod, matchE)),
                                set(mod, searchByte, mod.i32.load(RES_OFF_NEXT_BYTE, 0, get(mod, res))),
                                mod.br(gDone, mod.i32.gt_s(get(mod, searchByte), get(mod, inputLen))),
                                mod.if(
                                    mod.i32.eqz(get(mod, workNfa)),
                                    emitPrepareLoopNfa(mod, nfaPtr, res, workNfa, newCap, newBuf),
                                ),
                                set(mod, res, mod.call("__regex_exec_compiled", [get(mod, workNfa), get(mod, inputPtr), get(mod, searchByte)], binaryen.i32)),
                                mod.br(gDone, mod.i32.eqz(get(mod, res))),
                                mod.br(gLp),
                            ], binaryen.none)),
                        ], binaryen.none),

                        emitAppendInputSpan(get(mod, lastAppendByte), get(mod, inputLen)),
                        mod.i32.store(0, 0, get(mod, outBuf), get(mod, outLen)),
                        set(mod, resPtr, get(mod, outBuf)),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        get(mod, resPtr),
    ], binaryen.i32);

    mod.addFunction(
        "__regex_replace_nfa",
        binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
        binaryen.i32,
        L.vars,
        body,
    );
}

// =============================================================================
// 6. Ultra-Thin Pure-WASM Public Builtin Generators (All 7 Dynamic Wrappers)
// =============================================================================

/**
 * Generate the pure-WASM `regexTest(pattern: i32, input: i32) -> i32` builtin.
 * Ultra-thin dynamic wrapper delegating to `__regex_test_nfa(__regex_compile(pattern), input)`.
 */
export function generateRegexTest(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) {
        ensureRegexCompile(mod);
        ensureRegexExecCompiled(mod);
        ensureRegexNfaHelper(mod, "__regex_test_nfa", generateRegexTestNfa);
    }
    const body = mod.call(
        "__regex_test_nfa",
        [mod.call("__regex_compile", [get(mod, 0)], binaryen.i32), get(mod, 1)],
        binaryen.i32,
    );
    mod.addFunction("regexTest", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, [], body);
}

/**
 * Generate the pure-WASM `regexMatch(pattern: i32, input: i32) -> i32` builtin.
 * Ultra-thin dynamic wrapper delegating to `__regex_match_nfa(__regex_compile(pattern), input)`.
 */
export function generateRegexMatch(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) {
        ensureRegexCompile(mod);
        ensureRegexExecCompiled(mod);
        ensureRegexNfaHelper(mod, "__regex_match_nfa", generateRegexMatchNfa);
    }
    const body = mod.call(
        "__regex_match_nfa",
        [mod.call("__regex_compile", [get(mod, 0)], binaryen.i32), get(mod, 1)],
        binaryen.i32,
    );
    mod.addFunction("regexMatch", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, [], body);
}

/**
 * Generate the pure-WASM `regexCaptures(pattern: i32, input: i32) -> i32` builtin.
 * Ultra-thin dynamic wrapper delegating to `__regex_captures_nfa(__regex_compile(pattern), input)`.
 */
export function generateRegexCaptures(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) {
        ensureRegexCompile(mod);
        ensureRegexExecCompiled(mod);
        ensureRegexNfaHelper(mod, "__regex_captures_nfa", generateRegexCapturesNfa);
    }
    const body = mod.call(
        "__regex_captures_nfa",
        [mod.call("__regex_compile", [get(mod, 0)], binaryen.i32), get(mod, 1)],
        binaryen.i32,
    );
    mod.addFunction("regexCaptures", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, [], body);
}

/**
 * Generate the pure-WASM `regexCapturesAt(pattern: i32, input: i32, startIndex: i32) -> i32` builtin.
 * Ultra-thin dynamic wrapper delegating to `__regex_captures_at_nfa(__regex_compile(pattern), input, startIndex)`.
 */
export function generateRegexCapturesAt(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) {
        ensureRegexCompile(mod);
        ensureRegexExecCompiled(mod);
        ensureRegexNfaHelper(mod, "__regex_captures_at_nfa", generateRegexCapturesAtNfa);
    }
    const body = mod.call(
        "__regex_captures_at_nfa",
        [mod.call("__regex_compile", [get(mod, 0)], binaryen.i32), get(mod, 1), get(mod, 2)],
        binaryen.i32,
    );
    mod.addFunction(
        "regexCapturesAt",
        binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]),
        binaryen.i32,
        [],
        body,
    );
}

/**
 * Generate the pure-WASM `regexMatchAll(pattern: i32, input: i32) -> i32` builtin.
 * Ultra-thin dynamic wrapper delegating to `__regex_match_all_nfa(__regex_compile(pattern), input)`.
 */
export function generateRegexMatchAll(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) {
        ensureRegexCompile(mod);
        ensureRegexExecCompiled(mod);
        ensureRegexNfaHelper(mod, "__regex_match_all_nfa", generateRegexMatchAllNfa);
    }
    const body = mod.call(
        "__regex_match_all_nfa",
        [mod.call("__regex_compile", [get(mod, 0)], binaryen.i32), get(mod, 1)],
        binaryen.i32,
    );
    mod.addFunction("regexMatchAll", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, [], body);
}

/**
 * Generate the pure-WASM `regexFindAllCaptures(pattern: i32, input: i32) -> i32` builtin.
 * Ultra-thin dynamic wrapper delegating to `__regex_find_all_captures_nfa(__regex_compile(pattern), input)`.
 */
export function generateRegexFindAllCaptures(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) {
        ensureRegexCompile(mod);
        ensureRegexExecCompiled(mod);
        ensureRegexNfaHelper(mod, "__regex_find_all_captures_nfa", generateRegexFindAllCapturesNfa);
    }
    const body = mod.call(
        "__regex_find_all_captures_nfa",
        [mod.call("__regex_compile", [get(mod, 0)], binaryen.i32), get(mod, 1)],
        binaryen.i32,
    );
    mod.addFunction("regexFindAllCaptures", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, [], body);
}

/**
 * Generate the pure-WASM `regexReplace(input: i32, pattern: i32, replacement: i32) -> i32` builtin.
 * Ultra-thin dynamic wrapper delegating to `__regex_replace_nfa(input, __regex_compile(pattern), replacement)`.
 */
export function generateRegexReplace(mod: binaryen.Module, skipHelpers?: boolean): void {
    if (!skipHelpers) {
        ensureRegexCompile(mod);
        ensureRegexExecCompiled(mod);
        ensureRegexNfaHelper(mod, "__regex_replace_nfa", generateRegexReplaceNfa);
    }
    const body = mod.call(
        "__regex_replace_nfa",
        [get(mod, 0), mod.call("__regex_compile", [get(mod, 1)], binaryen.i32), get(mod, 2)],
        binaryen.i32,
    );
    mod.addFunction("regexReplace", binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32, [], body);
}

// =============================================================================
// 7. Compile-Time Immutable Static NFA Precompiler (`precompileRegexNfaBytes`)
// =============================================================================

interface StaticRegexCompilerInstance {
    memory: { readonly buffer: ArrayBuffer };
    alloc: (size: number) => number;
    heapReset: () => void;
    regexPrecompileStatic: (patPtr: number) => number;
}

interface SyncWebAssemblyCtor {
    Module: new (bytes: Uint8Array) => unknown;
    Instance: new (mod: unknown, imports?: Record<string, Record<string, unknown>>) => {
        readonly exports: Record<string, unknown>;
    };
}

let cachedStaticRegexCompiler: StaticRegexCompilerInstance | null = null;
const utf8PatternEncoder = new TextEncoder();

function getStaticRegexCompiler(): StaticRegexCompilerInstance {
    if (cachedStaticRegexCompiler) return cachedStaticRegexCompiler;

    const mod = new binaryen.Module();
    mod.setMemory(2, 256, "memory", []);
    mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
    mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));

    // Minimal 8-byte-aligned bump allocator identical to Edict's standard `__alloc`
    const size = 0, ptr = 1, newPtr = 2, curPages = 3, pagesNeeded = 4, growPages = 5;
    const allocBody = mod.block(null, [
        mod.local.set(ptr, mod.global.get("__heap_ptr", binaryen.i32)),
        mod.local.set(
            newPtr,
            mod.i32.add(
                mod.local.get(ptr, binaryen.i32),
                mod.i32.and(mod.i32.add(mod.local.get(size, binaryen.i32), c(mod, 7)), c(mod, -8)),
            ),
        ),
        mod.local.set(curPages, mod.mem.size()),
        mod.if(
            mod.i32.gt_s(
                mod.local.get(newPtr, binaryen.i32),
                mod.i32.shl(mod.local.get(curPages, binaryen.i32), c(mod, 16)),
            ),
            mod.block(null, [
                mod.local.set(
                    pagesNeeded,
                    mod.i32.shr_u(
                        mod.i32.add(
                            mod.i32.sub(
                                mod.local.get(newPtr, binaryen.i32),
                                mod.i32.shl(mod.local.get(curPages, binaryen.i32), c(mod, 16)),
                            ),
                            c(mod, 65535),
                        ),
                        c(mod, 16),
                    ),
                ),
                mod.local.set(
                    growPages,
                    mod.if(
                        mod.i32.gt_s(mod.local.get(pagesNeeded, binaryen.i32), mod.local.get(curPages, binaryen.i32)),
                        mod.local.get(pagesNeeded, binaryen.i32),
                        mod.local.get(curPages, binaryen.i32),
                    ),
                ),
                mod.if(
                    mod.i32.eq(mod.mem.grow(mod.local.get(growPages, binaryen.i32)), c(mod, -1)),
                    mod.if(
                        mod.i32.eq(mod.mem.grow(mod.local.get(pagesNeeded, binaryen.i32)), c(mod, -1)),
                        mod.unreachable(),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.global.set("__heap_ptr", mod.local.get(newPtr, binaryen.i32)),
        mod.local.get(ptr, binaryen.i32),
    ], binaryen.i32);
    mod.addFunction("__alloc", binaryen.createType([binaryen.i32]), binaryen.i32, [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32], allocBody);
    mod.addFunctionExport("__alloc", "__alloc");
    mod.addFunction(
        "__heap_reset",
        binaryen.none,
        binaryen.none,
        [],
        mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
    );
    mod.addFunctionExport("__heap_reset", "__heap_reset");

    generateRegexPrecompileStatic(mod);
    mod.addFunctionExport("__regex_precompile_static", "__regex_precompile_static");

    const wasmBytes = mod.emitBinary();
    const wa = (globalThis as unknown as { WebAssembly?: SyncWebAssemblyCtor }).WebAssembly;
    let ex: Record<string, unknown>;
    if (wa && typeof wa.Module === "function" && typeof wa.Instance === "function") {
        try {
            const inst = new wa.Instance(new wa.Module(wasmBytes), {});
            ex = inst.exports;
        } catch {
            ex = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 }).instance.exports;
        }
    } else {
        ex = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 }).instance.exports;
    }

    cachedStaticRegexCompiler = {
        memory: ex.memory as { readonly buffer: ArrayBuffer },
        alloc: ex.__alloc as (size: number) => number,
        heapReset: ex.__heap_reset as () => void,
        regexPrecompileStatic: ex.__regex_precompile_static as (patPtr: number) => number,
    };
    return cachedStaticRegexCompiler;
}

/**
 * Compile a regex pattern at build/codegen time into a stripped, read-only,
 * position-independent immutable NFA byte block (`Uint8Array`) via the exact
 * `__regex_precompile_static` WASM helper (single source of truth, guaranteed
 * bit-for-bit identical to Stage 2 compile-time precompilation).
 *
 * The returned block contains ONLY `[header (40B)][prog][clsPool]` (4-byte
 * aligned) with `scratchOff === 0`, `scratchBytes` preserved in the header, and
 * `totalBytes === block.byteLength`. Because it contains zero mutable state and
 * zero absolute pointers, it can be embedded directly into any WASM data
 * segment and executed concurrently by `__regex_*_nfa` / `__regex_exec_compiled`
 * with zero runtime `__regex_compile` calls and 100% JSPI concurrency safety.
 *
 * Returns `null` if `pattern` has invalid regex syntax.
 */
export function precompileRegexNfaBytes(pattern: string): Uint8Array | null {
    const compiler = getStaticRegexCompiler();
    compiler.heapReset();
    try {
        const patBytes = utf8PatternEncoder.encode(pattern);
        const patPtr = compiler.alloc(4 + patBytes.length);
        new DataView(compiler.memory.buffer).setInt32(patPtr, patBytes.length, true);
        new Uint8Array(compiler.memory.buffer).set(patBytes, patPtr + 4);

        const bytesPtr = compiler.regexPrecompileStatic(patPtr);
        if (bytesPtr === 0) return null;

        const blobLen = new DataView(compiler.memory.buffer).getInt32(bytesPtr, true);
        if (blobLen <= 0) return null;
        return new Uint8Array(compiler.memory.buffer, bytesPtr + 4, blobLen).slice();
    } finally {
        compiler.heapReset();
    }
}

// =============================================================================
// Combined Registry Exports for Stage 0 Static Baking, Stage 2 Extraction & Testing
// =============================================================================

/**
 * Mapping from each public regex builtin name to its precompiled-NFA internal
 * helper (`__regex_*_nfa`) and the argument index holding the regex pattern
 * string literal. Used by Stage 0 and Stage 2 codegen to bake constant regex
 * literals into read-only WASM data segments and eliminate `__regex_compile`.
 */
export const REGEX_STATIC_NFA_MAP: Readonly<Record<string, { nfaFn: string; patternArgIndex: number }>> = Object.freeze({
    regexTest: { nfaFn: "__regex_test_nfa", patternArgIndex: 0 },
    regexMatch: { nfaFn: "__regex_match_nfa", patternArgIndex: 0 },
    regexCaptures: { nfaFn: "__regex_captures_nfa", patternArgIndex: 0 },
    regexCapturesAt: { nfaFn: "__regex_captures_at_nfa", patternArgIndex: 0 },
    regexMatchAll: { nfaFn: "__regex_match_all_nfa", patternArgIndex: 0 },
    regexFindAllCaptures: { nfaFn: "__regex_find_all_captures_nfa", patternArgIndex: 0 },
    regexReplace: { nfaFn: "__regex_replace_nfa", patternArgIndex: 1 },
});

/**
 * Shared core internal WASM regex helper generators (`__regex_compile`,
 * `__regex_exec_compiled`) that each call at most `__alloc`.
 */
export const WASM_NATIVE_REGEX_HELPERS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map<
    string,
    (mod: binaryen.Module) => void
>([
    ["__regex_compile", generateRegexCompile],
    ["__regex_exec_compiled", generateRegexExecCompiled],
]);

/**
 * Registry of all 7 internal precompiled-NFA regex helper generators
 * (`__regex_*_nfa`). Each calls ONLY `__alloc` and `__regex_exec_compiled`
 * (never `__regex_compile`), enabling static-NFA-only WASM binaries < 16 KB.
 */
export const WASM_NATIVE_REGEX_NFA_GENERATORS: ReadonlyMap<
    string,
    (mod: binaryen.Module, skipHelpers?: boolean) => void
> = new Map<string, (mod: binaryen.Module, skipHelpers?: boolean) => void>([
    ["__regex_test_nfa", generateRegexTestNfa],
    ["__regex_match_nfa", generateRegexMatchNfa],
    ["__regex_captures_nfa", generateRegexCapturesNfa],
    ["__regex_captures_at_nfa", generateRegexCapturesAtNfa],
    ["__regex_match_all_nfa", generateRegexMatchAllNfa],
    ["__regex_find_all_captures_nfa", generateRegexFindAllCapturesNfa],
    ["__regex_replace_nfa", generateRegexReplaceNfa],
]);

const REGEX_NFA_EXEC_DEP: readonly string[] = ["__regex_exec_compiled"];

/**
 * Dependency map for every `__regex_*_nfa` helper (each depends ONLY on
 * `__regex_exec_compiled`, never `__regex_compile`).
 */
export const WASM_NATIVE_REGEX_NFA_DEPS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
    ["__regex_test_nfa", REGEX_NFA_EXEC_DEP],
    ["__regex_match_nfa", REGEX_NFA_EXEC_DEP],
    ["__regex_captures_nfa", REGEX_NFA_EXEC_DEP],
    ["__regex_captures_at_nfa", REGEX_NFA_EXEC_DEP],
    ["__regex_match_all_nfa", REGEX_NFA_EXEC_DEP],
    ["__regex_find_all_captures_nfa", REGEX_NFA_EXEC_DEP],
    ["__regex_replace_nfa", REGEX_NFA_EXEC_DEP],
]);

/**
 * Combined registry of all 7 zero-import pure-WASM public regex builtin
 * generators for Stage 2 self-hosted compiler extraction and parity testing.
 */
export const WASM_NATIVE_REGEX_GENERATORS: ReadonlyMap<
    string,
    (mod: binaryen.Module, skipHelpers?: boolean) => void
> = new Map<string, (mod: binaryen.Module, skipHelpers?: boolean) => void>([
    ["regexTest", generateRegexTest],
    ["regexMatch", generateRegexMatch],
    ["regexCaptures", generateRegexCaptures],
    ["regexCapturesAt", generateRegexCapturesAt],
    ["regexMatchAll", generateRegexMatchAll],
    ["regexFindAllCaptures", generateRegexFindAllCaptures],
    ["regexReplace", generateRegexReplace],
]);

/**
 * Internal helper dependency map (ordered dependencies-first) for every public
 * regex builtin so Stage 2 multi-callee sentinel extraction can import and
 * rewire `__regex_compile`, `__regex_exec_compiled`, and each `__regex_*_nfa`
 * helper cleanly.
 */
export const WASM_NATIVE_REGEX_DEPS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
    ["regexTest", ["__regex_compile", "__regex_exec_compiled", "__regex_test_nfa"]],
    ["regexMatch", ["__regex_compile", "__regex_exec_compiled", "__regex_match_nfa"]],
    ["regexCaptures", ["__regex_compile", "__regex_exec_compiled", "__regex_captures_nfa"]],
    ["regexCapturesAt", ["__regex_compile", "__regex_exec_compiled", "__regex_captures_at_nfa"]],
    ["regexMatchAll", ["__regex_compile", "__regex_exec_compiled", "__regex_match_all_nfa"]],
    ["regexFindAllCaptures", ["__regex_compile", "__regex_exec_compiled", "__regex_find_all_captures_nfa"]],
    ["regexReplace", ["__regex_compile", "__regex_exec_compiled", "__regex_replace_nfa"]],
]);

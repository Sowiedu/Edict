// =============================================================================
// WASM-Native Linear-Time PikeVM / Thompson NFA Regex Builtins (Zero Host Calls)
// =============================================================================
// Self-contained pure-WASM generators for all 4 regex builtins:
//   - regexTest(pattern: String, input: String) -> Bool
//   - regexMatch(pattern: String, input: String) -> String
//   - regexCaptures(pattern: String, input: String) -> Array<String>
//   - regexReplace(input: String, pattern: String, replacement: String) -> String
//
// Architecture:
//   1. UTF-8 decoding pass converts both pattern and input into codepoint
//      arrays (cpBuf) + byte-offset tables (offBuf) so multi-byte UTF-8
//      characters are single atoms and slices never split a UTF-8 sequence.
//   2. Single-pass iterative NFA compiler (explicit group stack, zero WASM
//      recursion) emits 16-byte NFA bytecode instructions supporting literals,
//      escapes, shorthand classes, character classes [...]/[^...], anchors
//      ^/$/\b/\B, greedy & lazy quantifiers (*, +, ?, {n}, {n,}, {n,m}),
//      capturing/non-capturing groups, alternation, and inline flags (?ims).
//   3. Iterative PikeVM (explicit undo-trail DFS stack + generation-stamped
//      deduplication per PC) executes in O(n * m) linear time with exact
//      leftmost-first greedy/lazy priority and full ReDoS immunity.
//
// Stage 2 extraction invariant:
//   Every exported generator adds exactly one WASM function and ONLY calls
//   `__alloc` (never any other WASM function or host import).

import * as binaryen from "./wasm-encoder.js";
import { ARRAY_MAGIC } from "./wasm-runtime-builtins.js";

// =============================================================================
// NFA Bytecode Constants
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

const MAX_CAPS = 32; // group 0 (full match) + groups 1..31
const MAX_PROG_INSNS = 16384;
const MAX_GROUP_DEPTH = 256;
const MAX_QUANT_REPEAT = 4096;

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

/** Copy an Edict string `[len:i32][bytes...]` into a fresh heap allocation. */
function emitCopyString(
    mod: binaryen.Module,
    srcPtrLocal: number,
    dstLocal: number,
    lenLocal: number,
): binaryen.ExpressionRef {
    return mod.block(null, [
        set(mod, lenLocal, mod.i32.load(0, 0, get(mod, srcPtrLocal))),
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

/** Slice bytes `[offBuf[startCp] .. offBuf[endCp])` of `inputPtr` into a fresh Edict string. */
function emitSliceInput(
    mod: binaryen.Module,
    inputPtrLocal: number,
    offBufLocal: number,
    startCpExpr: binaryen.ExpressionRef,
    endCpExpr: binaryen.ExpressionRef,
    dstLocal: number,
    tmpStartByte: number,
    tmpLen: number,
): binaryen.ExpressionRef {
    return mod.block(null, [
        set(mod, tmpStartByte, mod.i32.load(0, 0, mod.i32.add(get(mod, offBufLocal), mod.i32.shl(startCpExpr, c(mod, 2))))),
        set(mod, tmpLen, mod.i32.sub(
            mod.i32.load(0, 0, mod.i32.add(get(mod, offBufLocal), mod.i32.shl(endCpExpr, c(mod, 2)))),
            get(mod, tmpStartByte),
        )),
        mod.if(
            mod.i32.lt_s(get(mod, tmpLen), c(mod, 0)),
            set(mod, tmpLen, c(mod, 0)),
        ),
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
 * and `offBuf[0..cpLen]` (UTF-8 byte offsets, with `offBuf[cpLen] == byteLen`).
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
// 2. Iterative Thompson NFA Bytecode Compiler
// =============================================================================

interface CompiledRegex {
    expr: binaryen.ExpressionRef;
    valid: number;
    progPtr: number;
    progLen: number;
    numCaps: number;
}

/**
 * Compile a decoded pattern (`patCpBuf[0..patLen-1]`) into Thompson NFA
 * bytecode (`progPtr`, 16 bytes per instruction). Sets `valid = 1` on success
 * or `0` on any malformed syntax without trapping.
 */
function emitRegexCompileCore(
    mod: binaryen.Module,
    L: LocalAlloc,
    lbl: LabelGen,
    patCpBuf: number,
    patLen: number,
): CompiledRegex {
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

    // Scratch locals for bytecode manipulation, escapes, classes, quantifiers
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
    const clsItemKind = L.i32(); // 0=none, 1=single char in clsChar, 2=shorthand
    const clsChar = L.i32();
    const clsEndChar = L.i32();
    const clsEndKind = L.i32();

    // Inline flag parsing locals
    const newFlags = L.i32();
    const negFlag = L.i32();
    const sawFlag = L.i32();

    // Helper: load pattern codepoint at index expr
    const loadPat = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load(0, 0, mod.i32.add(get(mod, patCpBuf), mod.i32.shl(idxExpr, c(mod, 2))));

    // Helper: address of instruction `pcExpr` in `progPtr`
    const insnAddr = (pcExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.add(get(mod, progPtr), mod.i32.shl(pcExpr, c(mod, 4)));

    // Helper: ensure `progPtr` can hold `needExpr` instructions (capped at MAX_PROG_INSNS)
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

    // Helper: write an instruction at `pcExpr`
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

    // Helper: append an instruction to `progPtr`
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

    // Helper: shift instructions `[fromPcLocal .. progLen - 1]` right by 1,
    // relocating all OP_JMP and OP_SPLIT targets by +1. Reserves slot `fromPcLocal`.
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

    // Helper: clone `countLocal` instructions starting at `srcStartLocal` to the end of `progPtr`,
    // relocating OP_JMP / OP_SPLIT targets by `(dstStart - srcStartLocal)`.
    const emitCloneRange = (srcStartLocal: number, countLocal: number): binaryen.ExpressionRef => {
        const cDone = lbl.next("cl_done");
        const cLp = lbl.next("cl_lp");
        return mod.block(null, [
            emitEnsureProg(mod.i32.add(get(mod, progLen), get(mod, countLocal))),
            mod.if(
                get(mod, valid),
                mod.block(null, [
                    set(mod, tmpE, mod.i32.sub(get(mod, progLen), get(mod, srcStartLocal))), // delta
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

    // Helper: append a `(lo, hi)` range to the current `[count][lo0,hi0,...]` class buffer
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

    // Helper: allocate a fresh small fixed class buffer with known static ranges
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

    // Helper: parse `\xHH` (2 hex digits) or `\uHHHH` (4 hex digits) into `dstLocal`,
    // setting `valid = 0` if incomplete or non-hex.
    const emitParseHexEscape = (digitCount: number, dstLocal: number): binaryen.ExpressionRef => {
        const stmts: binaryen.ExpressionRef[] = [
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
        ];
        return mod.block(null, stmts, binaryen.none);
    };

    // Helper: parse one class atom inside `[...]` into `(outKindLocal, outCharLocal)`:
    //   outKindLocal = 1 -> single char in outCharLocal
    //   outKindLocal = 2 -> shorthand already appended to clsPtr (only when allowShorthand=true)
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
                mod.i32.eq(get(mod, escCh), c(mod, 98)), // \b inside [...] is backspace (0x08) in JS/PCRE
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

    // Helper: parse entire character class after `[`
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
                        // Check for range `clsChar - clsEndChar` (when `-` is not immediately followed by `]`)
                        mod.if(
                            mod.i32.and(
                                mod.i32.lt_s(mod.i32.add(get(mod, patPos), c(mod, 1)), get(mod, patLen)),
                                mod.i32.and(
                                    mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 45)), // '-'
                                    mod.i32.ne(loadPat(mod.i32.add(get(mod, patPos), c(mod, 1))), c(mod, 93)), // != ']'
                                ),
                            ),
                            mod.block(null, [
                                set(mod, patPos, mod.i32.add(get(mod, patPos), c(mod, 1))), // consume '-'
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

    // Helper: apply quantifier (qMin, qHasMax, qMax, qLazy) to `[lastAtomStart .. progLen)`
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
                        set(mod, tmpF, mod.i32.add(get(mod, progLen), c(mod, 1))), // exitPc = progLen + 1 (after JMP)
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
                    // {0} / {0,0}: drop the emitted atom
                    set(mod, progLen, get(mod, lastAtomStart)),
                    mod.if(
                        mod.i32.and(mod.i32.eqz(get(mod, qMin)), mod.i32.eqz(get(mod, qHasMax))),
                        // * / {0,}
                        emitStar(),
                        mod.if(
                            mod.i32.eqz(get(mod, qMin)),
                            // {0, max} with max >= 1 (includes ?)
                            mod.block(null, [
                                // finalEnd = lastAtomStart + qMax * (1 + atomLen)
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
                                                // Clone source is now at lastAtomStart + 1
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
                            // qMin >= 1: emit (qMin - 1) required clones, then either + tail or (qMax - qMin) optional clones
                            mod.block(null, [
                                // Check worst-case size upfront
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
                                                // Unbounded `{min,}` (includes `+`): loop back to last required copy
                                                mod.block(null, [
                                                    set(mod, savedPos, mod.i32.sub(get(mod, progLen), get(mod, atomLen))),
                                                    emitPushInsn(
                                                        c(mod, OP_SPLIT),
                                                        mod.if(get(mod, qLazy), mod.i32.add(get(mod, progLen), c(mod, 1)), get(mod, savedPos)),
                                                        mod.if(get(mod, qLazy), get(mod, savedPos), mod.i32.add(get(mod, progLen), c(mod, 1))),
                                                        c(mod, 0),
                                                    ),
                                                ], binaryen.none),
                                                // Bounded `{min, max}`: emit (qMax - qMin) optional copies jumping to finalEnd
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

    // Helper: patch an alternation OP_JMP linked list head (`jmpHeadLocal`) to `endPcExpr`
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
                    set(mod, tmpC, mod.i32.load(4, 0, get(mod, tmpPtr))), // next in list
                    mod.i32.store(4, 0, get(mod, tmpPtr), get(mod, tmpB)),
                    set(mod, tmpA, get(mod, tmpC)),
                    mod.br(pLp),
                ], binaryen.none)),
            ], binaryen.none),
        ], binaryen.none);
    };

    // Helper: push a group frame onto `grpStack`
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

    // Helper: handle `(` (capturing, non-capturing, inline flags)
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
                            // Inline flags: (?ims-ims) or (?ims-ims:...)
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
                    set(mod, tmpF, get(mod, progLen)), // groupStart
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

    // Helper: handle `{m}`, `{m,}`, `{m,n}` (or literal `{` if not a quantifier)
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
                                        mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 125)), // '}'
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
                                mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 63)), // '?'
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
                // Not a quantifier: rewind and emit literal '{'
                mod.block(null, [
                    set(mod, patPos, get(mod, savedPos)),
                    set(mod, lastAtomStart, get(mod, progLen)),
                    emitPushInsn(c(mod, OP_CHAR), c(mod, 123), c(mod, 0), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 1)),
                ], binaryen.none),
            ),
        ], binaryen.none);
    };

    // Helper: handle backslash escape outside `[...]`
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

    // Main pattern compilation loop
    const mainDone = lbl.next("cmp_done");
    const mainLp = lbl.next("cmp_lp");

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
                        mod.i32.eq(loadPat(get(mod, patPos)), c(mod, 63)), // '?'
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

    const compileExpr = mod.block(null, [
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

        // Group 0 opening SAVE 0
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
                        set(mod, tmpF, mod.i32.load(8, 0, get(mod, framePtr))), // jmpListHead
                        emitPatchJmpList(tmpF, get(mod, progLen)),
                        set(mod, tmpE, mod.i32.load(12, 0, get(mod, framePtr))), // capIdx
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
                    set(mod, tmpF, mod.i32.load(4, 0, get(mod, framePtr))), // branchStart
                    emitShiftRight1(tmpF),
                    mod.if(
                        get(mod, valid),
                        mod.block(null, [
                            set(mod, tmpE, get(mod, progLen)), // jmpPc
                            emitPushInsn(c(mod, OP_JMP), mod.i32.load(8, 0, get(mod, framePtr)), c(mod, 0), c(mod, 0)),
                            mod.if(
                                get(mod, valid),
                                mod.block(null, [
                                    mod.i32.store(8, 0, get(mod, framePtr), get(mod, tmpE)), // new jmpListHead
                                    emitWriteInsn(
                                        get(mod, tmpF),
                                        c(mod, OP_SPLIT),
                                        mod.i32.add(get(mod, tmpF), c(mod, 1)),
                                        get(mod, progLen),
                                        c(mod, 0),
                                    ),
                                    mod.i32.store(4, 0, get(mod, framePtr), get(mod, progLen)), // next branchStart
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
                // Literal codepoint
                mod.block(null, [
                    set(mod, lastAtomStart, get(mod, progLen)),
                    emitPushInsn(c(mod, OP_CHAR), get(mod, ch), mod.i32.and(get(mod, flags), c(mod, FLAG_I)), c(mod, 0)),
                    set(mod, hasLastAtom, c(mod, 1)),
                ], binaryen.none))))))))))))),

                mod.br(mainLp),
            ], binaryen.none)),
        ], binaryen.none),

        // Finalize top-level group 0
        mod.if(
            get(mod, valid),
            mod.if(
                mod.i32.ne(get(mod, grpDepth), c(mod, 1)),
                set(mod, valid, c(mod, 0)), // unclosed '('
                mod.block(null, [
                    set(mod, tmpF, mod.i32.load(8, 0, get(mod, grpStack))), // frame 0 jmpListHead
                    emitPatchJmpList(tmpF, get(mod, progLen)),
                    emitPushInsn(c(mod, OP_SAVE), c(mod, 1), c(mod, 0), c(mod, 0)),
                    emitPushInsn(c(mod, OP_MATCH), c(mod, 0), c(mod, 0), c(mod, 0)),
                ], binaryen.none),
            ),
        ),
    ], binaryen.none);

    return { expr: compileExpr, valid, progPtr, progLen, numCaps };
}

// =============================================================================
// 3. Iterative Linear-Time PikeVM Execution Engine
// =============================================================================

type PikeVmMode = "test" | "match" | "captures";

interface PikeVmState {
    numSlots: number;
    currPcs: number;
    nextPcs: number;
    currSaves: number;
    nextSaves: number;
    workSaves: number;
    bestSaves: number;
    visitedGen: number;
    curGen: number;
    dfsStack: number;
    initExpr: binaryen.ExpressionRef;
}

/**
 * Allocate reusable PikeVM scratch buffers once per compiled regex so
 * `regexReplace` can run many searches without re-allocating thread lists.
 */
function emitPikeVmInit(
    mod: binaryen.Module,
    L: LocalAlloc,
    lbl: LabelGen,
    mode: PikeVmMode,
    progLen: number,
    numCaps: number,
): PikeVmState {
    const numSlots = L.i32();
    const currPcs = L.i32();
    const nextPcs = L.i32();
    const currSaves = L.i32();
    const nextSaves = L.i32();
    const workSaves = L.i32();
    const bestSaves = L.i32();
    const visitedGen = L.i32();
    const curGen = L.i32();
    const dfsStack = L.i32();
    const zIdx = L.i32();
    const savesBytes = L.i32();

    const zDone = lbl.next("vz_done");
    const zLp = lbl.next("vz_lp");

    const numSlotsExpr =
        mode === "test"
            ? c(mod, 0)
            : mode === "match"
                ? c(mod, 2)
                : mod.i32.shl(get(mod, numCaps), c(mod, 1));

    const stmts: binaryen.ExpressionRef[] = [
        set(mod, numSlots, numSlotsExpr),
        set(mod, currPcs, mod.call("__alloc", [mod.i32.shl(get(mod, progLen), c(mod, 2))], binaryen.i32)),
        set(mod, nextPcs, mod.call("__alloc", [mod.i32.shl(get(mod, progLen), c(mod, 2))], binaryen.i32)),
        set(mod, visitedGen, mod.call("__alloc", [mod.i32.shl(get(mod, progLen), c(mod, 2))], binaryen.i32)),
        set(mod, dfsStack, mod.call("__alloc", [mod.i32.mul(mod.i32.add(mod.i32.shl(get(mod, progLen), c(mod, 1)), c(mod, 8)), c(mod, 12))], binaryen.i32)),
        set(mod, curGen, c(mod, 0)),
        // Zero-initialize visitedGen
        set(mod, zIdx, c(mod, 0)),
        mod.block(zDone, [
            mod.loop(zLp, mod.block(null, [
                mod.br(zDone, mod.i32.ge_s(get(mod, zIdx), get(mod, progLen))),
                mod.i32.store(0, 0, mod.i32.add(get(mod, visitedGen), mod.i32.shl(get(mod, zIdx), c(mod, 2))), c(mod, 0)),
                set(mod, zIdx, mod.i32.add(get(mod, zIdx), c(mod, 1))),
                mod.br(zLp),
            ], binaryen.none)),
        ], binaryen.none),
    ];

    if (mode !== "test") {
        stmts.push(
            set(mod, savesBytes, mod.i32.shl(get(mod, numSlots), c(mod, 2))),
            set(mod, currSaves, mod.call("__alloc", [mod.i32.mul(get(mod, progLen), get(mod, savesBytes))], binaryen.i32)),
            set(mod, nextSaves, mod.call("__alloc", [mod.i32.mul(get(mod, progLen), get(mod, savesBytes))], binaryen.i32)),
            set(mod, workSaves, mod.call("__alloc", [get(mod, savesBytes)], binaryen.i32)),
            set(mod, bestSaves, mod.call("__alloc", [get(mod, savesBytes)], binaryen.i32)),
        );
    }

    return {
        numSlots,
        currPcs,
        nextPcs,
        currSaves,
        nextSaves,
        workSaves,
        bestSaves,
        visitedGen,
        curGen,
        dfsStack,
        initExpr: mod.block(null, stmts, binaryen.none),
    };
}

/**
 * Emit a single PikeVM leftmost-first search starting at `startPosLocal` in
 * `cpBuf[0..nCps-1]`. Sets `matched = 1` (and populates `vm.bestSaves` when
 * `mode !== "test"`) or `matched = 0`.
 */
function emitPikeVmSearchCore(
    mod: binaryen.Module,
    L: LocalAlloc,
    lbl: LabelGen,
    mode: PikeVmMode,
    progPtr: number,
    cpBuf: number,
    nCps: number,
    startPosLocal: number,
    vm: PikeVmState,
): { expr: binaryen.ExpressionRef; matched: number } {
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
    const savesBytes = L.i32();
    const hasSaves = mode !== "test";

    const loadCp = (idxExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.i32.load(0, 0, mod.i32.add(get(mod, cpBuf), mod.i32.shl(idxExpr, c(mod, 2))));

    const emitResetWorkSaves = (): binaryen.ExpressionRef => {
        if (!hasSaves) return mod.nop();
        const rDone = lbl.next("ws_done");
        const rLp = lbl.next("ws_lp");
        return mod.block(null, [
            set(mod, tmpI, c(mod, 0)),
            mod.block(rDone, [
                mod.loop(rLp, mod.block(null, [
                    mod.br(rDone, mod.i32.ge_s(get(mod, tmpI), get(mod, vm.numSlots))),
                    mod.i32.store(0, 0, mod.i32.add(get(mod, vm.workSaves), mod.i32.shl(get(mod, tmpI), c(mod, 2))), c(mod, -1)),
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
            set(mod, dfsPtr, mod.i32.add(get(mod, vm.dfsStack), mod.i32.mul(get(mod, dfsTop), c(mod, 12)))),
            mod.i32.store(0, 0, get(mod, dfsPtr), c(mod, kindVal)),
            mod.i32.store(4, 0, get(mod, dfsPtr), aExpr),
            mod.i32.store(8, 0, get(mod, dfsPtr), bExpr),
            set(mod, dfsTop, mod.i32.add(get(mod, dfsTop), c(mod, 1))),
        ], binaryen.none);

    // Iterative epsilon-closure addThread with undo trail for exact capture restoration
    const emitAddThread = (
        initPcExpr: binaryen.ExpressionRef,
        atSpExpr: binaryen.ExpressionRef,
        targetPcsLocal: number,
        targetSavesLocal: number,
        targetLenLocal: number,
    ): binaryen.ExpressionRef => {
        const dDone = lbl.next("at_done");
        const dLp = lbl.next("at_lp");
        const atSp = tmpW1; // reuse scratch local for target sp during addThread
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
                // ASSERT_WORD_BOUND (4) or ASSERT_NON_WORD_BOUND (5)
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
                    set(mod, dfsPtr, mod.i32.add(get(mod, vm.dfsStack), mod.i32.mul(get(mod, dfsTop), c(mod, 12)))),
                    set(mod, dfsKind, mod.i32.load(0, 0, get(mod, dfsPtr))),
                    set(mod, dfsA, mod.i32.load(4, 0, get(mod, dfsPtr))),
                    set(mod, dfsB, mod.i32.load(8, 0, get(mod, dfsPtr))),

                    mod.if(
                        mod.i32.eq(get(mod, dfsKind), c(mod, 1)),
                        // Undo save slot
                        hasSaves
                            ? mod.i32.store(0, 0, mod.i32.add(get(mod, vm.workSaves), mod.i32.shl(get(mod, dfsA), c(mod, 2))), get(mod, dfsB))
                            : mod.nop(),
                        // Expand PC `dfsA`
                        mod.block(null, [
                            set(mod, tmpP, mod.i32.add(get(mod, vm.visitedGen), mod.i32.shl(get(mod, dfsA), c(mod, 2)))),
                            mod.if(
                                mod.i32.ne(mod.i32.load(0, 0, get(mod, tmpP)), get(mod, vm.curGen)),
                                mod.block(null, [
                                    mod.i32.store(0, 0, get(mod, tmpP), get(mod, vm.curGen)),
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
                                            emitPushDfs(0, get(mod, a2), c(mod, 0)), // fallback pushed first
                                            emitPushDfs(0, get(mod, a1), c(mod, 0)), // preferred pushed second (pops first)
                                        ], binaryen.none),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_SAVE)),
                                        mod.block(null, [
                                            ...(hasSaves
                                                ? [mod.if(
                                                    mod.i32.lt_s(get(mod, a1), get(mod, vm.numSlots)),
                                                    mod.block(null, [
                                                        set(mod, tmpP, mod.i32.add(get(mod, vm.workSaves), mod.i32.shl(get(mod, a1), c(mod, 2)))),
                                                        emitPushDfs(1, get(mod, a1), mod.i32.load(0, 0, get(mod, tmpP))),
                                                        mod.i32.store(0, 0, get(mod, tmpP), get(mod, atSp)),
                                                    ], binaryen.none),
                                                )]
                                                : []),
                                            emitPushDfs(0, mod.i32.add(get(mod, dfsA), c(mod, 1)), c(mod, 0)),
                                        ], binaryen.none),
                                    mod.if(
                                        mod.i32.eq(get(mod, op), c(mod, OP_ASSERT)),
                                        evalAssert,
                                        // Consuming op (OP_CHAR, OP_ANY, OP_CLASS) or OP_MATCH -> add to target thread list
                                        mod.block(null, [
                                            mod.i32.store(
                                                0, 0,
                                                mod.i32.add(get(mod, targetPcsLocal), mod.i32.shl(get(mod, targetLenLocal), c(mod, 2))),
                                                get(mod, dfsA),
                                            ),
                                            ...(hasSaves
                                                ? [mod.mem.copy(
                                                    mod.i32.add(get(mod, targetSavesLocal), mod.i32.mul(get(mod, targetLenLocal), get(mod, savesBytes))),
                                                    get(mod, vm.workSaves),
                                                    get(mod, savesBytes),
                                                )]
                                                : []),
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

    // Evaluate consuming instruction (`op` in {OP_CHAR, OP_ANY, OP_CLASS}) against `curCp`, setting `didMatch`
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
                    get(mod, a2), // ASCII case-insensitive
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
                get(mod, a1), // dotAll
                c(mod, 1),
                mod.i32.ne(get(mod, curCp), c(mod, 10)),
            )),
            // OP_CLASS: a1=clsPtr, a2=negated, a3=caseInsensitive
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
                set(mod, tmpW2, mod.i32.load(0, 0, get(mod, a1))), // range count
                set(mod, tmpI, c(mod, 0)),
                mod.block(clsScanDone, [
                    mod.loop(clsScanLp, mod.block(null, [
                        mod.br(clsScanDone, mod.i32.ge_s(get(mod, tmpI), get(mod, tmpW2))),
                        set(mod, tmpP, mod.i32.add(mod.i32.add(get(mod, a1), c(mod, 4)), mod.i32.shl(get(mod, tmpI), c(mod, 3)))),
                        set(mod, tmpW1, mod.i32.load(0, 0, get(mod, tmpP))), // lo
                        set(mod, dfsB, mod.i32.load(4, 0, get(mod, tmpP))),  // hi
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
                    get(mod, a2), // negated
                    set(mod, didMatch, mod.i32.xor(get(mod, didMatch), c(mod, 1))),
                ),
            ], binaryen.none),
        )),
    ], binaryen.none);

    const spDone = lbl.next("sp_done");
    const spLp = lbl.next("sp_lp");
    const tiDone = lbl.next("ti_done");
    const tiLp = lbl.next("ti_lp");

    const expr = mod.block(null, [
        set(mod, matched, c(mod, 0)),
        ...(hasSaves ? [set(mod, savesBytes, mod.i32.shl(get(mod, vm.numSlots), c(mod, 2)))] : []),
        set(mod, currLen, c(mod, 0)),
        set(mod, vm.curGen, mod.i32.add(get(mod, vm.curGen), c(mod, 1))),
        emitResetWorkSaves(),
        emitAddThread(c(mod, 0), get(mod, startPosLocal), vm.currPcs, vm.currSaves, currLen),

        set(mod, sp, get(mod, startPosLocal)),
        mod.block(spDone, [
            mod.loop(spLp, mod.block(null, [
                mod.br(spDone, mod.i32.gt_s(get(mod, sp), get(mod, nCps))),
                mod.br(spDone, mod.i32.and(mod.i32.eqz(get(mod, currLen)), get(mod, matched))),
                set(mod, nextLen, c(mod, 0)),
                set(mod, vm.curGen, mod.i32.add(get(mod, vm.curGen), c(mod, 1))),
                mod.if(
                    mod.i32.lt_s(get(mod, sp), get(mod, nCps)),
                    set(mod, curCp, loadCp(get(mod, sp))),
                    set(mod, curCp, c(mod, -1)),
                ),

                set(mod, ti, c(mod, 0)),
                mod.block(tiDone, [
                    mod.loop(tiLp, mod.block(null, [
                        mod.br(tiDone, mod.i32.ge_s(get(mod, ti), get(mod, currLen))),
                        set(mod, pc, mod.i32.load(0, 0, mod.i32.add(get(mod, vm.currPcs), mod.i32.shl(get(mod, ti), c(mod, 2))))),
                        set(mod, insnPtr, mod.i32.add(get(mod, progPtr), mod.i32.shl(get(mod, pc), c(mod, 4)))),
                        set(mod, op, mod.i32.load(0, 0, get(mod, insnPtr))),
                        mod.if(
                            mod.i32.eq(get(mod, op), c(mod, OP_MATCH)),
                            mod.block(null, [
                                set(mod, matched, c(mod, 1)),
                                ...(hasSaves
                                    ? [mod.mem.copy(
                                        get(mod, vm.bestSaves),
                                        mod.i32.add(get(mod, vm.currSaves), mod.i32.mul(get(mod, ti), get(mod, savesBytes))),
                                        get(mod, savesBytes),
                                    )]
                                    : []),
                                // For regexTest we only need to know a match exists!
                                ...(mode === "test" ? [mod.br(spDone)] : [mod.br(tiDone)]),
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
                                            ...(hasSaves
                                                ? [mod.mem.copy(
                                                    get(mod, vm.workSaves),
                                                    mod.i32.add(get(mod, vm.currSaves), mod.i32.mul(get(mod, ti), get(mod, savesBytes))),
                                                    get(mod, savesBytes),
                                                )]
                                                : []),
                                            emitAddThread(
                                                mod.i32.add(get(mod, pc), c(mod, 1)),
                                                mod.i32.add(get(mod, sp), c(mod, 1)),
                                                vm.nextPcs,
                                                vm.nextSaves,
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

                // Unanchored search: if no earlier-starting match found yet, spawn start thread at sp + 1
                mod.if(
                    mod.i32.and(mod.i32.eqz(get(mod, matched)), mod.i32.lt_s(get(mod, sp), get(mod, nCps))),
                    mod.block(null, [
                        emitResetWorkSaves(),
                        emitAddThread(c(mod, 0), mod.i32.add(get(mod, sp), c(mod, 1)), vm.nextPcs, vm.nextSaves, nextLen),
                    ], binaryen.none),
                ),

                // Swap curr <-> next buffers
                set(mod, tmpP, get(mod, vm.currPcs)),
                set(mod, vm.currPcs, get(mod, vm.nextPcs)),
                set(mod, vm.nextPcs, get(mod, tmpP)),
                ...(hasSaves
                    ? [
                        set(mod, tmpP, get(mod, vm.currSaves)),
                        set(mod, vm.currSaves, get(mod, vm.nextSaves)),
                        set(mod, vm.nextSaves, get(mod, tmpP)),
                    ]
                    : []),
                set(mod, currLen, get(mod, nextLen)),
                set(mod, sp, mod.i32.add(get(mod, sp), c(mod, 1))),
                mod.br(spLp),
            ], binaryen.none)),
        ], binaryen.none),
    ], binaryen.none);

    return { expr, matched };
}

// =============================================================================
// 4. Exported Self-Contained WASM Builtin Generators
// =============================================================================

/**
 * Generate the pure-WASM `regexTest(pattern: i32, input: i32) -> i32` builtin.
 * Returns `1` if `pattern` matches anywhere in `input`, or `0` on no match or
 * invalid pattern. Zero host imports; only calls `__alloc`.
 */
export function generateRegexTest(mod: binaryen.Module): void {
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("test");

    const patDec = emitDecodeUtf8(mod, L, lbl, patPtr, false);
    const compiled = emitRegexCompileCore(mod, L, lbl, patDec.cpBuf, patDec.cpLen);
    const inDec = emitDecodeUtf8(mod, L, lbl, inputPtr, false);
    const vm = emitPikeVmInit(mod, L, lbl, "test", compiled.progLen, compiled.numCaps);
    const startPos = L.i32();
    const search = emitPikeVmSearchCore(mod, L, lbl, "test", compiled.progPtr, inDec.cpBuf, inDec.cpLen, startPos, vm);
    const res = L.i32();

    const body = mod.block(null, [
        set(mod, res, c(mod, 0)),
        patDec.expr,
        compiled.expr,
        mod.if(
            get(mod, compiled.valid),
            mod.block(null, [
                inDec.expr,
                vm.initExpr,
                set(mod, startPos, c(mod, 0)),
                search.expr,
                set(mod, res, get(mod, search.matched)),
            ], binaryen.none),
        ),
        get(mod, res),
    ], binaryen.i32);

    mod.addFunction("regexTest", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexMatch(pattern: i32, input: i32) -> i32` builtin.
 * Returns the first matched substring as a fresh Edict string, or `""` on no
 * match or invalid pattern. Zero host imports; only calls `__alloc`.
 */
export function generateRegexMatch(mod: binaryen.Module): void {
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("match");

    const patDec = emitDecodeUtf8(mod, L, lbl, patPtr, false);
    const compiled = emitRegexCompileCore(mod, L, lbl, patDec.cpBuf, patDec.cpLen);
    const inDec = emitDecodeUtf8(mod, L, lbl, inputPtr, true);
    const vm = emitPikeVmInit(mod, L, lbl, "match", compiled.progLen, compiled.numCaps);
    const startPos = L.i32();
    const search = emitPikeVmSearchCore(mod, L, lbl, "match", compiled.progPtr, inDec.cpBuf, inDec.cpLen, startPos, vm);
    const resPtr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();

    const body = mod.block(null, [
        set(mod, resPtr, c(mod, 0)),
        patDec.expr,
        compiled.expr,
        mod.if(
            get(mod, compiled.valid),
            mod.block(null, [
                inDec.expr,
                vm.initExpr,
                set(mod, startPos, c(mod, 0)),
                search.expr,
                mod.if(
                    get(mod, search.matched),
                    emitSliceInput(
                        mod,
                        inputPtr,
                        inDec.offBuf,
                        mod.i32.load(0, 0, get(mod, vm.bestSaves)),
                        mod.i32.load(4, 0, get(mod, vm.bestSaves)),
                        resPtr,
                        tmpStart,
                        tmpLen,
                    ),
                ),
            ], binaryen.none),
        ),
        mod.if(
            mod.i32.eqz(get(mod, resPtr)),
            emitAllocEmptyString(mod, resPtr),
        ),
        get(mod, resPtr),
    ], binaryen.i32);

    mod.addFunction("regexMatch", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexCaptures(pattern: i32, input: i32) -> i32` builtin.
 * Returns a standard growable Edict `Array<String>` (`[ARRAY_MAGIC][cap][len][elems...]`,
 * returned pointer at `[len]`) containing `[fullMatch, group1, group2, ...]` for
 * the first match (with unmatched optional groups as `""`), or an empty `[]` on
 * no match or invalid pattern. Zero host imports; only calls `__alloc`.
 */
export function generateRegexCaptures(mod: binaryen.Module): void {
    const patPtr = 0;
    const inputPtr = 1;
    const L = new LocalAlloc(2);
    const lbl = new LabelGen("caps");

    const patDec = emitDecodeUtf8(mod, L, lbl, patPtr, false);
    const compiled = emitRegexCompileCore(mod, L, lbl, patDec.cpBuf, patDec.cpLen);
    const inDec = emitDecodeUtf8(mod, L, lbl, inputPtr, true);
    const vm = emitPikeVmInit(mod, L, lbl, "captures", compiled.progLen, compiled.numCaps);
    const startPos = L.i32();
    const search = emitPikeVmSearchCore(mod, L, lbl, "captures", compiled.progPtr, inDec.cpBuf, inDec.cpLen, startPos, vm);

    const arrBase = L.i32();
    const arrPtr = L.i32();
    const gi = L.i32();
    const capS = L.i32();
    const capE = L.i32();
    const elemPtr = L.i32();
    const tmpStart = L.i32();
    const tmpLen = L.i32();

    const capDone = lbl.next("cap_done");
    const capLp = lbl.next("cap_lp");

    const body = mod.block(null, [
        set(mod, arrPtr, c(mod, 0)),
        patDec.expr,
        compiled.expr,
        mod.if(
            get(mod, compiled.valid),
            mod.block(null, [
                inDec.expr,
                vm.initExpr,
                set(mod, startPos, c(mod, 0)),
                search.expr,
                mod.if(
                    get(mod, search.matched),
                    mod.block(null, [
                        set(mod, arrBase, mod.call("__alloc", [
                            mod.i32.add(c(mod, 12), mod.i32.shl(get(mod, compiled.numCaps), c(mod, 2))),
                        ], binaryen.i32)),
                        mod.i32.store(0, 0, get(mod, arrBase), c(mod, ARRAY_MAGIC)),
                        mod.i32.store(4, 0, get(mod, arrBase), get(mod, compiled.numCaps)),
                        set(mod, arrPtr, mod.i32.add(get(mod, arrBase), c(mod, 8))),
                        mod.i32.store(0, 0, get(mod, arrPtr), get(mod, compiled.numCaps)),
                        set(mod, gi, c(mod, 0)),
                        mod.block(capDone, [
                            mod.loop(capLp, mod.block(null, [
                                mod.br(capDone, mod.i32.ge_s(get(mod, gi), get(mod, compiled.numCaps))),
                                set(mod, capS, mod.i32.load(0, 0, mod.i32.add(get(mod, vm.bestSaves), mod.i32.shl(get(mod, gi), c(mod, 3))))),
                                set(mod, capE, mod.i32.load(4, 0, mod.i32.add(get(mod, vm.bestSaves), mod.i32.shl(get(mod, gi), c(mod, 3))))),
                                mod.if(
                                    mod.i32.or(
                                        mod.i32.lt_s(get(mod, capS), c(mod, 0)),
                                        mod.i32.lt_s(get(mod, capE), get(mod, capS)),
                                    ),
                                    emitAllocEmptyString(mod, elemPtr),
                                    emitSliceInput(mod, inputPtr, inDec.offBuf, get(mod, capS), get(mod, capE), elemPtr, tmpStart, tmpLen),
                                ),
                                mod.i32.store(
                                    4, 0,
                                    mod.i32.add(get(mod, arrPtr), mod.i32.shl(get(mod, gi), c(mod, 2))),
                                    get(mod, elemPtr),
                                ),
                                set(mod, gi, mod.i32.add(get(mod, gi), c(mod, 1))),
                                mod.br(capLp),
                            ], binaryen.none)),
                        ], binaryen.none),
                    ], binaryen.none),
                ),
            ], binaryen.none),
        ),
        // Empty growable array on invalid pattern or no match
        mod.if(
            mod.i32.eqz(get(mod, arrPtr)),
            mod.block(null, [
                set(mod, arrBase, mod.call("__alloc", [c(mod, 12)], binaryen.i32)),
                mod.i32.store(0, 0, get(mod, arrBase), c(mod, ARRAY_MAGIC)),
                mod.i32.store(4, 0, get(mod, arrBase), c(mod, 0)),
                set(mod, arrPtr, mod.i32.add(get(mod, arrBase), c(mod, 8))),
                mod.i32.store(0, 0, get(mod, arrPtr), c(mod, 0)),
            ], binaryen.none),
        ),
        get(mod, arrPtr),
    ], binaryen.i32);

    mod.addFunction("regexCaptures", binaryen.createType([binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

/**
 * Generate the pure-WASM `regexReplace(input: i32, pattern: i32, replacement: i32) -> i32` builtin.
 * Performs global replacement matching `input.replace(new RegExp(pattern, "g"), replacement)`:
 * advances by 1 codepoint on zero-length matches so empty matches never loop,
 * supports `$&`, `$$`, `` $` ``, `$'`, `$1`..`$31`, and `${1}`..`${31}` tokens,
 * and returns a copy of `input` unchanged on invalid pattern.
 * Zero host imports; only calls `__alloc`.
 */
export function generateRegexReplace(mod: binaryen.Module): void {
    const inputPtr = 0;
    const patPtr = 1;
    const replPtr = 2;
    const L = new LocalAlloc(3);
    const lbl = new LabelGen("repl");

    const patDec = emitDecodeUtf8(mod, L, lbl, patPtr, false);
    const compiled = emitRegexCompileCore(mod, L, lbl, patDec.cpBuf, patDec.cpLen);
    const inDec = emitDecodeUtf8(mod, L, lbl, inputPtr, true);
    const vm = emitPikeVmInit(mod, L, lbl, "captures", compiled.progLen, compiled.numCaps);
    const searchPos = L.i32();
    const search = emitPikeVmSearchCore(mod, L, lbl, "captures", compiled.progPtr, inDec.cpBuf, inDec.cpLen, searchPos, vm);

    // Output buffer locals (`outBuf` is an Edict string `[len:i32][bytes...]`)
    const outBuf = L.i32();
    const outLen = L.i32();
    const outCap = L.i32();
    const newCap = L.i32();
    const newBuf = L.i32();
    const lastAppendCp = L.i32();
    const matchS = L.i32();
    const matchE = L.i32();
    const capS = L.i32();
    const capE = L.i32();
    const byteS = L.i32();
    const byteE = L.i32();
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

    // Helper: ensure `outBuf` can hold `outLen + needExpr` bytes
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

    // Helper: append raw byte slice `(srcAddrExpr, lenLocal)` to `outBuf`
    const emitAppendBytes = (srcAddrExpr: binaryen.ExpressionRef, lenLocal: number): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.gt_s(get(mod, lenLocal), c(mod, 0)),
            mod.block(null, [
                emitEnsureOut(get(mod, lenLocal)),
                mod.mem.copy(
                    mod.i32.add(mod.i32.add(get(mod, outBuf), c(mod, 4)), get(mod, outLen)),
                    srcAddrExpr,
                    get(mod, lenLocal),
                ),
                set(mod, outLen, mod.i32.add(get(mod, outLen), get(mod, lenLocal))),
            ], binaryen.none),
        );

    // Helper: append single byte `byteExpr` to `outBuf`
    const emitAppendByte = (byteExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            emitEnsureOut(c(mod, 1)),
            mod.i32.store8(4, 0, mod.i32.add(get(mod, outBuf), get(mod, outLen)), byteExpr),
            set(mod, outLen, mod.i32.add(get(mod, outLen), c(mod, 1))),
        ], binaryen.none);

    // Helper: append input codepoint slice `[cpStartExpr .. cpEndExpr)`
    const emitAppendInputCps = (
        cpStartExpr: binaryen.ExpressionRef,
        cpEndExpr: binaryen.ExpressionRef,
    ): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, byteS, mod.i32.load(0, 0, mod.i32.add(get(mod, inDec.offBuf), mod.i32.shl(cpStartExpr, c(mod, 2))))),
            set(mod, byteE, mod.i32.load(0, 0, mod.i32.add(get(mod, inDec.offBuf), mod.i32.shl(cpEndExpr, c(mod, 2))))),
            set(mod, copyLen, mod.i32.sub(get(mod, byteE), get(mod, byteS))),
            emitAppendBytes(mod.i32.add(mod.i32.add(get(mod, inputPtr), c(mod, 4)), get(mod, byteS)), copyLen),
        ], binaryen.none);

    // Helper: append capture group `gNumLocal` (if matched, i.e., start >= 0 && end >= start)
    const emitAppendGroup = (gNumLocal: number): binaryen.ExpressionRef =>
        mod.block(null, [
            set(mod, capS, mod.i32.load(0, 0, mod.i32.add(get(mod, vm.bestSaves), mod.i32.shl(get(mod, gNumLocal), c(mod, 3))))),
            set(mod, capE, mod.i32.load(4, 0, mod.i32.add(get(mod, vm.bestSaves), mod.i32.shl(get(mod, gNumLocal), c(mod, 3))))),
            mod.if(
                mod.i32.and(mod.i32.ge_s(get(mod, capS), c(mod, 0)), mod.i32.ge_s(get(mod, capE), get(mod, capS))),
                emitAppendInputCps(get(mod, capS), get(mod, capE)),
            ),
        ], binaryen.none);

    // Replacement template expansion loop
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
                                emitAppendInputCps(get(mod, matchS), get(mod, matchE)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 96)), // '$`' (prefix before match)
                            mod.block(null, [
                                emitAppendInputCps(c(mod, 0), get(mod, matchS)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.eq(get(mod, nextB), c(mod, 39)), // "$'" (suffix after match)
                            mod.block(null, [
                                emitAppendInputCps(get(mod, matchE), get(mod, inDec.cpLen)),
                                set(mod, ri, mod.i32.add(get(mod, ri), c(mod, 2))),
                            ], binaryen.none),
                        mod.if(
                            mod.i32.and(mod.i32.ge_s(get(mod, nextB), c(mod, 48)), mod.i32.le_s(get(mod, nextB), c(mod, 57))), // '$n' / '$nn'
                            mod.block(null, [
                                set(mod, d1, mod.i32.sub(get(mod, nextB), c(mod, 48))),
                                set(mod, gNum, c(mod, -1)),
                                // Try 2-digit group first ($10..$31)
                                mod.if(
                                    mod.i32.lt_s(mod.i32.add(get(mod, ri), c(mod, 2)), get(mod, replLen)),
                                    mod.block(null, [
                                        set(mod, d2, mod.i32.load8_u(2, 0, mod.i32.add(get(mod, replBase), get(mod, ri)))),
                                        mod.if(
                                            mod.i32.and(mod.i32.ge_s(get(mod, d2), c(mod, 48)), mod.i32.le_s(get(mod, d2), c(mod, 57))),
                                            mod.block(null, [
                                                set(mod, bVal, mod.i32.add(mod.i32.mul(get(mod, d1), c(mod, 10)), mod.i32.sub(get(mod, d2), c(mod, 48)))),
                                                mod.if(
                                                    mod.i32.and(mod.i32.ge_s(get(mod, bVal), c(mod, 1)), mod.i32.lt_s(get(mod, bVal), get(mod, compiled.numCaps))),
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
                                        mod.i32.and(mod.i32.ge_s(get(mod, d1), c(mod, 1)), mod.i32.lt_s(get(mod, d1), get(mod, compiled.numCaps))),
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
                                                mod.i32.and(mod.i32.ge_s(get(mod, bVal), c(mod, 1)), mod.i32.lt_s(get(mod, bVal), get(mod, compiled.numCaps))),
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
                            // Any other '$x': emit literal '$'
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
        patDec.expr,
        compiled.expr,
        mod.if(
            get(mod, compiled.valid),
            mod.block(null, [
                inDec.expr,
                vm.initExpr,
                set(mod, replLen, mod.i32.load(0, 0, get(mod, replPtr))),
                mod.if(mod.i32.lt_s(get(mod, replLen), c(mod, 0)), set(mod, replLen, c(mod, 0))),
                set(mod, replBase, mod.i32.add(get(mod, replPtr), c(mod, 4))),
                set(mod, outCap, mod.i32.add(get(mod, inDec.byteLen), c(mod, 64))),
                set(mod, outBuf, mod.call("__alloc", [mod.i32.add(c(mod, 4), get(mod, outCap))], binaryen.i32)),
                set(mod, outLen, c(mod, 0)),
                set(mod, searchPos, c(mod, 0)),
                set(mod, lastAppendCp, c(mod, 0)),

                mod.block(gDone, [
                    mod.loop(gLp, mod.block(null, [
                        mod.br(gDone, mod.i32.gt_s(get(mod, searchPos), get(mod, inDec.cpLen))),
                        search.expr,
                        mod.br(gDone, mod.i32.eqz(get(mod, search.matched))),
                        set(mod, matchS, mod.i32.load(0, 0, get(mod, vm.bestSaves))),
                        set(mod, matchE, mod.i32.load(4, 0, get(mod, vm.bestSaves))),
                        // Append unmatched text before this match
                        emitAppendInputCps(get(mod, lastAppendCp), get(mod, matchS)),
                        // Expand replacement template
                        emitExpandReplacement,
                        set(mod, lastAppendCp, get(mod, matchE)),
                        // Advance searchPos (1 codepoint forward on zero-length matches)
                        mod.if(
                            mod.i32.eq(get(mod, matchE), get(mod, matchS)),
                            set(mod, searchPos, mod.i32.add(get(mod, matchE), c(mod, 1))),
                            set(mod, searchPos, get(mod, matchE)),
                        ),
                        mod.br(gLp),
                    ], binaryen.none)),
                ], binaryen.none),

                // Append trailing suffix after final match
                emitAppendInputCps(get(mod, lastAppendCp), get(mod, inDec.cpLen)),
                mod.i32.store(0, 0, get(mod, outBuf), get(mod, outLen)),
                set(mod, resPtr, get(mod, outBuf)),
            ], binaryen.none),
            // Invalid pattern -> return copy of input unchanged
            emitCopyString(mod, inputPtr, resPtr, tmpLen),
        ),
        get(mod, resPtr),
    ], binaryen.i32);

    mod.addFunction("regexReplace", binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32, L.vars, body);
}

// =============================================================================
// Combined Registry Export for Stage 2 Extraction & Testing
// =============================================================================

/**
 * Combined registry of all 4 zero-import pure-WASM regex builtin generators
 * for Stage 2 self-hosted compiler extraction and parity testing.
 */
export const WASM_NATIVE_REGEX_GENERATORS: ReadonlyMap<string, (mod: binaryen.Module) => void> = new Map<
    string,
    (mod: binaryen.Module) => void
>([
    ["regexTest", generateRegexTest],
    ["regexMatch", generateRegexMatch],
    ["regexCaptures", generateRegexCaptures],
    ["regexReplace", generateRegexReplace],
]);

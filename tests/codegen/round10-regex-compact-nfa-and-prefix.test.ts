// =============================================================================
// Round 10 Compact Static Regex NFAs, Dead Pattern Pruning & SWAR Prefix Skip
// =============================================================================
// Verifies:
//   1. Dead constant regex pattern strings are pruned from `collectStrings` and
//      absent from compiled WASM data segments across all 7 regex builtins
//      (including `regexReplace` where `patternArgIndex === 1`), while non-pattern
//      args, shared literals, and dynamic patterns remain intact.
//   2. Compact 4-byte/insn NFA encoding + 40B header + character-class pool
//      deduplication + jump threading / no-op JMP pruning:
//      - `{0,63}` patterns shrink to <= 1,100 B (down from 2,200 B, >= 50% smaller)
//      - 21-pattern suite shrinks >= 45% vs 16B/insn baseline
//      - Identical ASCII & non-ASCII char classes share a single `clsPool` entry
//      - No `OP_JMP -> OP_JMP` chains or fallthrough `OP_JMP (pc + 1)` remain
//   3. Upgraded SWAR BOL+literal, multi-byte LIT, BOS, and PREFIX_CLASS skipping:
//      - 100% parity with JS RegExp in BOTH native WebAssembly AND pure-JS
//        `wasm-interpreter` across BOL+literal, BOL+class, BOS, 1..4-byte LIT
//        (including mixed case-sensitivity & short/EOF boundaries), char-class
//        prefixes, multi-byte UTF-8 / emoji, empty matches, and invalid UTF-8
//   4. 10 KB+ unanchored scan microbenchmark proving BOL+literal, LIT SWAR, and
//      CLASS prefix skipping significantly outperform naive scanning.
//   5. Stage 2 single-body sentinel extractability and < 16 KB static-NFA-only
//      binary budget preserved across all helpers, `*_nfa` wrappers, and public
//      builtins.

import { describe, it, expect, beforeAll } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { StringTable } from "../../src/codegen/string-table.js";
import { collectStrings } from "../../src/codegen/collect-strings.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import type { Expression } from "../../src/ast/nodes.js";
import {
    REGEX_STATIC_NFA_MAP,
    WASM_NATIVE_REGEX_HELPERS,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    WASM_NATIVE_REGEX_GENERATORS,
    generateRegexPrecompileStatic,
    precompileRegexNfaBytes,
} from "../../src/codegen/wasm-regex-builtins.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Compact 4-byte NFA instruction & 40-byte header layout constants
const NFA_HEADER_BYTES = 40;
const OP_SPLIT = 3;
const OP_JMP = 4;
const PREFIX_NONE = 0;
const PREFIX_BOS = 1;
const PREFIX_BOL = 2;
const PREFIX_LIT = 3;
const PREFIX_CLASS = 4;

/** Emit Edict's standard 8-byte-aligned bump allocator `__alloc`. */
function emitAllocHelper(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const size = 0, ptr = 1, newPtr = 2, curPages = 3, pagesNeeded = 4, growPages = 5;
    const body = mod.block(null, [
        mod.local.set(ptr, mod.global.get("__heap_ptr", i32)),
        mod.local.set(
            newPtr,
            mod.i32.add(
                mod.local.get(ptr, i32),
                mod.i32.and(mod.i32.add(mod.local.get(size, i32), mod.i32.const(7)), mod.i32.const(-8)),
            ),
        ),
        mod.local.set(curPages, mod.mem.size()),
        mod.if(
            mod.i32.gt_s(
                mod.local.get(newPtr, i32),
                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
            ),
            mod.block(null, [
                mod.local.set(
                    pagesNeeded,
                    mod.i32.shr_u(
                        mod.i32.add(
                            mod.i32.sub(
                                mod.local.get(newPtr, i32),
                                mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
                            ),
                            mod.i32.const(65535),
                        ),
                        mod.i32.const(16),
                    ),
                ),
                mod.local.set(
                    growPages,
                    mod.if(
                        mod.i32.gt_s(mod.local.get(pagesNeeded, i32), mod.local.get(curPages, i32)),
                        mod.local.get(pagesNeeded, i32),
                        mod.local.get(curPages, i32),
                    ),
                ),
                mod.if(
                    mod.i32.eq(mod.mem.grow(mod.local.get(growPages, i32)), mod.i32.const(-1)),
                    mod.if(
                        mod.i32.eq(mod.mem.grow(mod.local.get(pagesNeeded, i32)), mod.i32.const(-1)),
                        mod.unreachable(),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.global.set("__heap_ptr", mod.local.get(newPtr, i32)),
        mod.local.get(ptr, i32),
    ], i32);
    mod.addFunction("__alloc", binaryen.createType([i32]), i32, [i32, i32, i32, i32, i32], body);
}

/** Count defined function bodies in a WASM binary's Code section (section 10). */
function countWasmCodeBodies(wasm: Uint8Array): number {
    let p = 8;
    const readU32 = (): number => {
        let res = 0, shift = 0;
        while (true) {
            const b = wasm[p++]!;
            res |= (b & 0x7F) << shift;
            if ((b & 0x80) === 0) return res >>> 0;
            shift += 7;
        }
    };
    while (p < wasm.length) {
        const secId = wasm[p++]!;
        const secLen = readU32();
        const secEnd = p + secLen;
        if (secId === 10) return readU32();
        p = secEnd;
    }
    return 0;
}

/** Check whether `needle` appears as a contiguous byte sequence anywhere in `haystack`. */
function bytesContains(haystack: Uint8Array, needle: Uint8Array): boolean {
    outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) continue outer;
        }
        return true;
    }
    return false;
}

function allocRawBytesString(exports: Record<string, unknown>, bytes: Uint8Array): number {
    const alloc = exports.__alloc as (size: number) => number;
    const ptr = alloc(4 + bytes.length);
    const mem = exports.memory as { buffer: ArrayBuffer };
    new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(mem.buffer).set(bytes, ptr + 4);
    return ptr;
}

function allocString(exports: Record<string, unknown>, s: string): number {
    return allocRawBytesString(exports, encoder.encode(s));
}

function readString(exports: Record<string, unknown>, ptr: number): string {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const len = new DataView(mem.buffer).getInt32(ptr, true);
    return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len).slice());
}

function readStringArray(exports: Record<string, unknown>, ptr: number): string[] {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const len = view.getInt32(ptr, true);
    const items: string[] = [];
    for (let i = 0; i < len; i++) {
        items.push(readString(exports, view.getInt32(ptr + 4 + i * 4, true)));
    }
    return items;
}

function readNestedStringArray(exports: Record<string, unknown>, ptr: number): string[][] {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const view = new DataView(mem.buffer);
    const len = view.getInt32(ptr, true);
    const items: string[][] = [];
    for (let i = 0; i < len; i++) {
        items.push(readStringArray(exports, view.getInt32(ptr + 4 + i * 4, true)));
    }
    return items;
}

/** Build a Unicode-aware JS RegExp from a pattern with optional leading `(?ims)` flags. */
function toJsRegExp(pattern: string, extraFlags = ""): RegExp {
    let flags = extraFlags.includes("u") ? extraFlags : extraFlags + "u";
    let body = pattern;
    const m = /^\(\?([ims]+)\)/.exec(body);
    if (m) {
        for (const f of m[1]!) {
            if (!flags.includes(f)) flags += f;
        }
        body = body.slice(m[0].length);
    }
    // Node 22 V8 lacks ES2025 inline scoped modifiers `(?i:...)`; expand ASCII literals inside
    // `(?i:...)` into case-insensitive character classes for the JS RegExp reference oracle.
    body = body.replace(/\(\?i:([A-Za-z0-9_]+)\)/g, (_, inner: string) =>
        inner.replace(/[A-Za-z]/g, ch => `[${ch.toUpperCase()}${ch.toLowerCase()}]`),
    );
    return new RegExp(body, flags);
}

/** Parse header metadata from a precompiled compact static NFA blob. */
function inspectNfaHeader(blob: Uint8Array) {
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const prefixMeta = view.getInt32(36, true);
    return {
        totalBytes: view.getInt32(0, true),
        progOff: view.getInt32(4, true),
        progLen: view.getInt32(8, true),
        numCaps: view.getInt32(12, true),
        clsOff: view.getInt32(16, true),
        scratchOff: view.getInt32(20, true),
        curGen: view.getInt32(24, true),
        scratchBytes: view.getInt32(28, true),
        prefixData: view.getInt32(32, true),
        prefixKind: prefixMeta & 0xF,
        litLen: (prefixMeta >>> 4) & 0xF,
        ciMask: (prefixMeta >>> 8) & 0xF,
        clsNeg: (prefixMeta >>> 12) & 1,
        hasCls: (prefixMeta >>> 13) & 1,
        clsBytes: blob.byteLength - view.getInt32(16, true),
    };
}

// =============================================================================
// 1. Dead Constant Regex Pattern String Pruning (`collectStrings` + `compile`)
// =============================================================================

describe("Dead constant regex pattern string pruning", () => {
    it("skips interning constant pattern literals in collectStrings for all 7 regex builtins while preserving other args", () => {
        const exprs: Expression[] = [
            {
                kind: "call",
                id: "c1",
                fn: { kind: "ident", id: "i1", name: "regexTest" },
                args: [
                    { kind: "literal", id: "p1", value: "__DEAD_PAT_TEST__\\d+" },
                    { kind: "literal", id: "s1", value: "__KEEP_INPUT_TEST__" },
                ],
            },
            {
                kind: "call",
                id: "c2",
                fn: { kind: "ident", id: "i2", name: "regexMatch" },
                args: [
                    { kind: "literal", id: "p2", value: "__DEAD_PAT_MATCH__\\w+" },
                    { kind: "literal", id: "s2", value: "__KEEP_INPUT_MATCH__" },
                ],
            },
            {
                kind: "call",
                id: "c3",
                fn: { kind: "ident", id: "i3", name: "regexCaptures" },
                args: [
                    { kind: "literal", id: "p3", value: "__DEAD_PAT_CAPS__(\\d+)" },
                    { kind: "literal", id: "s3", value: "__KEEP_INPUT_CAPS__" },
                ],
            },
            {
                kind: "call",
                id: "c4",
                fn: { kind: "ident", id: "i4", name: "regexCapturesAt" },
                args: [
                    { kind: "literal", id: "p4", value: "__DEAD_PAT_CAPSAT__(\\d+)" },
                    { kind: "literal", id: "s4", value: "__KEEP_INPUT_CAPSAT__" },
                    { kind: "literal", id: "idx4", value: 0 },
                ],
            },
            {
                kind: "call",
                id: "c5",
                fn: { kind: "ident", id: "i5", name: "regexMatchAll" },
                args: [
                    { kind: "literal", id: "p5", value: "__DEAD_PAT_MALL__\\d+" },
                    { kind: "literal", id: "s5", value: "__KEEP_INPUT_MALL__" },
                ],
            },
            {
                kind: "call",
                id: "c6",
                fn: { kind: "ident", id: "i6", name: "regexFindAllCaptures" },
                args: [
                    { kind: "literal", id: "p6", value: "__DEAD_PAT_FAC__(\\w+)" },
                    { kind: "literal", id: "s6", value: "__KEEP_INPUT_FAC__" },
                ],
            },
            // regexReplace has patternArgIndex === 1 (input is arg 0, replacement is arg 2)
            {
                kind: "call",
                id: "c7",
                fn: { kind: "ident", id: "i7", name: "regexReplace" },
                args: [
                    { kind: "literal", id: "s7", value: "__KEEP_INPUT_REPL__" },
                    { kind: "literal", id: "p7", value: "__DEAD_PAT_REPL__\\d+" },
                    { kind: "literal", id: "r7", value: "__KEEP_REPLACEMENT__" },
                ],
            },
            // Dynamic pattern variable in a let binding IS still interned
            {
                kind: "let",
                id: "l8",
                name: "dynPat",
                value: { kind: "literal", id: "p8", value: "__KEEP_DYNAMIC_PAT__" },
            },
            {
                kind: "call",
                id: "c8",
                fn: { kind: "ident", id: "i8", name: "regexTest" },
                args: [
                    { kind: "ident", id: "id8", name: "dynPat" },
                    { kind: "literal", id: "s8", value: "__KEEP_DYN_INPUT__" },
                ],
            },
        ];

        const strings = new StringTable();
        collectStrings(exprs, strings);

        // Extract all interned segment payloads cleanly via public API
        const dummyMod = new binaryen.Module();
        const segs = strings.toMemorySegments(dummyMod);
        const internedSet = new Set(segs.map(s => decoder.decode(s.data.slice(4))));

        // None of the 7 constant regex pattern literals should be interned
        for (const dead of [
            "__DEAD_PAT_TEST__\\d+",
            "__DEAD_PAT_MATCH__\\w+",
            "__DEAD_PAT_CAPS__(\\d+)",
            "__DEAD_PAT_CAPSAT__(\\d+)",
            "__DEAD_PAT_MALL__\\d+",
            "__DEAD_PAT_FAC__(\\w+)",
            "__DEAD_PAT_REPL__\\d+",
        ]) {
            expect(internedSet.has(dead), `dead pattern should not be interned: ${dead}`).toBe(false);
        }

        // All input strings, replacement string, and dynamic pattern MUST be interned
        const expectedKept = [
            "__KEEP_INPUT_TEST__",
            "__KEEP_INPUT_MATCH__",
            "__KEEP_INPUT_CAPS__",
            "__KEEP_INPUT_CAPSAT__",
            "__KEEP_INPUT_MALL__",
            "__KEEP_INPUT_FAC__",
            "__KEEP_INPUT_REPL__",
            "__KEEP_REPLACEMENT__",
            "__KEEP_DYNAMIC_PAT__",
            "__KEEP_DYN_INPUT__",
        ];
        for (const kept of expectedKept) {
            expect(internedSet.has(kept), `live string must be interned: ${kept}`).toBe(true);
        }
        expect(strings.size).toBe(expectedKept.length);
    });

    it("omits dead constant regex pattern strings from compiled WASM data segments end-to-end", async () => {
        const patSentinelA = "^__SENTINEL_REGEX_PATTERN_ALPHA__[0-9]+$";
        const patSentinelB = "__SENTINEL_REGEX_PATTERN_BETA__([a-z]+)";
        const inputSentinel = "__SENTINEL_REGEX_PATTERN_ALPHA__42";
        const replInput = "__SENTINEL_REGEX_PATTERN_BETA__ok";

        const ast = {
            kind: "module",
            id: "mod-r10-dead-pat",
            name: "dead_pattern_pruning_e2e",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "l1",
                            name: "ok",
                            type: { kind: "basic", name: "Bool" },
                            value: {
                                kind: "call",
                                id: "c1",
                                fn: { kind: "ident", id: "i1", name: "regexTest" },
                                args: [
                                    { kind: "literal", id: "lp1", value: patSentinelA },
                                    { kind: "literal", id: "ls1", value: inputSentinel },
                                ],
                            },
                        },
                        {
                            kind: "let",
                            id: "l2",
                            name: "replaced",
                            type: { kind: "basic", name: "String" },
                            value: {
                                kind: "call",
                                id: "c2",
                                fn: { kind: "ident", id: "i2", name: "regexReplace" },
                                args: [
                                    { kind: "literal", id: "ls2", value: replInput },
                                    { kind: "literal", id: "lp2", value: patSentinelB },
                                    { kind: "literal", id: "lr2", value: "DONE:$1" },
                                ],
                            },
                        },
                        {
                            kind: "if",
                            id: "if1",
                            condition: {
                                kind: "binop",
                                id: "b1",
                                op: "and",
                                left: { kind: "ident", id: "id-ok", name: "ok" },
                                right: {
                                    kind: "binop",
                                    id: "b2",
                                    op: "==",
                                    left: { kind: "ident", id: "id-r", name: "replaced" },
                                    right: { kind: "literal", id: "l-exp", value: "DONE:ok" },
                                },
                            },
                            then: [{ kind: "literal", id: "ret1", value: 1 }],
                            else: [{ kind: "literal", id: "ret0", value: 0 }],
                        },
                    ],
                },
            ],
        };

        const checked = await check(ast);
        expect(checked.ok).toBe(true);
        if (!checked.ok) return;

        const compiled = compile(checked.module, { typeInfo: checked.typeInfo });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        // Dead pattern strings must NOT appear anywhere in the compiled WASM binary!
        expect(bytesContains(compiled.wasm, encoder.encode(patSentinelA))).toBe(false);
        expect(bytesContains(compiled.wasm, encoder.encode(patSentinelB))).toBe(false);
        // Live input and replacement strings MUST appear in the compiled WASM binary!
        expect(bytesContains(compiled.wasm, encoder.encode(inputSentinel))).toBe(true);
        expect(bytesContains(compiled.wasm, encoder.encode("DONE:$1"))).toBe(true);

        // And the compiled WASM runs and returns 1 with zero imports!
        const mod = new WebAssembly.Module(compiled.wasm as BufferSource);
        expect(WebAssembly.Module.imports(mod)).toEqual([]);
        const res = await runDirect(compiled.wasm, "main");
        expect(res.returnValue).toBe(1);
    });
});

// =============================================================================
// 2. Compact NFA Blob Sizes, Class Deduplication & Jump Threading
// =============================================================================

describe("Compact 4B/insn static NFA blob sizes, class dedup, and jump threading", () => {
    it("shrinks {0,63} static NFA blobs to <= 1,100 B (>= 50% smaller than 2,200 B baseline)", () => {
        const anchored63 = precompileRegexNfaBytes("^[a-z0-9][a-z0-9-]{0,63}$")!;
        const unanchored63 = precompileRegexNfaBytes("[a-zA-Z0-9-]{0,63}")!;
        expect(anchored63).not.toBeNull();
        expect(unanchored63).not.toBeNull();

        // Previously: 48 + 132*16 + 40 = 2,200 B and 48 + 129*16 + 20 = 2,132 B
        expect(anchored63.byteLength).toBeLessThanOrEqual(1100);
        expect(unanchored63.byteLength).toBeLessThanOrEqual(1100);
        expect(anchored63.byteLength / 2200).toBeLessThan(0.5);
        expect(unanchored63.byteLength / 2132).toBeLessThan(0.5);
    });

    it("shrinks a 21-pattern suite by >= 45% vs the 16B/insn baseline", () => {
        const suite = [
            "^[a-z0-9][a-z0-9-]{0,63}$",
            "[a-zA-Z0-9-]{0,63}",
            "(?m)^##\\s+(.+)$",
            "(?m)^- \\[[ x]\\] (.+)$",
            "(?im)^err:\\s*(.+)$",
            "https?://[^\\s/]+(/\\S*)?",
            "error_code=([A-Z0-9_]+)",
            "\\d+\\.\\d+",
            "[A-Z]{2,5}",
            "(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})Z?",
            "\\s+\\w+\\s+\\w+\\s+\\d+\\s+\\d+",
            "([a-z]+)=([^\\s]+)",
            "(?i)warning|error|fatal",
            "\\b[a-zA-Z_][a-zA-Z0-9_]*\\b",
            "(?:(?:a|b)|(?:c|d)|)",
            "[α-ω]+-[α-ω]+",
            "🚀+",
            "(?s)<!--.*?-->",
            "^\\s*([^:#=]+?)\\s*[:=]\\s*(.+?)\\s*$",
            "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
            "\\d+\\D+\\w+\\W+\\s+\\S+",
        ];

        let totalCompact = 0;
        let totalBaseline16B = 0;
        for (const pat of suite) {
            const blob = precompileRegexNfaBytes(pat);
            expect(blob, `precompile(${pat})`).not.toBeNull();
            const hdr = inspectNfaHeader(blob!);
            expect(hdr.progOff).toBe(NFA_HEADER_BYTES);
            expect(hdr.clsOff).toBe(NFA_HEADER_BYTES + hdr.progLen * 4);
            expect(hdr.scratchOff).toBe(0);
            expect(hdr.totalBytes).toBe(blob!.byteLength);

            totalCompact += blob!.byteLength;
            // Conservative 16B/insn baseline (48B header + 16B/insn + same clsBytes)
            totalBaseline16B += 48 + hdr.progLen * 16 + hdr.clsBytes;
        }

        const savingsRatio = 1 - totalCompact / totalBaseline16B;
        expect(savingsRatio).toBeGreaterThanOrEqual(0.45);
    });

    it("deduplicates identical ASCII and non-ASCII character classes in clsPool", () => {
        // 5 identical hex classes in UUID -> 1 x 20B entry (not 100B)
        const uuidHdr = inspectNfaHeader(
            precompileRegexNfaBytes("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")!,
        );
        expect(uuidHdr.clsBytes).toBe(20);

        // 6 repeated `\d` shorthands in ISO timestamp -> 1 x 20B entry (not 120B)
        const isoHdr = inspectNfaHeader(
            precompileRegexNfaBytes("(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})Z?")!,
        );
        expect(isoHdr.clsBytes).toBe(20);

        // `\d`/`\D`, `\w`/`\W`, `\s`/`\S` share underlying bitsets -> 3 x 20B = 60B (not 120B)
        const pairsHdr = inspectNfaHeader(precompileRegexNfaBytes("\\d+\\D+\\w+\\W+\\s+\\S+")!);
        expect(pairsHdr.clsBytes).toBe(60);

        // `\d` and `[0-9]` produce identical bitsets -> 1 x 20B entry
        const eqClassHdr = inspectNfaHeader(precompileRegexNfaBytes("\\d+[0-9]+")!);
        expect(eqClassHdr.clsBytes).toBe(20);

        // Non-ASCII range class `[α-ω]` repeated twice -> 1 x 28B entry (not 56B)
        const nonAsciiHdr = inspectNfaHeader(precompileRegexNfaBytes("[α-ω]+-[α-ω]+")!);
        expect(nonAsciiHdr.clsBytes).toBe(28);
    });

    it("threads OP_JMP chains and prunes fallthrough OP_JMP (pc + 1) instructions", () => {
        const altPatterns = [
            "(?:(?:a|b)|c)",
            "(?:a|(?:b|c))",
            "(?:(?:a|b)|(?:c|d)|)",
            "(a|b|c|d)?",
            "(?:|a)*",
        ];

        for (const pat of altPatterns) {
            const blob = precompileRegexNfaBytes(pat)!;
            expect(blob).not.toBeNull();
            const hdr = inspectNfaHeader(blob);
            const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);

            const insns: number[] = [];
            for (let pc = 0; pc < hdr.progLen; pc++) {
                insns.push(view.getInt32(hdr.progOff + pc * 4, true));
            }

            for (let pc = 0; pc < insns.length; pc++) {
                const w = insns[pc]!;
                const op = w & 7;
                if (op === OP_JMP) {
                    const target = w >> 3;
                    expect(target, `no fallthrough OP_JMP at pc=${pc} in ${pat}`).not.toBe(pc + 1);
                    const targetOp = insns[target]! & 7;
                    expect(targetOp, `no OP_JMP -> OP_JMP chain at pc=${pc} in ${pat}`).not.toBe(OP_JMP);
                } else if (op === OP_SPLIT) {
                    const t1 = (w >>> 3) & 0x3FFF;
                    const t2 = (w >>> 17) & 0x3FFF;
                    expect(insns[t1]! & 7, `no OP_SPLIT.t1 -> OP_JMP at pc=${pc} in ${pat}`).not.toBe(OP_JMP);
                    expect(insns[t2]! & 7, `no OP_SPLIT.t2 -> OP_JMP at pc=${pc} in ${pat}`).not.toBe(OP_JMP);
                }
            }
        }
    });

    it("extracts exact prefix kinds (BOS, BOL+lit, BOL+class, LIT 1..4B, PREFIX_CLASS) in header metadata", () => {
        const hBol2 = inspectNfaHeader(precompileRegexNfaBytes("(?m)^##\\s+(.+)$")!);
        expect(hBol2.prefixKind).toBe(PREFIX_BOL);
        expect(hBol2.litLen).toBe(2);
        expect(hBol2.ciMask).toBe(0);

        const hBol3 = inspectNfaHeader(precompileRegexNfaBytes("(?m)^- \\[[ x]\\] (.+)$")!);
        expect(hBol3.prefixKind).toBe(PREFIX_BOL);
        expect(hBol3.litLen).toBe(3);

        const hBolCi4 = inspectNfaHeader(precompileRegexNfaBytes("(?im)^err:\\s*(.+)$")!);
        expect(hBolCi4.prefixKind).toBe(PREFIX_BOL);
        expect(hBolCi4.litLen).toBe(4);
        expect(hBolCi4.ciMask).toBe(0b0111); // e, r, r CI; ':' case-sensitive!

        const hBolCls = inspectNfaHeader(precompileRegexNfaBytes("(?m)^\\d+\\s+(.+)$")!);
        expect(hBolCls.prefixKind).toBe(PREFIX_BOL);
        expect(hBolCls.litLen).toBe(0);
        expect(hBolCls.hasCls).toBe(1);

        const hLitHttp = inspectNfaHeader(precompileRegexNfaBytes("https?://[^\\s]+")!);
        expect(hLitHttp.prefixKind).toBe(PREFIX_LIT);
        expect(hLitHttp.litLen).toBe(4); // "http"

        const hLitErr = inspectNfaHeader(precompileRegexNfaBytes("error_code=([A-Z0-9_]+)")!);
        expect(hLitErr.prefixKind).toBe(PREFIX_LIT);
        expect(hLitErr.litLen).toBe(4); // "erro"

        const hCls = inspectNfaHeader(precompileRegexNfaBytes("\\d+\\.\\d+")!);
        expect(hCls.prefixKind).toBe(PREFIX_CLASS);
        expect(hCls.hasCls).toBe(1);
        expect(hCls.clsNeg).toBe(0);

        const hNegCls = inspectNfaHeader(precompileRegexNfaBytes("[^x]+")!);
        expect(hNegCls.prefixKind).toBe(PREFIX_CLASS);
        expect(hNegCls.hasCls).toBe(1);
        expect(hNegCls.clsNeg).toBe(1);

        const hBos = inspectNfaHeader(precompileRegexNfaBytes("^alpha")!);
        expect(hBos.prefixKind).toBe(PREFIX_BOS);
        expect(hBos.litLen).toBe(4);

        const hNone = inspectNfaHeader(precompileRegexNfaBytes("a*")!);
        expect(hNone.prefixKind).toBe(PREFIX_NONE);
    });
});

// =============================================================================
// 3. Exhaustive Prefix-Skip Parity (Native WASM === Pure-JS Interpreter === JS RegExp)
// =============================================================================

describe("Upgraded BOL, LIT SWAR, BOS, and CLASS prefix skip parity (native WASM + interpreter)", () => {
    let nativeEx: Record<string, unknown>;
    let interpEx: Record<string, unknown>;

    beforeAll(async () => {
        const mod = new binaryen.Module();
        mod.setMemory(4, 256, "memory", []);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
        emitAllocHelper(mod);
        mod.addFunctionExport("__alloc", "__alloc");
        mod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("__heap_reset", "__heap_reset");
        for (const [name, gen] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
            gen(mod);
            mod.addFunctionExport(name, name);
        }
        const bytes = mod.emitBinary();
        const wasmMod = new WebAssembly.Module(bytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        nativeEx = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
        interpEx = wasmInstantiate(bytes, {}, { maxSteps: 50_000_000 }).instance.exports;
    });

    const checkParity = (pat: string, input: string): void => {
        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const facN = nativeEx.regexFindAllCaptures as (p: number, s: number) => number;
        const facI = interpEx.regexFindAllCaptures as (p: number, s: number) => number;
        const testN = nativeEx.regexTest as (p: number, s: number) => number;
        const testI = interpEx.regexTest as (p: number, s: number) => number;

        const jsG = toJsRegExp(pat, "g");
        const jsSingle = toJsRegExp(pat, "");
        const expectedTest = jsSingle.test(input);
        const expectedCaps = Array.from(input.matchAll(jsG), m => Array.from(m, g => g ?? ""));

        resetN();
        resetI();
        expect(testN(allocString(nativeEx, pat), allocString(nativeEx, input)) !== 0, `test native (${pat})`).toBe(expectedTest);
        expect(testI(allocString(interpEx, pat), allocString(interpEx, input)) !== 0, `test interp (${pat})`).toBe(expectedTest);

        resetN();
        resetI();
        const actualN = readNestedStringArray(nativeEx, facN(allocString(nativeEx, pat), allocString(nativeEx, input)));
        const actualI = readNestedStringArray(interpEx, facI(allocString(interpEx, pat), allocString(interpEx, input)));
        expect(actualN, `findAllCaptures native (${pat}) on ${JSON.stringify(input.slice(0, 40))}`).toEqual(expectedCaps);
        expect(actualI, `findAllCaptures interp (${pat}) on ${JSON.stringify(input.slice(0, 40))}`).toEqual(expectedCaps);
    };

    it("matches JS RegExp on BOL+literal, BOL+class, BOS, and multiline edge cases", () => {
        const cases: Array<[string, string]> = [
            // BOL + multi-byte literal (including empty lines, leading \n, trailing \n, false # hits, emoji)
            ["(?m)^##\\s+(.+)$", "# H1\n\n## Alpha 🚀\n# nope\n## Beta ✨\n### H3\n## Gamma\n"],
            ["(?m)^##\\s+(.+)$", "\n## Leading Newline\n"],
            ["(?m)^##\\s+(.+)$", "## Only"],
            ["(?m)^##\\s+(.+)$", "#"],
            ["(?m)^##\\s+(.+)$", ""],
            ["(?m)^- \\[[ x]\\] (.+)$", "intro\n- plain bullet\n- [x] done item\n- [ ] todo item 🚀\n- [z] invalid\n- [x] final"],
            ["(?im)^err:\\s*(.+)$", "ok: 1\nerr: low\nERR: HIGH\nErr: Mixed\nwarning: no\neRr: 🚀 utf8\nerr"],
            // BOL + char class
            ["(?m)^\\d+:\\s*(.+)$", "hdr\n10: ten\n\nabc\n200: two hundred ✨\n9:"],
            ["(?m)^[A-Z]+\\b", "lower\nALPHA ok\n123\nBETA\n🚀\nGAMMA"],
            ["(?m)^[^#].*$", "# skip\nkeep 1\n# skip 2\n🚀 keep 2\n"],
            // BOL without literal/class (empty line matches)
            ["(?m)^$", "a\n\nb\n"],
            ["(?m)^", "a\nb\n"],
            // BOS + literal / BOS + class
            ["^https?://([^/]+)", "https://example.org/path"],
            ["^https?://([^/]+)", " https://example.org/path"],
            ["^https?://([^/]+)", "htt"],
            ["(?i)^ok:\\s*(\\w+)", "OK: ready"],
            ["(?i)^ok:\\s*(\\w+)", "no: ready"],
            ["^\\d+-(\\w+)", "42-answer"],
            ["^\\d+-(\\w+)", "x42-answer"],
            // Nested/pruned alternations
            ["(?:(?:a|b)|(?:c|d)|)", "xaybczd"],
            ["(?:(?:foo|bar)|baz)", "xx foo yy bar zz baz"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }
    });

    it("matches JS RegExp on 1..4-byte LIT SWAR prefixes, mixed CI, overlaps, and short/EOF strings", () => {
        const cases: Array<[string, string]> = [
            // 4-byte literal prefix with optional 5th byte
            ["https?://([^/\\s]+)(/\\S*)?", "visit http://a.io and httx://no and https://b.dev/v1 🚀 and http://c.net"],
            ["error_code=([A-Z0-9_]+)", "err error_c=1 error_code=E_1 and error_code=E_22 error_cod"],
            // Mixed case-sensitivity via scoped inline flag `(?i:foo)Bar`
            ["(?i:foo)Bar(\\d+)", "fooBar1 FOOBar2 fOoBar3 foobar4 FOOBAR5 fOoBaR6 fooBar"],
            // Case-insensitive 4-byte literal with non-letter punctuation
            ["(?i)err:\\s*(\\w+)", "ok Err: one ERR: two err; skip eRr: three 🚀 err:"],
            // Overlapping literal prefixes (must preserve leftmost-first)
            ["abac", "ababac ababac"],
            ["aba", "ababa"],
            ["aaaa", "aaaaaa"],
            // Match at exact SWAR lane offsets 0, 1, 2, 3 and near EOF (1..3 byte tails)
            ["xyz", "xyz"],
            ["xyz", "axyz"],
            ["xyz", "abxyz"],
            ["xyz", "abcxyz"],
            ["xyz", "abcdxyz"],
            ["xyz", "xy"],
            ["xyz", ""],
            ["abcd", "0123456789abcd"],
            ["abcd", "0123456789abc"],
            // Emoji & CJK before/between/after ASCII literal prefixes
            ["key=([^\\s]+)", "🚀✨日本語 key=café 🎉 key=日本語 🔥 key=ok"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }
    });

    it("matches JS RegExp on PREFIX_CLASS (ASCII, negated, non-ASCII, UTF-8/emoji) and empty matches", () => {
        const cases: Array<[string, string]> = [
            ["\\d+\\.\\d+", "v1 3.14 🚀 42 0.001 ✨ 99.9 end"],
            ["[A-Z]{2,5}", "a AB cde 🚀 FGHIJ klmnop QRSTUV ✨ XY"],
            ["[^x]+", "🚀日本語x✨caféx123"],
            ["\\D+", "12🚀日本語34✨é56"],
            ["[a-ÿ]+", "🚀 café naïve 123 résumé ✨"],
            ["[α-ω]+", "123 αβγ 456 δζ 🚀 789"],
            ["[A-Z]+", "a"],
            ["[A-Z]+", ""],
            // Empty matches with UTF-8/emoji
            ["", "aé日🚀"],
            ["a*", "🚀a✨aa"],
            ["\\b\\w+\\b", "🔥one_1🚀two2✨café3"],
        ];

        for (const [pat, input] of cases) {
            checkParity(pat, input);
        }
    });

    it("handles invalid UTF-8 bytes safely with BOL, LIT, and CLASS prefix skippers (no trap or hang)", () => {
        const malformed = new Uint8Array([
            0x80, 0xC3, 0x20, 0x0A, // invalid bytes + '\n'
            0x23, 0x23, 0x20, 0x34, 0x32, 0x0A, // "## 42\n"
            0xE2, 0x82, 0x20, 0x65, 0x72, 0x72, 0x3D, 0x37, // invalid + "err=7"
            0xF0, 0x9F, 0xFF, // truncated 4-byte + 0xFF
        ]);
        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const matchAllN = nativeEx.regexMatchAll as (p: number, s: number) => number;
        const matchAllI = interpEx.regexMatchAll as (p: number, s: number) => number;

        for (const [pat, expected] of [
            ["(?m)^##\\s+\\d+$", ["## 42"]],
            ["err=\\d+", ["err=7"]],
            ["\\d+", ["42", "7"]],
            ["\\uFFFD", ["\uFFFD", "\uFFFD", "\uFFFD", "\uFFFD", "\uFFFD", "\uFFFD", "\uFFFD"]],
        ] as Array<[string, string[]]>) {
            resetN();
            resetI();
            const rN = readStringArray(nativeEx, matchAllN(allocString(nativeEx, pat), allocRawBytesString(nativeEx, malformed)));
            const rI = readStringArray(interpEx, matchAllI(allocString(interpEx, pat), allocRawBytesString(interpEx, malformed)));
            expect(rN, `invalid UTF-8 native (${pat})`).toEqual(expected);
            expect(rI, `invalid UTF-8 interp (${pat})`).toEqual(expected);
        }
    });
});

// =============================================================================
// 4. Multi-KB (10 KB+) Unanchored Scan Microbenchmark (SWAR Prefix vs Naive)
// =============================================================================

describe("Multi-KB unanchored scan prefix-skip speedup", () => {
    it("beats naive scanning cleanly on a 15 KB document for BOL+literal, LIT SWAR, and CLASS prefixes", async () => {
        const lines: string[] = [];
        for (let i = 0; i < 160; i++) {
            if (i % 20 === 0) lines.push(`## Section ${i}: Compact NFA Architecture & Prefix Skipping`);
            else if (i % 40 === 10) lines.push(`ERR: transient timeout on worker ${i} with error_code=E_TIMEOUT_${i}`);
            else if (i % 25 === 12) lines.push(`Reference endpoint https://example.org/v2/items/${i} latency 12.${i}ms`);
            else lines.push(`# comment or prose line ${i} with ordinary ASCII content and no matching prefix token at all`);
        }
        const doc = lines.join("\n");
        const docBytes = encoder.encode(doc);
        expect(docBytes.byteLength).toBeGreaterThan(10_000);

        const benchPatterns = [
            { key: "bol", pat: "(?m)^##\\s+(.+)$", expectedCount: 8 },
            { key: "lit", pat: "error_code=([A-Z0-9_]+)", expectedCount: 4 },
            { key: "cls", pat: "\\d+\\.\\d+", expectedCount: 6 },
        ] as const;

        const mod = new binaryen.Module();
        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        const fastOff: Record<string, number> = {};
        const naiveOff: Record<string, number> = {};
        let cursor = 64;

        for (const bp of benchPatterns) {
            const fastBlob = precompileRegexNfaBytes(bp.pat)!;
            fastOff[bp.key] = cursor;
            segments.push({ offset: mod.i32.const(cursor), data: fastBlob });
            cursor += (fastBlob.byteLength + 15) & ~15;

            // Identical NFA bytecode with prefixMeta zeroed (`PREFIX_NONE`) for apples-to-apples naive baseline
            const naiveBlob = fastBlob.slice();
            new DataView(naiveBlob.buffer, naiveBlob.byteOffset, naiveBlob.byteLength).setInt32(36, PREFIX_NONE, true);
            naiveOff[bp.key] = cursor;
            segments.push({ offset: mod.i32.const(cursor), data: naiveBlob });
            cursor += (naiveBlob.byteLength + 15) & ~15;
        }

        const heapStart = Math.max(4096, (cursor + 4095) & ~4095);
        mod.setMemory(4, 256, "memory", segments);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));
        emitAllocHelper(mod);
        mod.addFunctionExport("__alloc", "__alloc");
        mod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("__heap_reset", "__heap_reset");
        for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            gen(mod);
            mod.addFunctionExport(name, name);
        }

        const inst = await WebAssembly.instantiate(new WebAssembly.Module(mod.emitBinary() as BufferSource), {});
        const ex = inst.exports as Record<string, unknown>;
        const matchAllNfa = ex.__regex_match_all_nfa as (nfa: number, s: number) => number;
        const reset = ex.__heap_reset as () => void;

        const measureUs = (nfaAddr: number): { medianUs: number; items: string[] } => {
            // Warmup
            let lastItems: string[] = [];
            for (let i = 0; i < 20; i++) {
                reset();
                lastItems = readStringArray(ex, matchAllNfa(nfaAddr, allocRawBytesString(ex, docBytes)));
            }
            const samples: number[] = [];
            for (let b = 0; b < 5; b++) {
                const t0 = performance.now();
                for (let i = 0; i < 80; i++) {
                    reset();
                    matchAllNfa(nfaAddr, allocRawBytesString(ex, docBytes));
                }
                samples.push(((performance.now() - t0) * 1000) / 80);
            }
            samples.sort((a, b) => a - b);
            return { medianUs: samples[2]!, items: lastItems };
        };

        for (const bp of benchPatterns) {
            const fast = measureUs(fastOff[bp.key]!);
            const naive = measureUs(naiveOff[bp.key]!);

            // Fast and naive must return 100% identical matches
            expect(fast.items.length, `${bp.key} match count`).toBe(bp.expectedCount);
            expect(fast.items, `${bp.key} fast === naive`).toEqual(naive.items);

            // Fast prefix skip must beat naive by >= 3x (typically 8x-33x)
            expect(naive.medianUs / fast.medianUs, `${bp.key} speedup`).toBeGreaterThan(3.0);
        }
    });
});

// =============================================================================
// 5. Stage 2 Single-Body Sentinel Extractability & Static-Only Binary Size
// =============================================================================

describe("Stage 2 single-body sentinel extractability and < 16 KB static-only budget", () => {
    it("keeps static-NFA-only 7-op WASM binary well under 16 KB with zero imports", () => {
        const mod = new binaryen.Module();
        mod.setMemory(4, 256, "memory", []);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(16));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(16));
        emitAllocHelper(mod);
        for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            gen(mod);
            mod.addFunctionExport(name, name);
        }
        const bytes = mod.emitBinary();
        const wasmMod = new WebAssembly.Module(bytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        expect(bytes.byteLength).toBeLessThan(16 * 1024);
    });

    it("preserves Stage 2 single-body extraction for all helpers, *_nfa wrappers, and dynamic public builtins", () => {
        // Core helpers: __regex_compile, __regex_exec_compiled
        for (const [name, gen] of WASM_NATIVE_REGEX_HELPERS.entries()) {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            gen(m);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), `helper ${name}`).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }

        // Compile-time precompiler: __regex_precompile_static
        {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            m.addFunctionImport("__regex_compile", "p", "__regex_compile", binaryen.createType([binaryen.i32]), binaryen.i32);
            generateRegexPrecompileStatic(m, true);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), "__regex_precompile_static").toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }

        // All 7 __regex_*_nfa wrappers
        for (const [name, gen] of WASM_NATIVE_REGEX_NFA_GENERATORS.entries()) {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            m.addFunctionImport(
                "__regex_exec_compiled", "p", "__regex_exec_compiled",
                binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32,
            );
            gen(m, true);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), `nfa wrapper ${name}`).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }

        // All 7 dynamic public wrappers
        for (const [pubName, gen] of WASM_NATIVE_REGEX_GENERATORS.entries()) {
            const nfaFn = REGEX_STATIC_NFA_MAP[pubName]!.nfaFn;
            const nfaParams = (pubName === "regexCapturesAt" || pubName === "regexReplace")
                ? [binaryen.i32, binaryen.i32, binaryen.i32]
                : [binaryen.i32, binaryen.i32];
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__regex_compile", "p", "__regex_compile", binaryen.createType([binaryen.i32]), binaryen.i32);
            m.addFunctionImport(
                "__regex_exec_compiled", "p", "__regex_exec_compiled",
                binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32,
            );
            m.addFunctionImport(nfaFn, "p", nfaFn, binaryen.createType(nfaParams), binaryen.i32);
            gen(m, true);
            const bytes = m.emitBinary();
            expect(countWasmCodeBodies(bytes), `public wrapper ${pubName}`).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
        }
    });
});

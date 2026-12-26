// =============================================================================
// Round 14 Alternation PREFIX_BOS_CLASS & Static-NFA Lean Exec Code Pruning
// =============================================================================
// Verifies:
//   1. `PREFIX_BOS_CLASS = 5` header metadata & `NFA_FEAT_EXTENDED` (bit 30 /
//      byte 39 & 0x40) classification:
//      - `(?i)(?:^|/)\.\.(?:/|$)|%2e%2e|%2f|%5c|%00|\\`, `^foo|bar|baz`,
//        `(?i)^err|warn`, `^|a` -> `PREFIX_BOS_CLASS` with `NFA_FEAT_EXTENDED`.
//      - `^foo|^bar` (all branches ASSERT_BOS) -> `PREFIX_BOS` (lean).
//      - `(?m)^a|b`, `^|$`, `^|.*`, `^|`, `^|[^a]`, `^|é` -> `PREFIX_NONE`.
//   2. Native WASM === `wasm-interpreter` === JS `RegExp` parity across all 7
//      regex builtins (`regexTest`, `regexMatch`, `regexCaptures`,
//      `regexCapturesAt` with `startIndex > 0`, `regexMatchAll`,
//      `regexFindAllCaptures`, `regexReplace`) on `PREFIX_BOS_CLASS` patterns.
//   3. Microbenchmarks proving massive speedup on 256 B & 5.6 KB 0-match paths
//      for `(?i)(?:^|/)\.\.(?:/|$)|%2e%2e|%2f|%5c|%00|\\` vs `PREFIX_NONE`.
//   4. Lean vs full `__regex_exec_compiled` static-NFA code pruning:
//      - Stage 0 === Stage 2 byte-for-byte identical `__regex_exec_compiled`
//        body on lean static-NFA, extended static-NFA, and dynamic modules.
//      - Lean static-NFA module shrinks by >= 2,800 B vs full exec.
//      - Full JS `RegExp` + native WASM + `wasm-interpreter` parity for lean
//        static-NFA modules across BOS, BOL, LIT (CS & CI), and single-range
//        CLASS patterns.

import { describe, it, expect, beforeAll } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule } from "../../src/ast/nodes.js";
import {
    WASM_NATIVE_REGEX_GENERATORS,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    generateRegexExecCompiled,
    generateRegexExecCompiledLean,
    nfaBlobNeedsExtendedExec,
    precompileRegexNfaBytes,
} from "../../src/codegen/wasm-regex-builtins.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PREFIX_NONE = 0;
const PREFIX_BOS = 1;
const PREFIX_BOL = 2;
const PREFIX_LIT = 3;
const PREFIX_CLASS = 4;
const PREFIX_BOS_CLASS = 5;

const PATH_TRAV_PAT = "(?i)(?:^|/)\\.\\.(?:/|$)|%2e%2e|%2f|%5c|%00|\\\\";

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

/** Decode all function bodies from a WASM binary's Code section (section 10). */
function extractWasmCodeBodies(wasm: Uint8Array): Uint8Array[] {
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
        if (secId === 10) {
            const count = readU32();
            const bodies: Uint8Array[] = [];
            for (let i = 0; i < count; i++) {
                const bodyLen = readU32();
                bodies.push(wasm.subarray(p, p + bodyLen));
                p += bodyLen;
            }
            return bodies;
        }
        p = secEnd;
    }
    return [];
}

/**
 * Extract the `__regex_exec_compiled` WASM body (normalized by replacing its
 * single `call $__alloc` immediate index with `0` so Stage 0 and Stage 2
 * function-index numbering differences do not mask body-byte identity).
 */
function findNormalizedRegexExecBody(wasm: Uint8Array): Uint8Array {
    // Identify exact expected normalized bodies for lean and full from standalone sentinels
    const buildNormalized = (gen: (m: binaryen.Module) => void): { body: Uint8Array; callPos: number } => {
        const buildAt = (pad: number): Uint8Array => {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            for (let i = 0; i < pad; i++) {
                m.addFunctionImport(`__p${i}`, "p", `p${i}`, binaryen.none, binaryen.none);
            }
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            gen(m);
            const bs = extractWasmCodeBodies(m.emitBinary());
            expect(bs.length).toBe(1);
            return bs[0]!;
        };
        const bA = buildAt(200);
        const bB = buildAt(300);
        expect(bA.length).toBe(bB.length);
        let callPos = -1;
        for (let i = 0; i + 2 < bA.length; i++) {
            if (
                bA[i] === 0x10 && bA[i + 1] === 0xC8 && bA[i + 2] === 0x01
                && bB[i] === 0x10 && bB[i + 1] === 0xAC && bB[i + 2] === 0x02
            ) {
                callPos = i;
                break;
            }
        }
        expect(callPos).toBeGreaterThan(0);
        // Strip the 2-byte LEB128 callee index at callPos+1..callPos+2 -> canonical 0x00
        const norm = new Uint8Array(bA.length - 1);
        norm.set(bA.subarray(0, callPos + 1), 0);
        norm[callPos + 1] = 0;
        norm.set(bA.subarray(callPos + 3), callPos + 2);
        return { body: norm, callPos };
    };

    const fullRef = buildNormalized(generateRegexExecCompiled);
    const leanRef = buildNormalized(generateRegexExecCompiledLean);

    const normalizeCandidate = (body: Uint8Array, callPos: number): Uint8Array | null => {
        if (callPos >= body.length || body[callPos] !== 0x10) return null;
        let q = callPos + 1;
        while (q < body.length && (body[q]! & 0x80) !== 0) q++;
        if (q >= body.length) return null;
        q++; // past final LEB byte
        const out = new Uint8Array(callPos + 2 + (body.length - q));
        out.set(body.subarray(0, callPos + 1), 0);
        out[callPos + 1] = 0;
        out.set(body.subarray(q), callPos + 2);
        return out;
    };

    for (const body of extractWasmCodeBodies(wasm)) {
        const nf = normalizeCandidate(body, fullRef.callPos);
        if (nf && Buffer.compare(nf, fullRef.body) === 0) return nf;
        const nl = normalizeCandidate(body, leanRef.callPos);
        if (nl && Buffer.compare(nl, leanRef.body) === 0) return nl;
    }
    throw new Error("Could not locate __regex_exec_compiled (lean or full) body in WASM binary");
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
    return new RegExp(body, flags);
}

/** Parse header metadata and prefix class ASCII characters from a static NFA blob. */
function inspectNfa(blob: Uint8Array) {
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const clsOff = view.getInt32(16, true);
    const prefixData = view.getUint32(32, true);
    const prefixMeta = view.getInt32(36, true);
    const prefixKind = prefixMeta & 0xF;
    const litLen = (prefixMeta >>> 4) & 0xF;
    const ciMask = (prefixMeta >>> 8) & 0xF;
    const clsNeg = (prefixMeta >>> 12) & 1;
    const hasCls = (prefixMeta >>> 13) & 1;
    const hasGPlus = (prefixMeta >>> 14) & 1;
    // Round 15 split bit 30 into 3 independent feature bits (28..30): classSwar, greedyPlus, lazySwar
    const featExtended = ((prefixMeta >>> 28) & 0x7) !== 0 ? 1 : 0;

    const asciiChars: string[] = [];
    if (hasCls === 1) {
        const clsBase = clsOff + prefixData;
        for (let cp = 0; cp < 128; cp++) {
            const word = view.getInt32(clsBase + (cp >> 5) * 4, true);
            if (((word >>> (cp & 31)) & 1) !== 0) {
                asciiChars.push(String.fromCharCode(cp));
            }
        }
    }

    return {
        prefixKind,
        litLen,
        ciMask,
        clsNeg,
        hasCls,
        hasGPlus,
        featExtended,
        needsExtended: nfaBlobNeedsExtendedExec(blob),
        asciiChars,
    };
}

function lit(id: string, value: number | string | boolean) {
    return { kind: "literal" as const, id, value };
}

function ident(id: string, name: string) {
    return { kind: "ident" as const, id, name };
}

function call(id: string, fn: string, args: unknown[]) {
    return { kind: "call" as const, id, fn: ident(`${id}_fn`, fn), args };
}

// =============================================================================
// 1. PREFIX_BOS_CLASS Header Metadata & NFA_FEAT_EXTENDED Classification
// =============================================================================

describe("PREFIX_BOS_CLASS header metadata and NFA_FEAT_EXTENDED bit", () => {
    it("emits PREFIX_BOS_CLASS (5) with NFA_FEAT_EXTENDED for BOS + ASCII alternations", () => {
        const hTrav = inspectNfa(precompileRegexNfaBytes(PATH_TRAV_PAT)!);
        expect(hTrav.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hTrav.hasCls).toBe(1);
        expect(hTrav.clsNeg).toBe(0);
        expect(hTrav.hasGPlus).toBe(0);
        expect(hTrav.featExtended).toBe(1);
        expect(hTrav.needsExtended).toBe(true);
        expect(hTrav.asciiChars).toEqual(["%", "/", "\\"]);

        const hFooBar = inspectNfa(precompileRegexNfaBytes("^foo|bar|baz")!);
        expect(hFooBar.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hFooBar.hasCls).toBe(1);
        expect(hFooBar.featExtended).toBe(1);
        expect(hFooBar.needsExtended).toBe(true);
        expect(hFooBar.asciiChars).toEqual(["b"]);

        const hErrWarn = inspectNfa(precompileRegexNfaBytes("(?i)^err|warn")!);
        expect(hErrWarn.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hErrWarn.hasCls).toBe(1);
        expect(hErrWarn.featExtended).toBe(1);
        expect(hErrWarn.needsExtended).toBe(true);
        expect(hErrWarn.asciiChars).toEqual(["W", "w"]);

        const hBosOrA = inspectNfa(precompileRegexNfaBytes("^|a")!);
        expect(hBosOrA.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hBosOrA.hasCls).toBe(1);
        expect(hBosOrA.featExtended).toBe(1);
        expect(hBosOrA.needsExtended).toBe(true);
        expect(hBosOrA.asciiChars).toEqual(["a"]);

        // Literal '\n' branch with BOS is sound ASCII PREFIX_BOS_CLASS {'\n', 'b'}
        const hNlAlt = inspectNfa(precompileRegexNfaBytes("(?:^|\\n)a|b")!);
        expect(hNlAlt.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hNlAlt.asciiChars).toEqual(["\n", "b"]);

        // All branches ASSERT_BOS -> PREFIX_BOS (lean!)
        const hAllBos = inspectNfa(precompileRegexNfaBytes("^foo|^bar")!);
        expect(hAllBos.prefixKind).toBe(PREFIX_BOS);
        expect(hAllBos.hasCls).toBe(0);
        expect(hAllBos.featExtended).toBe(0);
        expect(hAllBos.needsExtended).toBe(false);
    });

    it("keeps PREFIX_NONE for multiline BOL, EOS/EOL, OP_ANY, empty, negated-class, and non-ASCII BOS alternations", () => {
        for (const pat of [
            "(?m)^a|b",
            "(?m)(?:^|a)|b",
            "(?:^|$)|a",
            "(?m)(?:^|$)|a",
            "^|.*",
            "^|",
            "^|[^a]",
            "^|é",
            "^|🚀",
        ]) {
            const h = inspectNfa(precompileRegexNfaBytes(pat)!);
            expect(h.prefixKind, `pattern ${pat}`).toBe(PREFIX_NONE);
        }
    });

    it("sets NFA_FEAT_EXTENDED only when a static NFA actually uses an extended fast-path", () => {
        // Lean patterns (NFA_FEAT_EXTENDED === 0)
        for (const pat of [
            "^[a-z0-9_-]+$",
            "(?i)bot[0-9]+:[A-Za-z0-9_-]+",
            "(?m)^##\\s+(.+)$", // Pass 3 strips ANY_FLAG_LOOP because `$` is OP_ASSERT
            "[a-z]+",
            "\\d+",
            "^foo|^bar",
            "https?://",
        ]) {
            const blob = precompileRegexNfaBytes(pat)!;
            expect(nfaBlobNeedsExtendedExec(blob), `lean pattern ${pat}`).toBe(false);
            expect(inspectNfa(blob).featExtended, `lean bit ${pat}`).toBe(0);
        }

        // Extended patterns (NFA_FEAT_EXTENDED === 1)
        for (const pat of [
            "(?s)<!--\\s*meta\\s+(.*?)\\s*-->", // verified ANY_FLAG_LOOP
            "(?i)(\\d+)\\s*(d|h|min|m|s)\\b",    // hasGPlus === 1
            PATH_TRAV_PAT,                       // PREFIX_BOS_CLASS
            "\\.\\./|\\.\\.\\\\|%2e|%2f",       // alternation PREFIX_CLASS
            "(?i)error|warn|fail",               // alternation PREFIX_CLASS
        ]) {
            const blob = precompileRegexNfaBytes(pat)!;
            expect(nfaBlobNeedsExtendedExec(blob), `extended pattern ${pat}`).toBe(true);
            expect(inspectNfa(blob).featExtended, `extended bit ${pat}`).toBe(1);
        }

        // Short/empty blobs return false safely
        expect(nfaBlobNeedsExtendedExec(new Uint8Array(0))).toBe(false);
        expect(nfaBlobNeedsExtendedExec(new Uint8Array(39))).toBe(false);
    });
});

// =============================================================================
// 2. Native WASM === Pure-JS Interpreter === JS RegExp Parity on PREFIX_BOS_CLASS
// =============================================================================

describe("PREFIX_BOS_CLASS full 7-builtin parity (native WASM === interpreter === JS RegExp)", () => {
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

    const checkAll7 = (pat: string, input: string, startIndices: number[] = [0, 1, 2]): void => {
        const jsSingle = toJsRegExp(pat, "");
        const jsGlobal = toJsRegExp(pat, "g");

        const expTest = jsSingle.test(input);
        const mSingle = jsSingle.exec(input);
        const expMatch = mSingle ? mSingle[0]! : "";
        const expCaps = mSingle ? Array.from(mSingle, g => g ?? "") : [];
        const expAll = Array.from(input.matchAll(jsGlobal), m => m[0]!);
        const expFindAll = Array.from(input.matchAll(jsGlobal), m => Array.from(m, g => g ?? ""));
        const expReplace = input.replace(jsGlobal, "[$&]");

        for (const [label, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
            const reset = ex.__heap_reset as () => void;
            const rTest = ex.regexTest as (p: number, s: number) => number;
            const rMatch = ex.regexMatch as (p: number, s: number) => number;
            const rCaps = ex.regexCaptures as (p: number, s: number) => number;
            const rCapsAt = ex.regexCapturesAt as (p: number, s: number, idx: number) => number;
            const rMatchAll = ex.regexMatchAll as (p: number, s: number) => number;
            const rFindAll = ex.regexFindAllCaptures as (p: number, s: number) => number;
            const rReplace = ex.regexReplace as (s: number, p: number, r: number) => number;

            reset();
            expect(rTest(allocString(ex, pat), allocString(ex, input)) !== 0, `${label} test (${pat}) on ${JSON.stringify(input)}`).toBe(expTest);

            reset();
            expect(readString(ex, rMatch(allocString(ex, pat), allocString(ex, input))), `${label} match (${pat})`).toBe(expMatch);

            reset();
            expect(readStringArray(ex, rCaps(allocString(ex, pat), allocString(ex, input))), `${label} captures (${pat})`).toEqual(expCaps);

            reset();
            expect(readStringArray(ex, rMatchAll(allocString(ex, pat), allocString(ex, input))), `${label} matchAll (${pat})`).toEqual(expAll);

            reset();
            expect(readNestedStringArray(ex, rFindAll(allocString(ex, pat), allocString(ex, input))), `${label} findAllCaptures (${pat})`).toEqual(expFindAll);

            reset();
            expect(readString(ex, rReplace(allocString(ex, input), allocString(ex, pat), allocString(ex, "[$&]"))), `${label} replace (${pat})`).toBe(expReplace);

            for (const idx of startIndices) {
                const jsAt = toJsRegExp(pat, "g");
                jsAt.lastIndex = idx;
                const mAt = idx <= input.length ? jsAt.exec(input) : null;
                const expAt = mAt ? Array.from(mAt, g => g ?? "") : [];
                reset();
                expect(
                    readStringArray(ex, rCapsAt(allocString(ex, pat), allocString(ex, input), idx)),
                    `${label} capturesAt(${idx}) (${pat}) on ${JSON.stringify(input)}`,
                ).toEqual(expAt);
            }
        }
    };

    it("matches JS RegExp on path traversal alternation at index 0, mid-string, overlaps, UTF-8, and 0-match paths", () => {
        const path31 = "/api/v2/items/alpha_beta/status";
        expect(path31.length).toBe(31);
        const path256 = "/api/v2/resources/alpha_beta_gamma_delta/items/item_0001_0002_0003/details/summary/report_2026_12_26_final_v1/segments/north_east_sector_42/metadata/index_status_overview_page_01/check_health_probe_endpoint_nominal_200_ok_padding_xyz_1234567890_abcdefg";
        expect(path256.length).toBeGreaterThanOrEqual(250);

        const inputs = [
            "../etc/passwd",
            "..",
            "../",
            "..a",
            "",
            "/a/../b",
            "/a/..",
            "/a/%2e%2e/b",
            "/a/%2E%2E/b",
            "/a/%2f/b",
            "/a/%2F/b",
            "/a/%5c/b",
            "/a/%5C/b",
            "/a/%00/b",
            "/a\\b",
            ".%2e%2e",
            ".\\b",
            ".//../",
            "/..x/..",
            "../a/../%2e%2e/\\b",
            "🚀/../café/%2e%2e",
            "../🚀/..",
            path31,
            path256,
        ];
        for (const s of inputs) {
            checkAll7(PATH_TRAV_PAT, s, [0, 1, 2, 4]);
        }
    });

    it("matches JS RegExp on ^foo|bar|baz, (?i)^err|warn, ^abc|bx, ^|a, ^foo|^bar, and (?:^|\\n)a|b", () => {
        const cases: Array<[string, string, number[]]> = [
            ["^foo|bar|baz", "foobar baz", [0, 1, 3, 7]],
            ["^foo|bar|baz", "xfoo bar baz", [0, 1, 5, 9]],
            ["^foo|bar|baz", "no match here", [0, 1]],
            ["(?i)^err|warn", "ERR: x WARN y err", [0, 1, 7]],
            ["(?i)^err|warn", "ok warn ERR", [0, 1, 3]],
            ["^abc|bx", "abx", [0, 1, 2]], // critical active-thread canSpawn overlap
            ["^abc|bx", "abc bx abx", [0, 1, 4]],
            ["^|a", "", [0, 1]],
            ["^|a", "a", [0, 1]],
            ["^|a", "ba", [0, 1, 2]],
            ["^|a", "xxayya", [0, 1, 2, 3]],
            ["^|a", "🚀a", [0, 2, 3]],
            ["^foo|^bar", "foo bar", [0, 1, 4]],
            ["^foo|^bar", "bar foo", [0, 1]],
            ["^foo|^bar", "xfoo bar", [0, 1]],
            ["(?:^|\\n)a|b", "a\na b xa", [0, 1, 2, 4]],
            ["(?:^|\\n)a|b", "xb\na", [0, 1, 2]],
        ];
        for (const [pat, s, idxs] of cases) {
            checkAll7(pat, s, idxs);
        }
    });

    it("handles malformed UTF-8 safely with PREFIX_BOS_CLASS without trapping", () => {
        const malformed = new Uint8Array([
            0xFF, 0xAF, 0xA5, 0xDC, // high-bit bytes equal to '/', '%', '\\' mod 0x80
            ...encoder.encode("/a"),
            0xE2, 0x80, // truncated 3-byte UTF-8
            ...encoder.encode("/../b"),
            0x80,
            ...encoder.encode("%2e%2e"),
        ]);
        const resetN = nativeEx.__heap_reset as () => void;
        const resetI = interpEx.__heap_reset as () => void;
        const maN = nativeEx.regexMatchAll as (p: number, s: number) => number;
        const maI = interpEx.regexMatchAll as (p: number, s: number) => number;
        resetN();
        resetI();
        const rN = readStringArray(nativeEx, maN(allocString(nativeEx, PATH_TRAV_PAT), allocRawBytesString(nativeEx, malformed)));
        const rI = readStringArray(interpEx, maI(allocString(interpEx, PATH_TRAV_PAT), allocRawBytesString(interpEx, malformed)));
        expect(rN).toEqual(rI);
        expect(rN).toEqual(["/../", "%2e%2e"]);
    });
});

// =============================================================================
// 3. PREFIX_BOS_CLASS Microbenchmarks (256 B & 5.6 KB 0-match paths)
// =============================================================================

describe("PREFIX_BOS_CLASS performance microbenchmarks", () => {
    it("achieves >= 3x speedup vs PREFIX_NONE and < 150 us on 256 B and 5.6 KB 0-match paths", async () => {
        const path256 = "/api/v2/resources/alpha_beta_gamma_delta/items/item_0001_0002_0003/details/summary/report_2026_12_26_final_v1/segments/north_east_sector_42/metadata/index_status_overview_page_01/check_health_probe_endpoint_nominal_200_ok_padding_xyz_1234567890_abcdefg";
        const path56k = path256.repeat(23);
        const bytes256 = encoder.encode(path256);
        const bytes56k = encoder.encode(path56k);
        expect(bytes256.byteLength).toBeGreaterThanOrEqual(250);
        expect(bytes56k.byteLength).toBeGreaterThanOrEqual(5600);

        const fastBlob = precompileRegexNfaBytes(PATH_TRAV_PAT)!;
        const naiveBlob = fastBlob.slice();
        new DataView(naiveBlob.buffer, naiveBlob.byteOffset, naiveBlob.byteLength).setInt32(36, PREFIX_NONE, true);

        const mod = new binaryen.Module();
        const offFast = 64;
        const offNaive = (offFast + fastBlob.byteLength + 15) & ~15;
        const heapStart = Math.max(4096, (offNaive + naiveBlob.byteLength + 4095) & ~4095);
        mod.setMemory(4, 256, "memory", [
            { offset: mod.i32.const(offFast), data: fastBlob },
            { offset: mod.i32.const(offNaive), data: naiveBlob },
        ]);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));
        emitAllocHelper(mod);
        mod.addFunctionExport("__alloc", "__alloc");
        mod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("__heap_reset", "__heap_reset");
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_test_nfa")!(mod);
        mod.addFunctionExport("__regex_test_nfa", "__regex_test_nfa");

        const ex = (await WebAssembly.instantiate(new WebAssembly.Module(mod.emitBinary() as BufferSource), {})).exports as Record<string, unknown>;
        const testNfa = ex.__regex_test_nfa as (nfa: number, s: number) => number;
        const reset = ex.__heap_reset as () => void;

        reset();
        expect(testNfa(offFast, allocRawBytesString(ex, bytes256))).toBe(0);
        reset();
        expect(testNfa(offNaive, allocRawBytesString(ex, bytes256))).toBe(0);
        reset();
        expect(testNfa(offFast, allocRawBytesString(ex, bytes56k))).toBe(0);
        reset();
        expect(testNfa(offNaive, allocRawBytesString(ex, bytes56k))).toBe(0);

        const measureUs = (nfaAddr: number, bytes: Uint8Array, iters: number): number => {
            for (let i = 0; i < 40; i++) {
                reset();
                testNfa(nfaAddr, allocRawBytesString(ex, bytes));
            }
            const samples: number[] = [];
            for (let b = 0; b < 5; b++) {
                const t0 = performance.now();
                for (let i = 0; i < iters; i++) {
                    reset();
                    testNfa(nfaAddr, allocRawBytesString(ex, bytes));
                }
                samples.push(((performance.now() - t0) * 1000) / iters);
            }
            samples.sort((a, b) => a - b);
            return samples[0]!;
        };

        const fast256Us = measureUs(offFast, bytes256, 2000);
        const naive256Us = measureUs(offNaive, bytes256, 400);
        expect(naive256Us / fast256Us, `256B speedup (${fast256Us.toFixed(2)} us vs ${naive256Us.toFixed(2)} us)`).toBeGreaterThanOrEqual(3);
        expect(fast256Us, "256B path traversal 0-match < 150 us").toBeLessThan(150);

        const fast56kUs = measureUs(offFast, bytes56k, 400);
        const naive56kUs = measureUs(offNaive, bytes56k, 60);
        expect(naive56kUs / fast56kUs, `5.6KB speedup (${fast56kUs.toFixed(2)} us vs ${naive56kUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(3);
        expect(fast56kUs, "5.6KB path traversal 0-match < 150 us").toBeLessThan(150);
    });
});

// =============================================================================
// 4. Lean vs Full `__regex_exec_compiled` Static-NFA Code Pruning (Stage 0 === Stage 2)
// =============================================================================

describe("Static-NFA lean vs full __regex_exec_compiled pruning and Stage 0 === Stage 2 parity", () => {
    const leanStaticModule: EdictModule = {
        kind: "module",
        id: "m_r14_lean",
        name: "lean_static",
        schemaVersion: "1.1",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn_slug",
                name: "is_slug",
                export: true,
                params: [{ kind: "param", id: "p_s1", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [call("c_slug", "regexTest", [lit("l_slug", "^[a-z0-9_-]+$"), ident("i_s1", "s")])],
            },
            {
                kind: "fn",
                id: "fn_redact",
                name: "redact_token",
                export: true,
                params: [{ kind: "param", id: "p_s2", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [call("c_red", "regexReplace", [ident("i_s2", "s"), lit("l_red", "(?i)bot[0-9]+:[A-Za-z0-9_-]+"), lit("l_rep", "[redacted]")])],
            },
            {
                kind: "fn",
                id: "fn_heading",
                name: "first_heading",
                export: true,
                params: [{ kind: "param", id: "p_s3", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [call("c_hd", "regexMatch", [lit("l_hd", "(?m)^##\\s+(.+)$"), ident("i_s3", "s")])],
            },
            {
                kind: "fn",
                id: "fn_words",
                name: "ascii_words",
                export: true,
                params: [{ kind: "param", id: "p_s4", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "basic", name: "String" } },
                contracts: [],
                body: [call("c_wd", "regexMatchAll", [lit("l_wd", "[a-z]+"), ident("i_s4", "s")])],
            },
            {
                kind: "fn",
                id: "fn_lean_main",
                name: "main",
                export: true,
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    { kind: "let", id: "l1", name: "ok1", value: call("cm1", "is_slug", [lit("ls1", "alpha_09-beta")]) },
                    { kind: "let", id: "l2", name: "ok2", value: { kind: "unop", id: "un1", op: "not", operand: call("cm2", "is_slug", [lit("ls2", "bad slug!")]) } },
                    { kind: "let", id: "l3", name: "red", value: call("cm3", "redact_token", [lit("ls3", "tok=BoT12345:AbC_99-z ok")]) },
                    { kind: "let", id: "l4", name: "hd", value: call("cm4", "first_heading", [lit("ls4", "intro\n## Section One\ntail")]) },
                    { kind: "let", id: "l5", name: "ws", value: call("cm5", "ascii_words", [lit("ls5", "123 alpha 🚀 beta 99")]) },
                    {
                        kind: "if",
                        id: "if_l",
                        condition: {
                            kind: "binop",
                            id: "ba1",
                            op: "and",
                            left: { kind: "binop", id: "ba2", op: "and", left: ident("io1", "ok1"), right: ident("io2", "ok2") },
                            right: {
                                kind: "binop",
                                id: "ba3",
                                op: "and",
                                left: { kind: "binop", id: "be1", op: "==", left: ident("ir1", "red"), right: lit("le1", "tok=[redacted] ok") },
                                right: {
                                    kind: "binop",
                                    id: "ba4",
                                    op: "and",
                                    left: { kind: "binop", id: "be2", op: "==", left: ident("ih1", "hd"), right: lit("le2", "## Section One") },
                                    right: { kind: "binop", id: "be3", op: "==", left: call("cal", "array_length", [ident("iw1", "ws")]), right: lit("l2n", 2) },
                                },
                            },
                        },
                        then: [lit("lpass", 77)],
                        else: [lit("lfail", 0)],
                    },
                ],
            },
        ],
    };

    const extendedStaticModule: EdictModule = {
        kind: "module",
        id: "m_r14_ext",
        name: "extended_static",
        schemaVersion: "1.1",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn_ext_meta",
                name: "get_meta",
                export: true,
                params: [{ kind: "param", id: "pe1", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "basic", name: "String" } },
                contracts: [],
                body: [call("ce1", "regexCaptures", [lit("le_meta", "(?s)<!--\\s*meta\\s+(.*?)\\s*-->"), ident("ie1", "s")])],
            },
            {
                kind: "fn",
                id: "fn_ext_dur",
                name: "get_durs",
                export: true,
                params: [{ kind: "param", id: "pe2", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "array", element: { kind: "basic", name: "String" } } },
                contracts: [],
                body: [call("ce2", "regexFindAllCaptures", [lit("le_dur", "(?i)(\\d+)\\s*(d|h|min|m|s)\\b"), ident("ie2", "s")])],
            },
            {
                kind: "fn",
                id: "fn_ext_trav",
                name: "has_trav",
                export: true,
                params: [{ kind: "param", id: "pe3", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [call("ce3", "regexTest", [lit("le_trav", PATH_TRAV_PAT), ident("ie3", "s")])],
            },
            {
                kind: "fn",
                id: "fn_ext_main",
                name: "main",
                export: true,
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    { kind: "let", id: "le_m", name: "mc", value: call("cem1", "get_meta", [lit("ls_m", "<!-- meta a-b-c -->")]) },
                    { kind: "let", id: "le_d", name: "dc", value: call("cem2", "get_durs", [lit("ls_d", "123 5h 10min")]) },
                    { kind: "let", id: "le_t", name: "tc", value: call("cem3", "has_trav", [lit("ls_t", "../etc/passwd")]) },
                    {
                        kind: "if",
                        id: "if_e",
                        condition: {
                            kind: "binop",
                            id: "be_all",
                            op: "and",
                            left: ident("itc", "tc"),
                            right: {
                                kind: "binop",
                                id: "be_2",
                                op: "and",
                                left: { kind: "binop", id: "be_m", op: "==", left: call("cgm", "array_get", [ident("imc", "mc"), lit("l1i", 1)]), right: lit("labc", "a-b-c") },
                                right: { kind: "binop", id: "be_d", op: "==", left: call("cgd", "array_length", [ident("idc", "dc")]), right: lit("l2i", 2) },
                            },
                        },
                        then: [lit("lepass", 88)],
                        else: [lit("lefail", 0)],
                    },
                ],
            },
        ],
    };

    const dynamicModule: EdictModule = {
        kind: "module",
        id: "m_r14_dyn",
        name: "dynamic_regex",
        schemaVersion: "1.1",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn_dyn",
                name: "dyn_test",
                export: true,
                params: [
                    { kind: "param", id: "pd1", name: "pat", type: { kind: "basic", name: "String" } },
                    { kind: "param", id: "pd2", name: "s", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [call("cd1", "regexTest", [ident("id1", "pat"), ident("id2", "s")])],
            },
            {
                kind: "fn",
                id: "fn_dyn_main",
                name: "main",
                export: true,
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: "if_d",
                        condition: call("cdm", "dyn_test", [lit("ldp", PATH_TRAV_PAT), lit("lds", "/a/%2e%2e/b")]),
                        then: [lit("ldpass", 99)],
                        else: [lit("ldfail", 0)],
                    },
                ],
            },
        ],
    };

    it("emits byte-for-byte identical __regex_exec_compiled in Stage 0 and Stage 2 across lean, extended, and dynamic modules and shrinks lean by >= 2,800 B", async () => {
        // Standalone lean vs full delta check
        const buildStandalone = (gen: (m: binaryen.Module) => void): Uint8Array => {
            const m = new binaryen.Module();
            m.setMemory(1, 256, "memory");
            m.addGlobal("__heap_start", binaryen.i32, false, m.i32.const(1024));
            m.addGlobal("__heap_ptr", binaryen.i32, true, m.i32.const(1024));
            m.addFunctionImport("__alloc", "p", "__alloc", binaryen.createType([binaryen.i32]), binaryen.i32);
            gen(m);
            const bytes = m.emitBinary();
            expect(extractWasmCodeBodies(bytes).length).toBe(1);
            expect(() => new WebAssembly.Module(bytes as BufferSource)).not.toThrow();
            return bytes;
        };
        const fullSingle = buildStandalone(generateRegexExecCompiled);
        const leanSingle = buildStandalone(generateRegexExecCompiledLean);
        expect(fullSingle.byteLength - leanSingle.byteLength).toBeGreaterThanOrEqual(2800);

        // Compile all 3 modules with Stage 0 and Stage 2
        const checkAndCompileBoth = async (mod: EdictModule) => {
            const chk = await check(mod);
            expect(chk.ok).toBe(true);
            const s0 = compile(mod, { typeInfo: chk.typeInfo, backend: "typescript" });
            expect(s0.ok).toBe(true);
            const s2 = compileWithSelfHosted(mod);
            expect(s2).not.toBeNull();
            expect(s2!.ok).toBe(true);
            if (!s0.ok || !s2 || !s2.ok) throw new Error("compile failed");
            return { s0: s0.wasm, s2: s2.wasm };
        };

        const leanRes = await checkAndCompileBoth(leanStaticModule);
        const extRes = await checkAndCompileBoth(extendedStaticModule);
        const dynRes = await checkAndCompileBoth(dynamicModule);

        // Extract normalized __regex_exec_compiled bodies and verify Stage 0 === Stage 2 BYTE-FOR-BYTE
        const leanBodyS0 = findNormalizedRegexExecBody(leanRes.s0);
        const leanBodyS2 = findNormalizedRegexExecBody(leanRes.s2);
        const extBodyS0 = findNormalizedRegexExecBody(extRes.s0);
        const extBodyS2 = findNormalizedRegexExecBody(extRes.s2);
        const dynBodyS0 = findNormalizedRegexExecBody(dynRes.s0);
        const dynBodyS2 = findNormalizedRegexExecBody(dynRes.s2);

        expect(Buffer.compare(leanBodyS0, leanBodyS2), "lean Stage 0 === Stage 2").toBe(0);
        expect(Buffer.compare(extBodyS0, extBodyS2), "extended Stage 0 === Stage 2").toBe(0);
        expect(Buffer.compare(dynBodyS0, dynBodyS2), "dynamic Stage 0 === Stage 2").toBe(0);

        // Confirm lean selected the pruned body (>= 2,800 B smaller) and extended/dynamic selected full
        expect(extBodyS0.byteLength - leanBodyS0.byteLength).toBeGreaterThanOrEqual(2800);
        expect(Buffer.compare(extBodyS0, dynBodyS0)).toBe(0);

        // Runtime parity on both Stage 0 and Stage 2 (native WASM + wasm-interpreter)
        for (const [label, res, expected] of [
            ["lean", leanRes, 77],
            ["extended", extRes, 88],
            ["dynamic", dynRes, 99],
        ] as const) {
            expect((await runDirect(res.s0, "main")).returnValue, `${label} S0 native`).toBe(expected);
            expect((await runDirect(res.s2, "main")).returnValue, `${label} S2 native`).toBe(expected);
            const interpS0 = wasmInstantiate(res.s0, {}, { maxSteps: 50_000_000 }).instance.exports;
            const interpS2 = wasmInstantiate(res.s2, {}, { maxSteps: 50_000_000 }).instance.exports;
            expect((interpS0.main as () => number)(), `${label} S0 interp`).toBe(expected);
            expect((interpS2.main as () => number)(), `${label} S2 interp`).toBe(expected);
        }
    });

    it("executes lean static-NFA module with 100% JS RegExp + wasm-interpreter parity across BOS, BOL, LIT, and CLASS patterns", async () => {
        const chk = await check(leanStaticModule);
        expect(chk.ok).toBe(true);
        const s2 = compileWithSelfHosted(leanStaticModule);
        expect(s2?.ok).toBe(true);
        if (!s2 || !s2.ok) return;

        const nativeEx = (await WebAssembly.instantiate(new WebAssembly.Module(s2.wasm as BufferSource), {})).exports as Record<string, unknown>;
        const interpEx = wasmInstantiate(s2.wasm, {}, { maxSteps: 50_000_000 }).instance.exports;

        for (const [label, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
            const reset = ex.__heap_reset as () => void;
            const isSlug = ex.is_slug as (s: number) => number;
            const redact = ex.redact_token as (s: number) => number;
            const firstHeading = ex.first_heading as (s: number) => number;
            const asciiWords = ex.ascii_words as (s: number) => number;

            for (const s of ["abc_123-xyz", "UPPER", "", "a b", "café", "0-9_a-z"]) {
                reset();
                expect(isSlug(allocString(ex, s)) !== 0, `${label} is_slug(${s})`).toBe(/^[a-z0-9_-]+$/u.test(s));
            }
            for (const s of [
                "clean text with no secrets",
                "bot123456:AA_bb-99 and BOT0:x",
                "🚀 prefix BoT42:tok_1 suffix café",
            ]) {
                reset();
                expect(readString(ex, redact(allocString(ex, s))), `${label} redact`).toBe(
                    s.replace(/bot[0-9]+:[A-Za-z0-9_-]+/giu, "[redacted]"),
                );
            }
            for (const s of [
                "no heading here",
                "## Top Heading",
                "line1\n  ## indented\n## Real Heading 🚀\nline4",
            ]) {
                reset();
                const m = /^##\s+(.+)$/mu.exec(s);
                expect(readString(ex, firstHeading(allocString(ex, s))), `${label} heading`).toBe(m ? m[0]! : "");
            }
            for (const s of [
                "123456",
                "hello WORLD foo123bar 🚀 baz",
                "",
            ]) {
                reset();
                expect(readStringArray(ex, asciiWords(allocString(ex, s))), `${label} words`).toEqual(
                    Array.from(s.matchAll(/[a-z]+/gu), m => m[0]!),
                );
            }
        }
    });
});

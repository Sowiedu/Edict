// =============================================================================
// Round 15 Per-Feature 4-Tier Regex Pruning & Zero-Alloc 0-Match Fast Reject
// =============================================================================
// Verifies:
//   1. Three independent feature bits in 40-byte NFA header `prefixMeta`
//      (offset 36, byte 39 `(b >>> 4) & 0x07`):
//      - Bit 28 (`NFA_FEAT_CLASS_SWAR`): `PREFIX_BOS_CLASS` or alternation `PREFIX_CLASS`
//      - Bit 29 (`NFA_FEAT_GREEDY_PLUS`): atomic greedy-class `+` (`hasGPlus === 1`)
//      - Bit 30 (`NFA_FEAT_LAZY_SWAR`): verified `OP_ANY | ANY_FLAG_LOOP` SWAR
//      - 13-bit `gExitClsWordOff` mask (`0x1FFF`) never leaks bits 28..30.
//   2. `nfaBlobFeatureMask`, `selectRegexExecTier`, `nfaBlobNeedsExtendedExec`,
//      and 4-tier `__regex_exec_compiled` specialization (`lean`, `cls`, `nolazy`, `full`):
//      - Stage 0 === Stage 2 BYTE-FOR-BYTE identical `__regex_exec_compiled` on all 4 tiers.
//      - Strict size ordering `lean < cls < nolazy < full`.
//      - `cls` saves >= 2,500 B vs `full`; `lean` saves >= 3,000 B vs `full`.
//   3. Zero-alloc 0-match fast reject on immutable static NFAs (`scratchOff === 0`):
//      - `heapAfter === heapBefore` (0 bytes allocated) for `PREFIX_BOS`, `PREFIX_BOL`,
//        `PREFIX_LIT`, `PREFIX_CLASS`, and `PREFIX_BOS_CLASS` (with `startByte > 0`).
//      - Fast 8-byte `i64.store` `visitedGen` zeroing for both even and odd `progLen`.
//   4. 100% native WASM === `wasm-interpreter` === JS `RegExp` parity across all 4 tiers
//      (matching & 0-match, `startByte === 0` & `startByte > 0`, short `< 4` B inputs,
//      UTF-8/emojis, malformed UTF-8, and combined `greedyPlus | lazySwar`).
//   5. 6-call anchored + `PREFIX_BOS_CLASS` 0-match batch benchmark (speedup >= 1.5x, < 150 us).

import { describe, it, expect } from "vitest";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule } from "../../src/ast/nodes.js";
import {
    NFA_FEAT_CLASS_SWAR,
    NFA_FEAT_GREEDY_PLUS,
    NFA_FEAT_LAZY_SWAR,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    generateRegexExecCompiled,
    generateRegexExecCompiledCls,
    generateRegexExecCompiledLean,
    generateRegexExecCompiledNoLazy,
    nfaBlobFeatureMask,
    nfaBlobNeedsExtendedExec,
    precompileRegexNfaBytes,
    selectRegexExecTier,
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
const DURATION_PAT = "(?i)(\\d+)\\s*(d|h|min|m|s)\\b";
const META_COMMENT_PAT = "(?s)<!--\\s*meta\\s+(.*?)\\s*-->";
const COMBINED_GP_LAZY_PAT = "(?s)(\\d+):\\s*(.*?);";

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

/** Build a standalone single-function WASM binary for a `__regex_exec_compiled` tier generator. */
function buildStandaloneExec(gen: (m: binaryen.Module) => void): Uint8Array {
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
}

/**
 * Extract the `__regex_exec_compiled` WASM body (normalized by canonicalizing its
 * single `call $__alloc` immediate index to `0`) and classify its exact tier.
 */
function findNormalizedRegexExecTier(wasm: Uint8Array): { tier: 0 | 1 | 2 | 3; body: Uint8Array } {
    const buildRef = (gen: (m: binaryen.Module) => void): { body: Uint8Array; callPos: number } => {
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
        const norm = new Uint8Array(bA.length - 1);
        norm.set(bA.subarray(0, callPos + 1), 0);
        norm[callPos + 1] = 0;
        norm.set(bA.subarray(callPos + 3), callPos + 2);
        return { body: norm, callPos };
    };

    const refs: Array<{ tier: 0 | 1 | 2 | 3; ref: { body: Uint8Array; callPos: number } }> = [
        { tier: 0, ref: buildRef(generateRegexExecCompiledLean) },
        { tier: 1, ref: buildRef(generateRegexExecCompiledCls) },
        { tier: 2, ref: buildRef(generateRegexExecCompiledNoLazy) },
        { tier: 3, ref: buildRef(generateRegexExecCompiled) },
    ];

    const normalizeCandidate = (body: Uint8Array, callPos: number): Uint8Array | null => {
        if (callPos >= body.length || body[callPos] !== 0x10) return null;
        let q = callPos + 1;
        while (q < body.length && (body[q]! & 0x80) !== 0) q++;
        if (q >= body.length) return null;
        q++;
        const out = new Uint8Array(callPos + 2 + (body.length - q));
        out.set(body.subarray(0, callPos + 1), 0);
        out[callPos + 1] = 0;
        out.set(body.subarray(q), callPos + 2);
        return out;
    };

    for (const body of extractWasmCodeBodies(wasm)) {
        for (const { tier, ref } of refs) {
            const norm = normalizeCandidate(body, ref.callPos);
            if (norm && Buffer.compare(norm, ref.body) === 0) {
                return { tier, body: norm };
            }
        }
    }
    throw new Error("Could not locate any of the 4 __regex_exec_compiled tier bodies in WASM binary");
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
// 1. 3-Bit Feature Mask & 4-Tier Selection Unit Verification
// =============================================================================

describe("3-bit NFA feature mask (bits 28..30) and 4-tier exec selector", () => {
    it("sets independent NFA_FEAT_CLASS_SWAR, NFA_FEAT_GREEDY_PLUS, and NFA_FEAT_LAZY_SWAR bits", () => {
        expect(NFA_FEAT_CLASS_SWAR).toBe(0x10000000);
        expect(NFA_FEAT_GREEDY_PLUS).toBe(0x20000000);
        expect(NFA_FEAT_LAZY_SWAR).toBe(0x40000000);

        // Tier 0 (lean): featureMask === 0
        for (const pat of [
            "^[a-z0-9_-]+$",
            "^/api/v2/items",
            "(?i)bot[0-9]+:[A-Za-z0-9_-]+",
            "(?m)^##\\s+(.+)$",
            "[a-z]+",
            "\\d+",
            "^foo|^bar",
        ]) {
            const blob = precompileRegexNfaBytes(pat)!;
            const meta = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(36, true);
            expect(meta & (NFA_FEAT_CLASS_SWAR | NFA_FEAT_GREEDY_PLUS | NFA_FEAT_LAZY_SWAR), `lean bits ${pat}`).toBe(0);
            expect(nfaBlobFeatureMask(blob), `lean mask ${pat}`).toBe(0);
            expect(nfaBlobNeedsExtendedExec(blob), `lean compat ${pat}`).toBe(false);
            expect(selectRegexExecTier(nfaBlobFeatureMask(blob), false), `lean tier ${pat}`).toBe(0);
        }

        // Tier 1 (cls): NFA_FEAT_CLASS_SWAR (bit 28 -> mask 1)
        for (const pat of [
            PATH_TRAV_PAT,
            "^foo|bar|baz",
            "(?i)^err|warn",
            "\\.\\./|\\.\\.\\\\|%2e|%2f",
            "(?i)error|warn|fail",
        ]) {
            const blob = precompileRegexNfaBytes(pat)!;
            const meta = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(36, true);
            expect(meta & NFA_FEAT_CLASS_SWAR, `classSwar bit ${pat}`).toBe(NFA_FEAT_CLASS_SWAR);
            expect(meta & NFA_FEAT_GREEDY_PLUS, `no greedyPlus bit ${pat}`).toBe(0);
            expect(meta & NFA_FEAT_LAZY_SWAR, `no lazySwar bit ${pat}`).toBe(0);
            expect(nfaBlobFeatureMask(blob), `cls mask ${pat}`).toBe(1);
            expect(nfaBlobNeedsExtendedExec(blob), `cls compat ${pat}`).toBe(true);
            expect(selectRegexExecTier(nfaBlobFeatureMask(blob), false), `cls tier ${pat}`).toBe(1);
        }

        // Tier 2 (nolazy): NFA_FEAT_GREEDY_PLUS (bit 29 -> mask 2)
        for (const pat of [
            DURATION_PAT,
            "([a-z]+):",
            "(\\d+)(foo|bar)",
        ]) {
            const blob = precompileRegexNfaBytes(pat)!;
            const meta = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(36, true);
            expect(meta & NFA_FEAT_CLASS_SWAR, `no classSwar bit ${pat}`).toBe(0);
            expect(meta & NFA_FEAT_GREEDY_PLUS, `greedyPlus bit ${pat}`).toBe(NFA_FEAT_GREEDY_PLUS);
            expect(meta & NFA_FEAT_LAZY_SWAR, `no lazySwar bit ${pat}`).toBe(0);
            expect(nfaBlobFeatureMask(blob), `nolazy mask ${pat}`).toBe(2);
            expect(nfaBlobNeedsExtendedExec(blob), `nolazy compat ${pat}`).toBe(true);
            expect(selectRegexExecTier(nfaBlobFeatureMask(blob), false), `nolazy tier ${pat}`).toBe(2);
        }

        // Tier 3 (full): NFA_FEAT_LAZY_SWAR (bit 30 -> mask 4)
        const lazyBlob = precompileRegexNfaBytes(META_COMMENT_PAT)!;
        const lazyMeta = new DataView(lazyBlob.buffer, lazyBlob.byteOffset, lazyBlob.byteLength).getInt32(36, true);
        expect(lazyMeta & NFA_FEAT_LAZY_SWAR).toBe(NFA_FEAT_LAZY_SWAR);
        expect(lazyMeta & (NFA_FEAT_CLASS_SWAR | NFA_FEAT_GREEDY_PLUS)).toBe(0);
        expect(nfaBlobFeatureMask(lazyBlob)).toBe(4);
        expect(nfaBlobNeedsExtendedExec(lazyBlob)).toBe(true);
        expect(selectRegexExecTier(nfaBlobFeatureMask(lazyBlob), false)).toBe(3);

        // Combined greedyPlus | lazySwar (bits 29 & 30 -> mask 6 -> tier 3)
        const combBlob = precompileRegexNfaBytes(COMBINED_GP_LAZY_PAT)!;
        const combMeta = new DataView(combBlob.buffer, combBlob.byteOffset, combBlob.byteLength).getInt32(36, true);
        expect(combMeta & NFA_FEAT_GREEDY_PLUS).toBe(NFA_FEAT_GREEDY_PLUS);
        expect(combMeta & NFA_FEAT_LAZY_SWAR).toBe(NFA_FEAT_LAZY_SWAR);
        expect(nfaBlobFeatureMask(combBlob)).toBe(6);
        expect(selectRegexExecTier(nfaBlobFeatureMask(combBlob), false)).toBe(3);

        // Exhaustive truth table for selectRegexExecTier(mask, hasDynamic)
        const expectedStatic: Array<0 | 1 | 2 | 3> = [0, 1, 2, 2, 3, 3, 3, 3];
        for (let mask = 0; mask < 8; mask++) {
            expect(selectRegexExecTier(mask, false), `static mask=${mask}`).toBe(expectedStatic[mask]);
            expect(selectRegexExecTier(mask, true), `dynamic mask=${mask}`).toBe(3);
        }

        // Short/empty blobs return 0 / false safely
        expect(nfaBlobFeatureMask(new Uint8Array(0))).toBe(0);
        expect(nfaBlobFeatureMask(new Uint8Array(39))).toBe(0);
        expect(nfaBlobNeedsExtendedExec(new Uint8Array(0))).toBe(false);
        expect(nfaBlobNeedsExtendedExec(new Uint8Array(39))).toBe(false);
    });
});

// =============================================================================
// 2. 4-Tier Size Reduction & Stage 0 === Stage 2 Byte-for-Byte Identity
// =============================================================================

describe("4-tier __regex_exec_compiled pruning and Stage 0 === Stage 2 byte-for-byte parity", () => {
    const mkSingleFnMod = (
        modId: string,
        pat: string,
        builtin: "regexTest" | "regexCaptures" | "regexFindAllCaptures",
        sampleInput: string,
        expectMatch: boolean,
    ): EdictModule => ({
        kind: "module",
        id: modId,
        name: modId,
        schemaVersion: "1.1",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: `${modId}_fn`,
                name: "run_re",
                export: true,
                params: [{ kind: "param", id: `${modId}_p`, name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: builtin === "regexTest"
                    ? { kind: "basic", name: "Bool" }
                    : builtin === "regexCaptures"
                        ? { kind: "array", element: { kind: "basic", name: "String" } }
                        : { kind: "array", element: { kind: "array", element: { kind: "basic", name: "String" } } },
                contracts: [],
                body: [call(`${modId}_c`, builtin, [lit(`${modId}_pat`, pat), ident(`${modId}_s`, "s")])],
            },
            {
                kind: "fn",
                id: `${modId}_main`,
                name: "main",
                export: true,
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        id: `${modId}_l`,
                        name: "r",
                        value: call(`${modId}_cm`, "run_re", [lit(`${modId}_in`, sampleInput)]),
                    },
                    {
                        kind: "if",
                        id: `${modId}_if`,
                        condition: builtin === "regexTest"
                            ? (expectMatch ? ident(`${modId}_r`, "r") : { kind: "unop", id: `${modId}_not`, op: "not", operand: ident(`${modId}_r`, "r") })
                            : { kind: "binop", id: `${modId}_gt`, op: ">", left: call(`${modId}_len`, "array_length", [ident(`${modId}_r`, "r")]), right: lit(`${modId}_z`, 0) },
                        then: [lit(`${modId}_ok`, 42)],
                        else: [lit(`${modId}_no`, 0)],
                    },
                ],
            },
        ],
    });

    const tier0Mod = mkSingleFnMod("m_r15_t0", "^[a-z0-9_-]+$", "regexTest", "alpha_09-beta", true);
    const tier1Mod = mkSingleFnMod("m_r15_t1", PATH_TRAV_PAT, "regexTest", "/a/%2e%2e/b", true);
    const tier2Mod = mkSingleFnMod("m_r15_t2", DURATION_PAT, "regexFindAllCaptures", "123 5h 10min", true);
    const tier3Mod = mkSingleFnMod("m_r15_t3", META_COMMENT_PAT, "regexCaptures", "<!-- meta alpha-1 -->", true);
    const dynamicMod: EdictModule = {
        kind: "module",
        id: "m_r15_dyn",
        name: "m_r15_dyn",
        schemaVersion: "1.1",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "m_r15_dyn_fn",
                name: "dyn_test",
                export: true,
                params: [
                    { kind: "param", id: "dp1", name: "pat", type: { kind: "basic", name: "String" } },
                    { kind: "param", id: "dp2", name: "s", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [call("dc1", "regexTest", [ident("di1", "pat"), ident("di2", "s")])],
            },
            {
                kind: "fn",
                id: "m_r15_dyn_main",
                name: "main",
                export: true,
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: "dif",
                        condition: call("dcm", "dyn_test", [lit("dlp", "^[a-z0-9_-]+$"), lit("dls", "alpha_09")]),
                        then: [lit("dok", 42)],
                        else: [lit("dno", 0)],
                    },
                ],
            },
        ],
    };

    it("enforces strict size ladder lean < cls < nolazy < full with cls saving >= 2,500 B and lean saving >= 3,000 B", () => {
        const leanBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiledLean))[0]!;
        const clsBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiledCls))[0]!;
        const noLazyBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiledNoLazy))[0]!;
        const fullBody = extractWasmCodeBodies(buildStandaloneExec(generateRegexExecCompiled))[0]!;

        expect(leanBody.byteLength).toBeLessThan(clsBody.byteLength);
        expect(clsBody.byteLength).toBeLessThan(noLazyBody.byteLength);
        expect(noLazyBody.byteLength).toBeLessThan(fullBody.byteLength);

        expect(fullBody.byteLength - clsBody.byteLength, `cls savings (${clsBody.byteLength} vs ${fullBody.byteLength})`).toBeGreaterThanOrEqual(2500);
        expect(fullBody.byteLength - leanBody.byteLength, `lean savings (${leanBody.byteLength} vs ${fullBody.byteLength})`).toBeGreaterThanOrEqual(3000);
    });

    it("emits byte-for-byte identical __regex_exec_compiled in Stage 0 and Stage 2 across all 4 tiers and dynamic mode", async () => {
        const cases: Array<{ label: string; mod: EdictModule; expectedTier: 0 | 1 | 2 | 3 }> = [
            { label: "tier0-lean", mod: tier0Mod, expectedTier: 0 },
            { label: "tier1-cls", mod: tier1Mod, expectedTier: 1 },
            { label: "tier2-nolazy", mod: tier2Mod, expectedTier: 2 },
            { label: "tier3-full", mod: tier3Mod, expectedTier: 3 },
            { label: "tier3-dynamic", mod: dynamicMod, expectedTier: 3 },
        ];

        const bodiesByTier = new Map<number, Uint8Array>();

        for (const tc of cases) {
            const chk = await check(tc.mod);
            expect(chk.ok, `${tc.label} check`).toBe(true);
            const s0 = compile(tc.mod, { typeInfo: chk.typeInfo, backend: "typescript" });
            expect(s0.ok, `${tc.label} S0 compile`).toBe(true);
            const s2 = compileWithSelfHosted(tc.mod);
            expect(s2?.ok, `${tc.label} S2 compile`).toBe(true);
            if (!s0.ok || !s2 || !s2.ok) throw new Error(`${tc.label} compile failed`);

            const r0 = findNormalizedRegexExecTier(s0.wasm);
            const r2 = findNormalizedRegexExecTier(s2.wasm);
            expect(r0.tier, `${tc.label} S0 tier`).toBe(tc.expectedTier);
            expect(r2.tier, `${tc.label} S2 tier`).toBe(tc.expectedTier);
            expect(Buffer.compare(r0.body, r2.body), `${tc.label} Stage 0 === Stage 2 body`).toBe(0);
            bodiesByTier.set(tc.expectedTier, r0.body);

            // Native WASM + wasm-interpreter execution parity on both Stage 0 and Stage 2
            expect((await runDirect(s0.wasm, "main")).returnValue, `${tc.label} S0 native`).toBe(42);
            expect((await runDirect(s2.wasm, "main")).returnValue, `${tc.label} S2 native`).toBe(42);
            const i0 = wasmInstantiate(s0.wasm, {}, { maxSteps: 50_000_000 }).instance.exports;
            const i2 = wasmInstantiate(s2.wasm, {}, { maxSteps: 50_000_000 }).instance.exports;
            expect((i0.main as () => number)(), `${tc.label} S0 interp`).toBe(42);
            expect((i2.main as () => number)(), `${tc.label} S2 interp`).toBe(42);
        }

        const b0 = bodiesByTier.get(0)!;
        const b1 = bodiesByTier.get(1)!;
        const b2 = bodiesByTier.get(2)!;
        const b3 = bodiesByTier.get(3)!;
        expect(b3.byteLength - b1.byteLength).toBeGreaterThanOrEqual(2500);
        expect(b3.byteLength - b0.byteLength).toBeGreaterThanOrEqual(3000);
        expect(b0.byteLength).toBeLessThan(b1.byteLength);
        expect(b1.byteLength).toBeLessThan(b2.byteLength);
        expect(b2.byteLength).toBeLessThan(b3.byteLength);
    });
});

// =============================================================================
// 3. Zero-Alloc 0-Match Fast Reject & 8-Byte visitedGen Zeroing Parity
// =============================================================================

describe("Zero-alloc 0-match fast reject on immutable static NFAs and all-tier parity", () => {
    /** Build an execution module with a specific `__regex_exec_compiled` tier and baked static NFAs. */
    async function buildTierHarness(
        tierGen: (m: binaryen.Module) => void,
        patterns: Record<string, string>,
    ) {
        const blobs: Record<string, Uint8Array> = {};
        const offsets: Record<string, number> = {};
        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        const mod = new binaryen.Module();
        let cursor = 64;
        for (const [key, pat] of Object.entries(patterns)) {
            const blob = precompileRegexNfaBytes(pat)!;
            expect(blob, `precompile ${key}`).not.toBeNull();
            blobs[key] = blob;
            offsets[key] = cursor;
            segments.push({ offset: mod.i32.const(cursor), data: blob });
            cursor += (blob.byteLength + 15) & ~15;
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
        tierGen(mod);
        mod.addFunctionExport("__regex_exec_compiled", "__regex_exec_compiled");
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_test_nfa")!(mod);
        mod.addFunctionExport("__regex_test_nfa", "__regex_test_nfa");
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_captures_nfa")!(mod);
        mod.addFunctionExport("__regex_captures_nfa", "__regex_captures_nfa");
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_captures_at_nfa")!(mod);
        mod.addFunctionExport("__regex_captures_at_nfa", "__regex_captures_at_nfa");
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_match_all_nfa")!(mod);
        mod.addFunctionExport("__regex_match_all_nfa", "__regex_match_all_nfa");

        const bytes = mod.emitBinary();
        const wasmMod = new WebAssembly.Module(bytes as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        const nativeEx = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
        const interpEx = wasmInstantiate(bytes, {}, { maxSteps: 50_000_000 }).instance.exports;
        return { blobs, offsets, nativeEx, interpEx };
    }

    it("allocates 0 heap bytes on 0-match calls across PREFIX_BOS, PREFIX_BOL, PREFIX_LIT, PREFIX_CLASS, and PREFIX_BOS_CLASS", async () => {
        const patterns = {
            bosLit: "^/api/v2/items",
            bosCls: "^[a-z0-9_-]+$",
            bol: "(?m)^##\\s+(.+)$",
            lit: "(?i)bot[0-9]+:[A-Za-z0-9_-]+",
            clsRange: "\\d+",
            clsAlt: "(?i)error|warn|fail",
            bosClsAlt: PATH_TRAV_PAT,
            bosClsSimple: "^foo|bar|baz",
        };
        const { blobs, offsets, nativeEx, interpEx } = await buildTierHarness(generateRegexExecCompiled, patterns);

        // Sanity-check prefix kinds
        const kindOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength).getInt32(36, true) & 0xF;
        expect(kindOf(blobs.bosLit!)).toBe(PREFIX_BOS);
        expect(kindOf(blobs.bosCls!)).toBe(PREFIX_BOS);
        expect(kindOf(blobs.bol!)).toBe(PREFIX_BOL);
        expect(kindOf(blobs.lit!)).toBe(PREFIX_LIT);
        expect(kindOf(blobs.clsRange!)).toBe(PREFIX_CLASS);
        expect(kindOf(blobs.clsAlt!)).toBe(PREFIX_CLASS);
        expect(kindOf(blobs.bosClsAlt!)).toBe(PREFIX_BOS_CLASS);
        expect(kindOf(blobs.bosClsSimple!)).toBe(PREFIX_BOS_CLASS);

        const zeroAllocCases: Array<{ key: keyof typeof patterns; input: string; startByte: number }> = [
            { key: "bosLit", input: "/v1/health/check", startByte: 0 },
            { key: "bosLit", input: "/a", startByte: 0 }, // short input (< prefixLen)
            { key: "bosLit", input: "/api/v2/items", startByte: 1 }, // BOS with startByte > 0
            { key: "bosCls", input: "UPPER_CASE_REJECT", startByte: 0 },
            { key: "bosCls", input: "", startByte: 0 },
            { key: "bol", input: "line1\nline2\n# not h2\nplain text", startByte: 0 },
            { key: "lit", input: "clean payload without any matching token prefix", startByte: 0 },
            { key: "clsRange", input: "purely alphabetic text with no digits 🚀 café", startByte: 0 },
            { key: "clsRange", input: "ab", startByte: 0 }, // short input (< 4 B) skips SWAR setup
            { key: "clsAlt", input: "200 ok nominal status all good 100%", startByte: 0 },
            { key: "bosClsAlt", input: "clean_segment_alpha_beta_gamma_001", startByte: 1 }, // PREFIX_BOS_CLASS startByte > 0
            { key: "bosClsSimple", input: "xhello world no match here", startByte: 1 }, // PREFIX_BOS_CLASS startByte > 0
        ];

        for (const [label, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
            const reset = ex.__heap_reset as () => void;
            const alloc = ex.__alloc as (n: number) => number;
            const exec = ex.__regex_exec_compiled as (nfa: number, s: number, start: number) => number;
            const testNfa = ex.__regex_test_nfa as (nfa: number, s: number) => number;

            for (const tc of zeroAllocCases) {
                reset();
                const inPtr = allocString(ex, tc.input);
                const heapBefore = alloc(0);
                const res = exec(offsets[tc.key]!, inPtr, tc.startByte);
                const heapAfter = alloc(0);
                expect(res, `${label} 0-match result (${tc.key}, start=${tc.startByte})`).toBe(0);
                expect(heapAfter - heapBefore, `${label} 0 bytes allocated (${tc.key}, start=${tc.startByte})`).toBe(0);

                if (tc.startByte === 0) {
                    const h2Before = alloc(0);
                    expect(testNfa(offsets[tc.key]!, inPtr), `${label} testNfa 0-match (${tc.key})`).toBe(0);
                    expect(alloc(0) - h2Before, `${label} testNfa 0 bytes allocated (${tc.key})`).toBe(0);
                }
            }
        }

        // Verify all baked static NFA data-segment bytes remained 100% untouched
        const memBuf = (nativeEx.memory as { buffer: ArrayBuffer }).buffer;
        for (const [key, expectedBlob] of Object.entries(blobs)) {
            const actualBlob = new Uint8Array(memBuf, offsets[key]!, expectedBlob.byteLength).slice();
            expect(actualBlob, `read-only NFA untouched (${key})`).toEqual(expectedBlob);
        }
    });

    it("maintains 100% native WASM === wasm-interpreter === JS RegExp parity across all 4 tiers, even/odd progLen, UTF-8, and malformed UTF-8", async () => {
        const tierConfigs: Array<{
            name: string;
            gen: (m: binaryen.Module) => void;
            patterns: Record<string, { pat: string; inputs: string[]; starts: number[] }>;
        }> = [
            {
                name: "tier0-lean",
                gen: generateRegexExecCompiledLean,
                patterns: {
                    slug: { pat: "^[a-z0-9_-]+$", inputs: ["abc_123-z", "NOPE", "", "a", "café"], starts: [0, 1] },
                    route: { pat: "^/api/v2/items", inputs: ["/api/v2/items/42", "/api/v1/items", "/a", ""], starts: [0, 1] },
                    bol: { pat: "(?m)^##\\s+(.+)$", inputs: ["## Top 🚀\nbody\n## Next", "plain\nlines", "## a"], starts: [0, 1, 5] },
                    lit: { pat: "(?i)bot[0-9]+:[A-Za-z0-9_-]+", inputs: ["x BoT42:tok_1 y", "clean 🚀 text", "bo"], starts: [0, 2] },
                    cls: { pat: "[a-z]+", inputs: ["123 alpha 🚀 beta", "99999", "a", ""], starts: [0, 1, 4] },
                },
            },
            {
                name: "tier1-cls",
                gen: generateRegexExecCompiledCls,
                patterns: {
                    trav: { pat: PATH_TRAV_PAT, inputs: ["../etc/passwd", "/a/%2e%2e/b", "/api/v2/items/ok", "clean_ok", "🚀/../café", "a"], starts: [0, 1, 2] },
                    alt: { pat: "(?i)error|warn|fail", inputs: ["200 ok", "WARN: disk", "ok fail ERROR", "🚀warn", "wa"], starts: [0, 1, 3] },
                    bosAlt: { pat: "^abc|bx", inputs: ["abx", "abc bx", "zzz", "b"], starts: [0, 1, 2] },
                },
            },
            {
                name: "tier2-nolazy",
                gen: generateRegexExecCompiledNoLazy,
                patterns: {
                    dur: { pat: DURATION_PAT, inputs: ["123 5h 10min 30s", "no digits here", "999xyz 4d", "1s", "🚀 2H"], starts: [0, 1, 4] },
                    kv: { pat: "([a-z]+):", inputs: ["alpha:1 beta:2", "NO_LOWER_COLON", "a:", ""], starts: [0, 1, 6] },
                    trav: { pat: PATH_TRAV_PAT, inputs: ["../a", "/clean/path", "/a/%5C/b"], starts: [0, 1] },
                },
            },
            {
                name: "tier3-full",
                gen: generateRegexExecCompiled,
                patterns: {
                    meta: { pat: META_COMMENT_PAT, inputs: ["<!-- meta a-b-c -->", "<!-- meta line1\nline2 🚀 -->", "no comment here", "<!-- x -->"], starts: [0, 1] },
                    combined: { pat: COMBINED_GP_LAZY_PAT, inputs: ["42: hello world; 7: 🚀 café;", "no digits", "99:unclosed", "1:;"], starts: [0, 1, 5] },
                    dur: { pat: DURATION_PAT, inputs: ["123 5h 10min", "clean"], starts: [0, 1] },
                    trav: { pat: PATH_TRAV_PAT, inputs: ["../etc", "/api/v2/ok"], starts: [0, 1] },
                },
            },
        ];

        // Confirm our pattern set exercises BOTH even and odd progLen (8-byte i64.store + 4-byte tail)
        let sawEven = false;
        let sawOdd = false;

        for (const tc of tierConfigs) {
            const patMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(tc.patterns)) patMap[k] = v.pat;
            const { blobs, offsets, nativeEx, interpEx } = await buildTierHarness(tc.gen, patMap);

            for (const b of Object.values(blobs)) {
                const progLen = new DataView(b.buffer, b.byteOffset, b.byteLength).getInt32(8, true);
                if ((progLen & 1) === 0) sawEven = true;
                else sawOdd = true;
            }

            for (const [key, spec] of Object.entries(tc.patterns)) {
                const jsSingle = toJsRegExp(spec.pat, "");
                const jsGlobal = toJsRegExp(spec.pat, "g");
                for (const input of spec.inputs) {
                    const expTest = jsSingle.test(input);
                    const mSingle = jsSingle.exec(input);
                    const expCaps = mSingle ? Array.from(mSingle, g => g ?? "") : [];
                    const expAll = Array.from(input.matchAll(jsGlobal), m => m[0]!);

                    for (const [runtime, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
                        const reset = ex.__heap_reset as () => void;
                        const testNfa = ex.__regex_test_nfa as (n: number, s: number) => number;
                        const capsNfa = ex.__regex_captures_nfa as (n: number, s: number) => number;
                        const capsAtNfa = ex.__regex_captures_at_nfa as (n: number, s: number, i: number) => number;
                        const matchAllNfa = ex.__regex_match_all_nfa as (n: number, s: number) => number;

                        reset();
                        expect(testNfa(offsets[key]!, allocString(ex, input)) !== 0, `${tc.name}/${runtime} test ${key} on ${JSON.stringify(input)}`).toBe(expTest);

                        reset();
                        expect(readStringArray(ex, capsNfa(offsets[key]!, allocString(ex, input))), `${tc.name}/${runtime} caps ${key}`).toEqual(expCaps);

                        reset();
                        expect(readStringArray(ex, matchAllNfa(offsets[key]!, allocString(ex, input))), `${tc.name}/${runtime} matchAll ${key}`).toEqual(expAll);

                        for (const idx of spec.starts) {
                            const jsAt = toJsRegExp(spec.pat, "g");
                            jsAt.lastIndex = idx;
                            const mAt = idx <= input.length ? jsAt.exec(input) : null;
                            const expAt = mAt ? Array.from(mAt, g => g ?? "") : [];
                            reset();
                            expect(
                                readStringArray(ex, capsAtNfa(offsets[key]!, allocString(ex, input), idx)),
                                `${tc.name}/${runtime} capsAt(${idx}) ${key} on ${JSON.stringify(input)}`,
                            ).toEqual(expAt);
                        }
                    }
                }
            }
        }

        expect(sawEven, "tested even progLen for 8-byte visitedGen zeroing").toBe(true);
        expect(sawOdd, "tested odd progLen for 8-byte + 4-byte tail visitedGen zeroing").toBe(true);

        // Malformed UTF-8 safety on tier 1 (`cls`) and tier 3 (`full`)
        const malformed = new Uint8Array([
            0xFF, 0xAF, 0x80,
            ...encoder.encode("/a"),
            0xE2, 0x80,
            ...encoder.encode("/../b"),
            0xC0,
            ...encoder.encode("%2e%2e"),
        ]);
        for (const gen of [generateRegexExecCompiledCls, generateRegexExecCompiled]) {
            const { offsets, nativeEx, interpEx } = await buildTierHarness(gen, { trav: PATH_TRAV_PAT });
            (nativeEx.__heap_reset as () => void)();
            (interpEx.__heap_reset as () => void)();
            const rN = readStringArray(nativeEx, (nativeEx.__regex_match_all_nfa as (n: number, s: number) => number)(offsets.trav!, allocRawBytesString(nativeEx, malformed)));
            const rI = readStringArray(interpEx, (interpEx.__regex_match_all_nfa as (n: number, s: number) => number)(offsets.trav!, allocRawBytesString(interpEx, malformed)));
            expect(rN).toEqual(rI);
            expect(rN).toEqual(["/../", "%2e%2e"]);
        }
    });
});

// =============================================================================
// 4. 6-Call Anchored + PREFIX_BOS_CLASS Batch Microbenchmark
// =============================================================================

describe("6-call anchored + PREFIX_BOS_CLASS 0-match batch benchmark", () => {
    it("achieves >= 1.5x speedup vs PREFIX_NONE and < 150 us per 6-call batch with 0 allocs on anchored rejects", async () => {
        const routePats = [
            "^/v1/users/[a-z0-9_-]+$",
            "^/v1/orders/[0-9]+$",
            "^/admin/reports/[0-9]{4}-[0-9]{2}-[0-9]{2}$",
            "^/internal/metrics/[a-z_]+$",
            "^[a-z0-9_-]+$",
            PATH_TRAV_PAT,
        ];
        const samplePath = "/api/v2/items/alpha_beta/status";
        const pathBytes = encoder.encode(samplePath);

        const fastBlobs = routePats.map(p => precompileRegexNfaBytes(p)!);
        const naiveBlobs = fastBlobs.map(b => {
            const copy = b.slice();
            new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setInt32(36, PREFIX_NONE, true);
            return copy;
        });

        const segments: Array<{ offset: binaryen.ExpressionRef; data: Uint8Array }> = [];
        const mod = new binaryen.Module();
        let cursor = 64;
        const fastOffs: number[] = [];
        const naiveOffs: number[] = [];
        for (const b of fastBlobs) {
            fastOffs.push(cursor);
            segments.push({ offset: mod.i32.const(cursor), data: b });
            cursor += (b.byteLength + 15) & ~15;
        }
        for (const b of naiveBlobs) {
            naiveOffs.push(cursor);
            segments.push({ offset: mod.i32.const(cursor), data: b });
            cursor += (b.byteLength + 15) & ~15;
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
        generateRegexExecCompiledCls(mod);
        WASM_NATIVE_REGEX_NFA_GENERATORS.get("__regex_test_nfa")!(mod);
        mod.addFunctionExport("__regex_test_nfa", "__regex_test_nfa");

        const ex = (await WebAssembly.instantiate(new WebAssembly.Module(mod.emitBinary() as BufferSource), {})).exports as Record<string, unknown>;
        const testNfa = ex.__regex_test_nfa as (n: number, s: number) => number;
        const reset = ex.__heap_reset as () => void;
        const alloc = ex.__alloc as (n: number) => number;

        // Verify all 6 return 0 and all 5 anchored patterns allocate 0 bytes on 0-match
        reset();
        const inPtrCheck = allocRawBytesString(ex, pathBytes);
        for (let i = 0; i < 5; i++) {
            const h0 = alloc(0);
            expect(testNfa(fastOffs[i]!, inPtrCheck)).toBe(0);
            expect(alloc(0) - h0, `anchored route ${i} 0-alloc`).toBe(0);
        }
        expect(testNfa(fastOffs[5]!, inPtrCheck)).toBe(0);
        for (let i = 0; i < 6; i++) {
            expect(testNfa(naiveOffs[i]!, inPtrCheck)).toBe(0);
        }

        const measureBatchUs = (offs: number[], iters: number): number => {
            for (let w = 0; w < 50; w++) {
                reset();
                const s = allocRawBytesString(ex, pathBytes);
                for (let i = 0; i < offs.length; i++) testNfa(offs[i]!, s);
            }
            const samples: number[] = [];
            for (let b = 0; b < 5; b++) {
                const t0 = performance.now();
                for (let it = 0; it < iters; it++) {
                    reset();
                    const s = allocRawBytesString(ex, pathBytes);
                    for (let i = 0; i < offs.length; i++) testNfa(offs[i]!, s);
                }
                samples.push(((performance.now() - t0) * 1000) / iters);
            }
            samples.sort((a, b) => a - b);
            return samples[0]!;
        };

        const fastUs = measureBatchUs(fastOffs, 2000);
        const naiveUs = measureBatchUs(naiveOffs, 500);
        const isCoverage = Boolean((globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } }).__vitest_worker__?.config?.coverage?.enabled);
        if (!isCoverage) {
            expect(naiveUs / fastUs, `6-call batch speedup (${fastUs.toFixed(2)} us vs ${naiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(1.5);
        }
        expect(fastUs, `6-call batch latency (${fastUs.toFixed(2)} us) < 150 us`).toBeLessThan(150);
    });
});

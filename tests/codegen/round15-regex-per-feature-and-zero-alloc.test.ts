// =============================================================================
// Round 15 Per-Feature 4-Tier Regex Pruning & Zero-Alloc 0-Match Fast Reject
// =============================================================================
// Verifies (against Stage 2 self-hosted WASM `compile()`):
//   1. Three independent feature bits in 40-byte NFA header `prefixMeta`
//      (offset 36, byte 39 `(b >>> 4) & 0x07`):
//      - Bit 28 (`NFA_FEAT_CLASS_SWAR`): `PREFIX_BOS_CLASS` or alternation `PREFIX_CLASS`
//      - Bit 29 (`NFA_FEAT_GREEDY_PLUS`): atomic greedy-class `+` (`hasGPlus === 1`)
//      - Bit 30 (`NFA_FEAT_LAZY_SWAR`): verified `OP_ANY | ANY_FLAG_LOOP` SWAR
//   2. 4-tier `__regex_exec_compiled` specialization (`lean`, `cls`, `nolazy`, `full`)
//      in Stage 2:
//      - Strict size ordering `lean < cls < nolazy < full`.
//      - `cls` saves >= 2,500 B vs `full`; `lean` saves >= 3,000 B vs `full`.
//      - Dynamic regex module retains full-tier `__regex_exec_compiled`.
//   3. Zero-alloc 0-match fast reject on immutable static NFAs (`scratchOff === 0`):
//      - `heapAfter === heapBefore` (0 bytes allocated) for `PREFIX_BOS`, `PREFIX_BOL`,
//        `PREFIX_LIT`, `PREFIX_CLASS`, and `PREFIX_BOS_CLASS` (0-alloc NFA scratch on `startByte > 0`).
//      - Fast 8-byte `i64.store` `visitedGen` zeroing for both even and odd `progLen`.
//   4. 100% native WASM === `wasm-interpreter` === JS `RegExp` parity across all 4 tiers
//      (matching & 0-match, `startByte === 0` & `startByte > 0`, short `< 4` B inputs,
//      UTF-8/emojis, malformed UTF-8, and combined `greedyPlus | lazySwar`).
//   5. 6-call anchored + `PREFIX_BOS_CLASS` 0-match batch benchmark (speedup >= 1.5x, < 150 us).

import { describe, it, expect } from "vitest";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { Definition, EdictModule } from "../../src/ast/nodes.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const NFA_FEAT_CLASS_SWAR = 0x10000000;
const NFA_FEAT_GREEDY_PLUS = 0x20000000;
const NFA_FEAT_LAZY_SWAR = 0x40000000;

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

/** Find the `__regex_exec_compiled` body (5 KB..20 KB) in a compiled Stage 2 WASM binary. */
function findRegexExecBody(wasm: Uint8Array): Uint8Array {
    const execBodies = extractWasmCodeBodies(wasm).filter(b => b.byteLength >= 5000 && b.byteLength <= 20000);
    expect(execBodies.length).toBe(1);
    return execBodies[0]!;
}

/** Compile a minimal 1-function Stage 2 module with a constant regex literal and extract its baked static NFA blob. */
function extractStage2NfaBlob(pattern: string): Uint8Array {
    const mod: EdictModule = {
        kind: "module",
        id: "m_r15_extract",
        name: "r15_extract",
        schemaVersion: "1.1",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn_rt",
                name: "f",
                export: true,
                params: [{ kind: "param", id: "p_s", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [call("c_rt", "regexTest", [lit("l_p", pattern), ident("i_s", "s")])],
            },
        ],
    };
    const res = compile(mod);
    if (!res.ok) throw new Error(`Stage 2 compile failed for ${pattern}: ${JSON.stringify(res.errors)}`);
    const inst = new WebAssembly.Instance(new WebAssembly.Module(res.wasm as BufferSource), {});
    const mem = new Uint8Array((inst.exports.memory as WebAssembly.Memory).buffer);
    const totalBytes = new DataView(mem.buffer).getInt32(8, true);
    return mem.slice(8, 8 + totalBytes);
}

/** Walk all baked static NFA blobs laid out before `__get_heap_start()` in a Stage 2 module's memory. */
function scanStaticNfaOffsets(exports: Record<string, unknown>): Array<{ off: number; totalBytes: number; progLen: number; prefixMeta: number }> {
    const mem = exports.memory as { buffer: ArrayBuffer };
    const dv = new DataView(mem.buffer);
    const heapStart = (exports.__get_heap_start as () => number)();
    const found: Array<{ off: number; totalBytes: number; progLen: number; prefixMeta: number }> = [];
    let off = 8;
    while (off + 40 <= heapStart) {
        const totalBytes = dv.getInt32(off, true);
        const progOff = dv.getInt32(off + 4, true);
        const progLen = dv.getInt32(off + 8, true);
        const clsOff = dv.getInt32(off + 16, true);
        const scratchOff = dv.getInt32(off + 20, true);
        const prefixMeta = dv.getInt32(off + 36, true);
        if (
            progOff === 40
            && progLen > 0
            && clsOff === 40 + progLen * 4
            && scratchOff === 0
            && totalBytes >= clsOff
            && off + totalBytes <= heapStart
        ) {
            found.push({ off, totalBytes, progLen, prefixMeta });
            off += totalBytes;
        } else {
            off += 4;
        }
    }
    return found;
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
// 1. 3-Bit Feature Mask Verification on Stage 2 Baked Static NFA Blobs
// =============================================================================

describe("3-bit NFA feature mask (bits 28..30) in Stage 2 baked static NFAs", () => {
    it("sets independent NFA_FEAT_CLASS_SWAR, NFA_FEAT_GREEDY_PLUS, and NFA_FEAT_LAZY_SWAR bits", () => {
        // Tier 0 (lean): feature bits === 0
        for (const pat of [
            "^[a-z0-9_-]+$",
            "^/api/v2/items",
            "(?i)bot[0-9]+:[A-Za-z0-9_-]+",
            "(?m)^##\\s+(.+)$",
            "[a-z]+",
            "\\d+",
            "^foo|^bar",
        ]) {
            const blob = extractStage2NfaBlob(pat);
            const meta = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(36, true);
            expect(meta & (NFA_FEAT_CLASS_SWAR | NFA_FEAT_GREEDY_PLUS | NFA_FEAT_LAZY_SWAR), `lean bits ${pat}`).toBe(0);
        }

        // Tier 1 (cls): NFA_FEAT_CLASS_SWAR (bit 28)
        for (const pat of [
            PATH_TRAV_PAT,
            "^foo|bar|baz",
            "(?i)^err|warn",
            "\\.\\./|\\.\\.\\\\|%2e|%2f",
            "(?i)error|warn|fail",
        ]) {
            const blob = extractStage2NfaBlob(pat);
            const meta = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(36, true);
            expect(meta & NFA_FEAT_CLASS_SWAR, `classSwar bit ${pat}`).toBe(NFA_FEAT_CLASS_SWAR);
            expect(meta & NFA_FEAT_GREEDY_PLUS, `no greedyPlus bit ${pat}`).toBe(0);
            expect(meta & NFA_FEAT_LAZY_SWAR, `no lazySwar bit ${pat}`).toBe(0);
        }

        // Tier 2 (nolazy): NFA_FEAT_GREEDY_PLUS (bit 29)
        for (const pat of [
            DURATION_PAT,
            "([a-z]+):",
            "(\\d+)(foo|bar)",
        ]) {
            const blob = extractStage2NfaBlob(pat);
            const meta = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(36, true);
            expect(meta & NFA_FEAT_CLASS_SWAR, `no classSwar bit ${pat}`).toBe(0);
            expect(meta & NFA_FEAT_GREEDY_PLUS, `greedyPlus bit ${pat}`).toBe(NFA_FEAT_GREEDY_PLUS);
            expect(meta & NFA_FEAT_LAZY_SWAR, `no lazySwar bit ${pat}`).toBe(0);
        }

        // Tier 3 (full): NFA_FEAT_LAZY_SWAR (bit 30)
        const lazyBlob = extractStage2NfaBlob(META_COMMENT_PAT);
        const lazyMeta = new DataView(lazyBlob.buffer, lazyBlob.byteOffset, lazyBlob.byteLength).getInt32(36, true);
        expect(lazyMeta & NFA_FEAT_LAZY_SWAR).toBe(NFA_FEAT_LAZY_SWAR);
        expect(lazyMeta & (NFA_FEAT_CLASS_SWAR | NFA_FEAT_GREEDY_PLUS)).toBe(0);

        // Combined greedyPlus | lazySwar (bits 29 & 30)
        const combBlob = extractStage2NfaBlob(COMBINED_GP_LAZY_PAT);
        const combMeta = new DataView(combBlob.buffer, combBlob.byteOffset, combBlob.byteLength).getInt32(36, true);
        expect(combMeta & NFA_FEAT_GREEDY_PLUS).toBe(NFA_FEAT_GREEDY_PLUS);
        expect(combMeta & NFA_FEAT_LAZY_SWAR).toBe(NFA_FEAT_LAZY_SWAR);
    });
});

// =============================================================================
// 2. 4-Tier Size Reduction in Stage 2 (`lean < cls < nolazy < full`)
// =============================================================================

describe("4-tier __regex_exec_compiled pruning in Stage 2", () => {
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

    it("enforces strict 4-tier size ladder lean < cls < nolazy < full, dynamic === full, and native/interp execution parity", async () => {
        const cases: Array<{ label: string; mod: EdictModule; expectedTier: 0 | 1 | 2 | 3 }> = [
            { label: "tier0-lean", mod: tier0Mod, expectedTier: 0 },
            { label: "tier1-cls", mod: tier1Mod, expectedTier: 1 },
            { label: "tier2-nolazy", mod: tier2Mod, expectedTier: 2 },
            { label: "tier3-full", mod: tier3Mod, expectedTier: 3 },
            { label: "tier3-dynamic", mod: dynamicMod, expectedTier: 3 },
        ];

        const bodiesByLabel = new Map<string, Uint8Array>();

        for (const tc of cases) {
            const chk = await check(tc.mod);
            expect(chk.ok, `${tc.label} check`).toBe(true);
            const compiled = compile(tc.mod, { typeInfo: chk.typeInfo });
            expect(compiled.ok, `${tc.label} compile`).toBe(true);
            if (!compiled.ok) throw new Error(`${tc.label} compile failed`);

            expect(WebAssembly.Module.imports(new WebAssembly.Module(compiled.wasm as BufferSource))).toEqual([]);
            bodiesByLabel.set(tc.label, findRegexExecBody(compiled.wasm));

            // Native WASM + wasm-interpreter execution parity
            expect((await runDirect(compiled.wasm, "main")).returnValue, `${tc.label} native`).toBe(42);
            const interp = wasmInstantiate(compiled.wasm, {}, { maxSteps: 50_000_000 }).instance.exports;
            expect((interp.main as () => number)(), `${tc.label} interp`).toBe(42);
        }

        const b0 = bodiesByLabel.get("tier0-lean")!;
        const b1 = bodiesByLabel.get("tier1-cls")!;
        const b2 = bodiesByLabel.get("tier2-nolazy")!;
        const b3 = bodiesByLabel.get("tier3-full")!;
        const bDyn = bodiesByLabel.get("tier3-dynamic")!;

        expect(b0.byteLength).toBeLessThan(b1.byteLength);
        expect(b1.byteLength).toBeLessThan(b2.byteLength);
        expect(b2.byteLength).toBeLessThan(b3.byteLength);
        expect(bDyn.byteLength).toBe(b3.byteLength);

        expect(b3.byteLength - b1.byteLength, `cls savings (${b1.byteLength} vs ${b3.byteLength})`).toBeGreaterThanOrEqual(2500);
        expect(b3.byteLength - b0.byteLength, `lean savings (${b0.byteLength} vs ${b3.byteLength})`).toBeGreaterThanOrEqual(3000);
    });
});

// =============================================================================
// 3. Zero-Alloc 0-Match Fast Reject & 8-Byte visitedGen Zeroing Parity
// =============================================================================

describe("Zero-alloc 0-match fast reject on immutable static NFAs and all-tier parity", () => {
    /** Build a Stage 2 execution module with exported static-NFA wrappers for a set of patterns. */
    async function buildStage2TierHarness(
        modName: string,
        patterns: Record<string, string>,
    ) {
        const STR = { kind: "basic" as const, name: "String" as const };
        const INT = { kind: "basic" as const, name: "Int" as const };
        const BOOL = { kind: "basic" as const, name: "Bool" as const };
        const ARR_STR = { kind: "array" as const, element: STR };

        const definitions: Definition[] = [];
        for (const [key, pat] of Object.entries(patterns)) {
            definitions.push(
                {
                    kind: "fn", id: `fn_t_${key}`, name: `test_${key}`, export: true,
                    params: [{ kind: "param", id: `pt_${key}`, name: "s", type: STR }],
                    effects: ["pure"], returnType: BOOL, contracts: [],
                    body: [call(`ct_${key}`, "regexTest", [lit(`lt_${key}`, pat), ident(`at_${key}`, "s")])],
                },
                {
                    kind: "fn", id: `fn_c_${key}`, name: `caps_${key}`, export: true,
                    params: [{ kind: "param", id: `pc_${key}`, name: "s", type: STR }],
                    effects: ["pure"], returnType: ARR_STR, contracts: [],
                    body: [call(`cc_${key}`, "regexCaptures", [lit(`lc_${key}`, pat), ident(`ac_${key}`, "s")])],
                },
                {
                    kind: "fn", id: `fn_ca_${key}`, name: `caps_at_${key}`, export: true,
                    params: [
                        { kind: "param", id: `pca1_${key}`, name: "s", type: STR },
                        { kind: "param", id: `pca2_${key}`, name: "idx", type: INT },
                    ],
                    effects: ["pure"], returnType: ARR_STR, contracts: [],
                    body: [call(`cca_${key}`, "regexCapturesAt", [lit(`lca_${key}`, pat), ident(`aca1_${key}`, "s"), ident(`aca2_${key}`, "idx")])],
                },
                {
                    kind: "fn", id: `fn_ma_${key}`, name: `match_all_${key}`, export: true,
                    params: [{ kind: "param", id: `pma_${key}`, name: "s", type: STR }],
                    effects: ["pure"], returnType: ARR_STR, contracts: [],
                    body: [call(`cma_${key}`, "regexMatchAll", [lit(`lma_${key}`, pat), ident(`ama_${key}`, "s")])],
                },
            );
        }

        const mod: EdictModule = {
            kind: "module",
            id: `mod_${modName}`,
            name: modName,
            schemaVersion: "1.1",
            imports: [],
            definitions,
        };
        const res = compile(mod);
        expect(res.ok, `${modName} compile`).toBe(true);
        if (!res.ok) throw new Error(JSON.stringify(res.errors));
        const wasmMod = new WebAssembly.Module(res.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        const nativeEx = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
        const interpEx = wasmInstantiate(res.wasm, {}, { maxSteps: 50_000_000 }).instance.exports;
        const nfaInfos = scanStaticNfaOffsets(nativeEx);
        return { wasm: res.wasm, nfaInfos, nativeEx, interpEx };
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
        const { nfaInfos, nativeEx, interpEx } = await buildStage2TierHarness("r15_zero_alloc", patterns);

        // Sanity-check prefix kinds baked into static NFAs
        const expectedKinds: Record<keyof typeof patterns, number> = {
            bosLit: PREFIX_BOS,
            bosCls: PREFIX_BOS,
            bol: PREFIX_BOL,
            lit: PREFIX_LIT,
            clsRange: PREFIX_CLASS,
            clsAlt: PREFIX_CLASS,
            bosClsAlt: PREFIX_BOS_CLASS,
            bosClsSimple: PREFIX_BOS_CLASS,
        };
        for (const [key, expectedKind] of Object.entries(expectedKinds)) {
            const blob = extractStage2NfaBlob(patterns[key as keyof typeof patterns]);
            const kind = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getInt32(36, true) & 0xF;
            expect(kind, `prefixKind ${key}`).toBe(expectedKind);
        }

        // Snapshot read-only static NFA region before running
        const heapStart = (nativeEx.__get_heap_start as () => number)();
        const staticSnapshot = new Uint8Array((nativeEx.memory as { buffer: ArrayBuffer }).buffer, 0, heapStart).slice();
        expect(nfaInfos.length).toBe(Object.keys(patterns).length);

        const zeroAllocStart0Cases: Array<{ key: keyof typeof patterns; input: string }> = [
            { key: "bosLit", input: "/v1/health/check" },
            { key: "bosLit", input: "/a" }, // short input (< prefixLen)
            { key: "bosCls", input: "UPPER_CASE_REJECT" },
            { key: "bosCls", input: "" },
            { key: "bol", input: "line1\nline2\n# not h2\nplain text" },
            { key: "lit", input: "clean payload without any matching token prefix" },
            { key: "clsRange", input: "purely alphabetic text with no digits 🚀 café" },
            { key: "clsRange", input: "ab" }, // short input (< 4 B) skips SWAR setup
            { key: "clsAlt", input: "200 ok nominal status all good 100%" },
        ];

        // startByte > 0 fast-reject cases via regexCapturesAt (only allocates the 16B empty Array header, 0 bytes of NFA scratch)
        const zeroScratchStartGt0Cases: Array<{ key: keyof typeof patterns; input: string; startByte: number }> = [
            { key: "bosLit", input: "/api/v2/items", startByte: 1 },
            { key: "bosClsAlt", input: "clean_segment_alpha_beta_gamma_001", startByte: 1 },
            { key: "bosClsSimple", input: "xhello world no match here", startByte: 1 },
        ];

        for (const [label, ex] of [["native", nativeEx], ["interp", interpEx]] as const) {
            const reset = ex.__heap_reset as () => void;
            const getHeap = ex.__get_heap_ptr as () => number;

            for (const tc of zeroAllocStart0Cases) {
                reset();
                const inPtr = allocString(ex, tc.input);
                const testFn = ex[`test_${tc.key}`] as (s: number) => number;
                const heapBefore = getHeap();
                expect(testFn(inPtr), `${label} test 0-match (${tc.key})`).toBe(0);
                expect(getHeap() - heapBefore, `${label} test 0 bytes allocated (${tc.key})`).toBe(0);
            }

            for (const tc of zeroScratchStartGt0Cases) {
                reset();
                const inPtr = allocString(ex, tc.input);
                const capsAtFn = ex[`caps_at_${tc.key}`] as (s: number, idx: number) => number;
                const heapBefore = getHeap();
                const arrPtr = capsAtFn(inPtr, tc.startByte);
                const delta = getHeap() - heapBefore;
                expect(readStringArray(ex, arrPtr), `${label} capsAt 0-match (${tc.key}, start=${tc.startByte})`).toEqual([]);
                // Only the 16-byte empty Edict Array header (0 bytes of NFA scratch buffer allocated!)
                expect(delta, `${label} capsAt 0-scratch (${tc.key}, start=${tc.startByte})`).toBeLessThanOrEqual(16);
            }
        }

        // Verify all baked static NFA data-segment bytes remained 100% untouched
        const afterSnapshot = new Uint8Array((nativeEx.memory as { buffer: ArrayBuffer }).buffer, 0, heapStart).slice();
        expect(afterSnapshot).toEqual(staticSnapshot);
    });

    it("maintains 100% native WASM === wasm-interpreter === JS RegExp parity across all 4 tiers, even/odd progLen, UTF-8, and malformed UTF-8", async () => {
        const tierConfigs: Array<{
            name: string;
            patterns: Record<string, { pat: string; inputs: string[]; starts: number[] }>;
        }> = [
            {
                name: "tier0-lean",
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
                patterns: {
                    trav: { pat: PATH_TRAV_PAT, inputs: ["../etc/passwd", "/a/%2e%2e/b", "/api/v2/items/ok", "clean_ok", "🚀/../café", "a"], starts: [0, 1, 2] },
                    alt: { pat: "(?i)error|warn|fail", inputs: ["200 ok", "WARN: disk", "ok fail ERROR", "🚀warn", "wa"], starts: [0, 1, 3] },
                    bosAlt: { pat: "^abc|bx", inputs: ["abx", "abc bx", "zzz", "b"], starts: [0, 1, 2] },
                },
            },
            {
                name: "tier2-nolazy",
                patterns: {
                    dur: { pat: DURATION_PAT, inputs: ["123 5h 10min 30s", "no digits here", "999xyz 4d", "1s", "🚀 2H"], starts: [0, 1, 4] },
                    kv: { pat: "([a-z]+):", inputs: ["alpha:1 beta:2", "NO_LOWER_COLON", "a:", ""], starts: [0, 1, 6] },
                    trav: { pat: PATH_TRAV_PAT, inputs: ["../a", "/clean/path", "/a/%5C/b"], starts: [0, 1] },
                },
            },
            {
                name: "tier3-full",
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
        const execBodySizes: number[] = [];

        for (const tc of tierConfigs) {
            const patMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(tc.patterns)) patMap[k] = v.pat;
            const { wasm, nfaInfos, nativeEx, interpEx } = await buildStage2TierHarness(`r15_${tc.name.replace("-", "_")}`, patMap);

            execBodySizes.push(findRegexExecBody(wasm).byteLength);

            for (const info of nfaInfos) {
                if ((info.progLen & 1) === 0) sawEven = true;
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
                        const testFn = ex[`test_${key}`] as (s: number) => number;
                        const capsFn = ex[`caps_${key}`] as (s: number) => number;
                        const capsAtFn = ex[`caps_at_${key}`] as (s: number, i: number) => number;
                        const matchAllFn = ex[`match_all_${key}`] as (s: number) => number;

                        reset();
                        expect(testFn(allocString(ex, input)) !== 0, `${tc.name}/${runtime} test ${key} on ${JSON.stringify(input)}`).toBe(expTest);

                        reset();
                        expect(readStringArray(ex, capsFn(allocString(ex, input))), `${tc.name}/${runtime} caps ${key}`).toEqual(expCaps);

                        reset();
                        expect(readStringArray(ex, matchAllFn(allocString(ex, input))), `${tc.name}/${runtime} matchAll ${key}`).toEqual(expAll);

                        for (const idx of spec.starts) {
                            const jsAt = toJsRegExp(spec.pat, "g");
                            jsAt.lastIndex = idx;
                            const mAt = idx <= input.length ? jsAt.exec(input) : null;
                            const expAt = mAt ? Array.from(mAt, g => g ?? "") : [];
                            reset();
                            expect(
                                readStringArray(ex, capsAtFn(allocString(ex, input), idx)),
                                `${tc.name}/${runtime} capsAt(${idx}) ${key} on ${JSON.stringify(input)}`,
                            ).toEqual(expAt);
                        }
                    }
                }
            }
        }

        // Confirm the 4 harnesses genuinely exercised all 4 distinct Stage 2 tiers (strictly increasing body size)
        expect(execBodySizes[0]!).toBeLessThan(execBodySizes[1]!);
        expect(execBodySizes[1]!).toBeLessThan(execBodySizes[2]!);
        expect(execBodySizes[2]!).toBeLessThan(execBodySizes[3]!);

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
        for (const [label, pats] of [
            ["cls_malformed", { trav: PATH_TRAV_PAT }],
            ["full_malformed", { trav: PATH_TRAV_PAT, meta: META_COMMENT_PAT }],
        ] as Array<[string, Record<string, string>]>) {
            const { nativeEx, interpEx } = await buildStage2TierHarness(label, pats);
            (nativeEx.__heap_reset as () => void)();
            (interpEx.__heap_reset as () => void)();
            const rN = readStringArray(nativeEx, (nativeEx.match_all_trav as (s: number) => number)(allocRawBytesString(nativeEx, malformed)));
            const rI = readStringArray(interpEx, (interpEx.match_all_trav as (s: number) => number)(allocRawBytesString(interpEx, malformed)));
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

        const mod: EdictModule = {
            kind: "module",
            id: "mod_r15_batch6",
            name: "r15_batch6",
            schemaVersion: "1.1",
            imports: [],
            definitions: routePats.map((pat, i) => ({
                kind: "fn",
                id: `fn_r${i}`,
                name: `r${i}`,
                export: true,
                params: [{ kind: "param", id: `p_r${i}`, name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [call(`c_r${i}`, "regexTest", [lit(`l_r${i}`, pat), ident(`a_r${i}`, "s")])],
            })),
        };
        const res = compile(mod);
        expect(res.ok).toBe(true);
        if (!res.ok) return;

        const wasmMod = new WebAssembly.Module(res.wasm as BufferSource);
        expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
        const ex = (await WebAssembly.instantiate(wasmMod, {})).exports as Record<string, unknown>;
        const reset = ex.__heap_reset as () => void;
        const getHeap = ex.__get_heap_ptr as () => number;
        const mem = ex.memory as WebAssembly.Memory;
        const routeFns = routePats.map((_, i) => ex[`r${i}`] as (s: number) => number);

        const nfaInfos = scanStaticNfaOffsets(ex);
        expect(nfaInfos.length).toBe(6);
        const origMetas = nfaInfos.map(info => info.prefixMeta);

        const setAllMetas = (metas: number[]) => {
            const dv = new DataView(mem.buffer);
            for (let i = 0; i < nfaInfos.length; i++) {
                dv.setInt32(nfaInfos[i]!.off + 36, metas[i]!, true);
            }
        };

        // Verify all 6 return 0 and all 5 anchored patterns allocate 0 bytes on 0-match
        reset();
        const inPtrCheck = allocRawBytesString(ex, pathBytes);
        for (let i = 0; i < 5; i++) {
            const h0 = getHeap();
            expect(routeFns[i]!(inPtrCheck)).toBe(0);
            expect(getHeap() - h0, `anchored route ${i} 0-alloc`).toBe(0);
        }
        expect(routeFns[5]!(inPtrCheck)).toBe(0);

        setAllMetas(nfaInfos.map(() => PREFIX_NONE));
        for (let i = 0; i < 6; i++) {
            expect(routeFns[i]!(inPtrCheck)).toBe(0);
        }

        const measureBatchUs = (metas: number[], iters: number): number => {
            setAllMetas(metas);
            for (let w = 0; w < 50; w++) {
                reset();
                const s = allocRawBytesString(ex, pathBytes);
                for (let i = 0; i < routeFns.length; i++) routeFns[i]!(s);
            }
            const samples: number[] = [];
            for (let b = 0; b < 5; b++) {
                const t0 = performance.now();
                for (let it = 0; it < iters; it++) {
                    reset();
                    const s = allocRawBytesString(ex, pathBytes);
                    for (let i = 0; i < routeFns.length; i++) routeFns[i]!(s);
                }
                samples.push(((performance.now() - t0) * 1000) / iters);
            }
            samples.sort((a, b) => a - b);
            return samples[0]!;
        };

        const fastUs = measureBatchUs(origMetas, 2000);
        const naiveUs = measureBatchUs(nfaInfos.map(() => PREFIX_NONE), 500);
        const isCoverage = Boolean((globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } }).__vitest_worker__?.config?.coverage?.enabled);
        if (!isCoverage) {
            expect(naiveUs / fastUs, `6-call batch speedup (${fastUs.toFixed(2)} us vs ${naiveUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(1.5);
        }
        expect(fastUs, `6-call batch latency (${fastUs.toFixed(2)} us) < 150 us`).toBeLessThan(150);
    });
});

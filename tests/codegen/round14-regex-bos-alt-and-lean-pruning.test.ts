// =============================================================================
// Round 14 Alternation PREFIX_BOS_CLASS & Static-NFA Lean Exec Code Pruning
// =============================================================================
// Verifies (against Stage 2 self-hosted WASM `compile()`):
//   1. `PREFIX_BOS_CLASS = 5` header metadata & extended feature bits
//      (bits 28..30 in `prefixMeta`) classification:
//      - `(?i)(?:^|/)\.\.(?:/|$)|%2e%2e|%2f|%5c|%00|\\`, `^foo|bar|baz`,
//        `(?i)^err|warn`, `^|a` -> `PREFIX_BOS_CLASS` with extended feature bit.
//      - `^foo|^bar` (all branches ASSERT_BOS) -> `PREFIX_BOS` (lean).
//      - `(?m)^a|b`, `^|$`, `^|.*`, `^|`, `^|[^a]`, `^|é` -> `PREFIX_NONE`.
//   2. Native WASM === `wasm-interpreter` === JS `RegExp` parity across all 7
//      regex builtins (`regexTest`, `regexMatch`, `regexCaptures`,
//      `regexCapturesAt` with `startIndex > 0`, `regexMatchAll`,
//      `regexFindAllCaptures`, `regexReplace`) on `PREFIX_BOS_CLASS` patterns.
//   3. Microbenchmarks proving massive speedup on 256 B & 5.6 KB 0-match paths
//      for `(?i)(?:^|/)\.\.(?:/|$)|%2e%2e|%2f|%5c|%00|\\` vs `PREFIX_NONE`.
//   4. Lean vs full `__regex_exec_compiled` static-NFA code pruning in Stage 2:
//      - Lean static-NFA module shrinks `__regex_exec_compiled` by >= 2,800 B vs full exec.
//      - Full JS `RegExp` + native WASM + `wasm-interpreter` parity for lean
//        static-NFA modules across BOS, BOL, LIT (CS & CI), and single-range
//        CLASS patterns.

import { describe, it, expect, beforeAll } from "vitest";
import { measureInterleavedCpuMs } from "../helpers/bench-clock.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PREFIX_NONE = 0;
const PREFIX_BOS = 1;
const PREFIX_BOS_CLASS = 5;

const PATH_TRAV_PAT = "(?i)(?:^|/)\\.\\.(?:/|$)|%2e%2e|%2f|%5c|%00|\\\\";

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

/** Compile a minimal 1-function Stage 2 module with a constant regex literal and extract its baked static NFA blob. */
function extractStage2NfaBlob(pattern: string): Uint8Array {
    const mod: EdictModule = {
        kind: "module",
        id: "m_r14_extract",
        name: "r14_extract",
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
                body: [
                    {
                        kind: "call",
                        id: "c_rt",
                        fn: { kind: "ident", id: "i_rt", name: "regexTest" },
                        args: [
                            { kind: "literal", id: "l_p", value: pattern },
                            { kind: "ident", id: "i_s", name: "s" },
                        ],
                    },
                ],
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
// 1. PREFIX_BOS_CLASS Header Metadata & Extended Feature Bits (Stage 2)
// =============================================================================

describe("PREFIX_BOS_CLASS header metadata and extended feature bits", () => {
    it("emits PREFIX_BOS_CLASS (5) with extended feature bit for BOS + ASCII alternations", () => {
        const hTrav = inspectNfa(extractStage2NfaBlob(PATH_TRAV_PAT));
        expect(hTrav.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hTrav.hasCls).toBe(1);
        expect(hTrav.clsNeg).toBe(0);
        expect(hTrav.hasGPlus).toBe(0);
        expect(hTrav.featExtended).toBe(1);
        expect(hTrav.asciiChars).toEqual(["%", "/", "\\"]);

        const hFooBar = inspectNfa(extractStage2NfaBlob("^foo|bar|baz"));
        expect(hFooBar.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hFooBar.hasCls).toBe(1);
        expect(hFooBar.featExtended).toBe(1);
        expect(hFooBar.asciiChars).toEqual(["b"]);

        const hErrWarn = inspectNfa(extractStage2NfaBlob("(?i)^err|warn"));
        expect(hErrWarn.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hErrWarn.hasCls).toBe(1);
        expect(hErrWarn.featExtended).toBe(1);
        expect(hErrWarn.asciiChars).toEqual(["W", "w"]);

        const hBosOrA = inspectNfa(extractStage2NfaBlob("^|a"));
        expect(hBosOrA.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hBosOrA.hasCls).toBe(1);
        expect(hBosOrA.featExtended).toBe(1);
        expect(hBosOrA.asciiChars).toEqual(["a"]);

        // Literal '\n' branch with BOS is sound ASCII PREFIX_BOS_CLASS {'\n', 'b'}
        const hNlAlt = inspectNfa(extractStage2NfaBlob("(?:^|\\n)a|b"));
        expect(hNlAlt.prefixKind).toBe(PREFIX_BOS_CLASS);
        expect(hNlAlt.asciiChars).toEqual(["\n", "b"]);

        // All branches ASSERT_BOS -> PREFIX_BOS (lean!)
        const hAllBos = inspectNfa(extractStage2NfaBlob("^foo|^bar"));
        expect(hAllBos.prefixKind).toBe(PREFIX_BOS);
        expect(hAllBos.hasCls).toBe(0);
        expect(hAllBos.featExtended).toBe(0);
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
            const h = inspectNfa(extractStage2NfaBlob(pat));
            expect(h.prefixKind, `pattern ${pat}`).toBe(PREFIX_NONE);
        }
    });

    it("sets extended feature bits only when a static NFA actually uses an extended fast-path", () => {
        // Lean patterns (featExtended === 0)
        for (const pat of [
            "^[a-z0-9_-]+$",
            "(?i)bot[0-9]+:[A-Za-z0-9_-]+",
            "(?m)^##\\s+(.+)$", // Pass 3 strips ANY_FLAG_LOOP because `$` is OP_ASSERT
            "[a-z]+",
            "\\d+",
            "^foo|^bar",
            "https?://",
        ]) {
            const blob = extractStage2NfaBlob(pat);
            expect(inspectNfa(blob).featExtended, `lean bit ${pat}`).toBe(0);
        }

        // Extended patterns (featExtended === 1)
        for (const pat of [
            "(?s)<!--\\s*meta\\s+(.*?)\\s*-->", // verified ANY_FLAG_LOOP
            "(?i)(\\d+)\\s*(d|h|min|m|s)\\b",    // hasGPlus === 1
            PATH_TRAV_PAT,                       // PREFIX_BOS_CLASS
            "\\.\\./|\\.\\.\\\\|%2e|%2f",       // alternation PREFIX_CLASS
            "(?i)error|warn|fail",               // alternation PREFIX_CLASS
        ]) {
            const blob = extractStage2NfaBlob(pat);
            expect(inspectNfa(blob).featExtended, `extended bit ${pat}`).toBe(1);
        }
    });
});

// =============================================================================
// 2. Native WASM === Pure-JS Interpreter === JS RegExp Parity on PREFIX_BOS_CLASS
// =============================================================================

describe("PREFIX_BOS_CLASS full 7-builtin parity (native WASM === interpreter === JS RegExp)", () => {
    let nativeEx: Record<string, unknown>;
    let interpEx: Record<string, unknown>;

    beforeAll(async () => {
        const STR = { kind: "basic" as const, name: "String" as const };
        const INT = { kind: "basic" as const, name: "Int" as const };
        const BOOL = { kind: "basic" as const, name: "Bool" as const };
        const ARR_STR = { kind: "array" as const, element: STR };
        const ARR_ARR_STR = { kind: "array" as const, element: ARR_STR };

        const mod: EdictModule = {
            kind: "module",
            id: "mod-r14-all7",
            name: "r14_all7",
            schemaVersion: "1.1",
            imports: [],
            definitions: [
                {
                    kind: "fn", id: "f_test", name: "w_regexTest", export: true,
                    params: [{ kind: "param", id: "p1", name: "pat", type: STR }, { kind: "param", id: "p2", name: "s", type: STR }],
                    effects: ["pure"], returnType: BOOL, contracts: [],
                    body: [call("c1", "regexTest", [ident("a1", "pat"), ident("a2", "s")])],
                },
                {
                    kind: "fn", id: "f_match", name: "w_regexMatch", export: true,
                    params: [{ kind: "param", id: "p3", name: "pat", type: STR }, { kind: "param", id: "p4", name: "s", type: STR }],
                    effects: ["pure"], returnType: STR, contracts: [],
                    body: [call("c2", "regexMatch", [ident("a3", "pat"), ident("a4", "s")])],
                },
                {
                    kind: "fn", id: "f_caps", name: "w_regexCaptures", export: true,
                    params: [{ kind: "param", id: "p5", name: "pat", type: STR }, { kind: "param", id: "p6", name: "s", type: STR }],
                    effects: ["pure"], returnType: ARR_STR, contracts: [],
                    body: [call("c3", "regexCaptures", [ident("a5", "pat"), ident("a6", "s")])],
                },
                {
                    kind: "fn", id: "f_caps_at", name: "w_regexCapturesAt", export: true,
                    params: [
                        { kind: "param", id: "p7", name: "pat", type: STR },
                        { kind: "param", id: "p8", name: "s", type: STR },
                        { kind: "param", id: "p9", name: "idx", type: INT },
                    ],
                    effects: ["pure"], returnType: ARR_STR, contracts: [],
                    body: [call("c4", "regexCapturesAt", [ident("a7", "pat"), ident("a8", "s"), ident("a9", "idx")])],
                },
                {
                    kind: "fn", id: "f_ma", name: "w_regexMatchAll", export: true,
                    params: [{ kind: "param", id: "p10", name: "pat", type: STR }, { kind: "param", id: "p11", name: "s", type: STR }],
                    effects: ["pure"], returnType: ARR_STR, contracts: [],
                    body: [call("c5", "regexMatchAll", [ident("a10", "pat"), ident("a11", "s")])],
                },
                {
                    kind: "fn", id: "f_fac", name: "w_regexFindAllCaptures", export: true,
                    params: [{ kind: "param", id: "p12", name: "pat", type: STR }, { kind: "param", id: "p13", name: "s", type: STR }],
                    effects: ["pure"], returnType: ARR_ARR_STR, contracts: [],
                    body: [call("c6", "regexFindAllCaptures", [ident("a12", "pat"), ident("a13", "s")])],
                },
                {
                    kind: "fn", id: "f_repl", name: "w_regexReplace", export: true,
                    params: [
                        { kind: "param", id: "p14", name: "s", type: STR },
                        { kind: "param", id: "p15", name: "pat", type: STR },
                        { kind: "param", id: "p16", name: "r", type: STR },
                    ],
                    effects: ["pure"], returnType: STR, contracts: [],
                    body: [call("c7", "regexReplace", [ident("a14", "s"), ident("a15", "pat"), ident("a16", "r")])],
                },
            ],
        };

        const res = compile(mod);
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error(JSON.stringify(res.errors));
        const bytes = res.wasm;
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
            const rTest = ex.w_regexTest as (p: number, s: number) => number;
            const rMatch = ex.w_regexMatch as (p: number, s: number) => number;
            const rCaps = ex.w_regexCaptures as (p: number, s: number) => number;
            const rCapsAt = ex.w_regexCapturesAt as (p: number, s: number, idx: number) => number;
            const rMatchAll = ex.w_regexMatchAll as (p: number, s: number) => number;
            const rFindAll = ex.w_regexFindAllCaptures as (p: number, s: number) => number;
            const rReplace = ex.w_regexReplace as (s: number, p: number, r: number) => number;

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
        const maN = nativeEx.w_regexMatchAll as (p: number, s: number) => number;
        const maI = interpEx.w_regexMatchAll as (p: number, s: number) => number;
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

        const mod: EdictModule = {
            kind: "module",
            id: "m_r14_bench",
            name: "r14_bench",
            schemaVersion: "1.1",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn_trav",
                    name: "test_trav",
                    export: true,
                    params: [{ kind: "param", id: "p_s", name: "s", type: { kind: "basic", name: "String" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [call("c_trav", "regexTest", [lit("l_trav", PATH_TRAV_PAT), ident("i_s", "s")])],
                },
            ],
        };
        const res = compile(mod);
        expect(res.ok).toBe(true);
        if (!res.ok) return;

        const ex = (await WebAssembly.instantiate(new WebAssembly.Module(res.wasm as BufferSource), {})).exports as Record<string, unknown>;
        const testTrav = ex.test_trav as (s: number) => number;
        const reset = ex.__heap_reset as () => void;
        const mem = ex.memory as WebAssembly.Memory;

        // Static NFA blob starts at offset 8; prefixMeta is at offset 8 + 36 = 44
        const origMeta = new DataView(mem.buffer).getInt32(44, true);
        expect(origMeta & 0xF).toBe(PREFIX_BOS_CLASS);

        const setMeta = (v: number) => new DataView(mem.buffer).setInt32(44, v, true);

        setMeta(origMeta);
        reset();
        expect(testTrav(allocRawBytesString(ex, bytes256))).toBe(0);
        setMeta(PREFIX_NONE);
        reset();
        expect(testTrav(allocRawBytesString(ex, bytes256))).toBe(0);
        setMeta(origMeta);
        reset();
        expect(testTrav(allocRawBytesString(ex, bytes56k))).toBe(0);
        setMeta(PREFIX_NONE);
        reset();
        expect(testTrav(allocRawBytesString(ex, bytes56k))).toBe(0);

        const measurePairUs = (
            bytes: Uint8Array,
            fastIters: number,
            naiveIters: number,
        ): { fastUs: number; naiveUs: number } => {
            const run = (metaVal: number, iters: number): void => {
                setMeta(metaVal);
                for (let i = 0; i < iters; i++) {
                    reset();
                    testTrav(allocRawBytesString(ex, bytes));
                }
            };
            run(origMeta, 40);
            run(PREFIX_NONE, 40);
            const { aMs, bMs } = measureInterleavedCpuMs(
                () => run(origMeta, fastIters),
                () => run(PREFIX_NONE, naiveIters),
                5,
            );
            return {
                fastUs: (aMs * 1000) / fastIters,
                naiveUs: (bMs * 1000) / naiveIters,
            };
        };

        const { fastUs: fast256Us, naiveUs: naive256Us } = measurePairUs(bytes256, 2000, 400);
        expect(naive256Us / fast256Us, `256B speedup (${fast256Us.toFixed(2)} us vs ${naive256Us.toFixed(2)} us)`).toBeGreaterThanOrEqual(3);
        expect(fast256Us, "256B path traversal 0-match < 150 us").toBeLessThan(150);

        const { fastUs: fast56kUs, naiveUs: naive56kUs } = measurePairUs(bytes56k, 400, 60);
        expect(naive56kUs / fast56kUs, `5.6KB speedup (${fast56kUs.toFixed(2)} us vs ${naive56kUs.toFixed(2)} us)`).toBeGreaterThanOrEqual(3);
        expect(fast56kUs, "5.6KB path traversal 0-match < 150 us").toBeLessThan(150);
    });
});

// =============================================================================
// 4. Lean vs Full `__regex_exec_compiled` Static-NFA Code Pruning (Stage 2)
// =============================================================================

describe("Static-NFA lean vs full __regex_exec_compiled pruning", () => {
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

    /** Find the `__regex_exec_compiled` body (5 KB..20 KB) in a compiled Stage 2 WASM binary. */
    function findRegexExecBody(wasm: Uint8Array): Uint8Array {
        const execBodies = extractWasmCodeBodies(wasm).filter(b => b.byteLength >= 5000 && b.byteLength <= 20000);
        expect(execBodies.length).toBe(1);
        return execBodies[0]!;
    }

    it("prunes __regex_exec_compiled on lean static-NFA modules by >= 2,800 B vs extended/dynamic and preserves runtime parity", async () => {
        const checkAndCompile = async (mod: EdictModule) => {
            const chk = await check(mod);
            expect(chk.ok).toBe(true);
            const res = compile(mod, { typeInfo: chk.typeInfo });
            expect(res.ok).toBe(true);
            if (!res.ok) throw new Error("compile failed");
            expect(WebAssembly.Module.imports(new WebAssembly.Module(res.wasm as BufferSource))).toEqual([]);
            return res.wasm;
        };

        const leanWasm = await checkAndCompile(leanStaticModule);
        const extWasm = await checkAndCompile(extendedStaticModule);
        const dynWasm = await checkAndCompile(dynamicModule);

        const leanExec = findRegexExecBody(leanWasm);
        const extExec = findRegexExecBody(extWasm);
        const dynExec = findRegexExecBody(dynWasm);

        // Confirm lean selected the pruned body (>= 2,800 B smaller) and extended/dynamic selected full
        expect(extExec.byteLength - leanExec.byteLength).toBeGreaterThanOrEqual(2800);
        expect(extExec.byteLength).toBe(dynExec.byteLength);

        // Runtime parity on native WASM + wasm-interpreter
        for (const [label, wasm, expected] of [
            ["lean", leanWasm, 77],
            ["extended", extWasm, 88],
            ["dynamic", dynWasm, 99],
        ] as const) {
            expect((await runDirect(wasm, "main")).returnValue, `${label} native`).toBe(expected);
            const interp = wasmInstantiate(wasm, {}, { maxSteps: 50_000_000 }).instance.exports;
            expect((interp.main as () => number)(), `${label} interp`).toBe(expected);
        }
    });

    it("executes lean static-NFA module with 100% JS RegExp + wasm-interpreter parity across BOS, BOL, LIT, and CLASS patterns", async () => {
        const chk = await check(leanStaticModule);
        expect(chk.ok).toBe(true);
        const compiled = compile(leanStaticModule, { typeInfo: chk.typeInfo });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        const nativeEx = (await WebAssembly.instantiate(new WebAssembly.Module(compiled.wasm as BufferSource), {})).exports as Record<string, unknown>;
        const interpEx = wasmInstantiate(compiled.wasm, {}, { maxSteps: 50_000_000 }).instance.exports;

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

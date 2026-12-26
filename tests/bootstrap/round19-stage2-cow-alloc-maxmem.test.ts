// =============================================================================
// Round 19 P0-1 & P0-2 Verification:
//   - P0-1a: Stage 2 COW ownership for >= 30 TCO parameters (map-based, no 30-bit cap)
//   - P0-1b: Stage 0 + Stage 2 unsigned overflow-safe __alloc (zero i32.gt_s, byte-identical)
//   - P0-2:  Stage 2 maxMemoryPages support (compile, compileWithSelfHosted, checkAndCompileWithSelfHosted)
// =============================================================================

import { describe, it, expect } from "vitest";
import type { EdictModule, Expression, Param } from "../../src/ast/nodes.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";

// ─── Minimal WASM Binary Parsers ─────────────────────────────────────────────

function readU32Leb(bytes: Uint8Array, pos: { i: number }): number {
    let result = 0;
    let shift = 0;
    while (true) {
        const b = bytes[pos.i++]!;
        result |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) return result >>> 0;
        shift += 7;
    }
}

function readI32Leb(bytes: Uint8Array, pos: { i: number }): number {
    let result = 0;
    let shift = 0;
    let b = 0;
    do {
        b = bytes[pos.i++]!;
        result |= (b & 0x7f) << shift;
        shift += 7;
    } while ((b & 0x80) !== 0);
    if (shift < 32 && (b & 0x40) !== 0) {
        result |= ~0 << shift;
    }
    return result;
}

interface ParsedWasmSections {
    types: { params: number[]; results: number[] }[];
    importFuncCount: number;
    importFuncTypes: number[];
    funcTypes: number[];
    memory: { initial: number; max: number | null; rawSection: Uint8Array } | null;
    exportedFuncs: Map<string, number>;
    codeBodies: Uint8Array[];
}

function parseWasmSections(wasm: Uint8Array): ParsedWasmSections {
    const pos = { i: 8 }; // skip \0asm + version
    const types: { params: number[]; results: number[] }[] = [];
    let importFuncCount = 0;
    const importFuncTypes: number[] = [];
    const funcTypes: number[] = [];
    let memory: { initial: number; max: number | null; rawSection: Uint8Array } | null = null;
    const exportedFuncs = new Map<string, number>();
    const codeBodies: Uint8Array[] = [];
    const decoder = new TextDecoder();

    while (pos.i < wasm.length) {
        const secStart = pos.i;
        const secId = wasm[pos.i++]!;
        const secLen = readU32Leb(wasm, pos);
        const secEnd = pos.i + secLen;

        if (secId === 1) {
            const count = readU32Leb(wasm, pos);
            for (let k = 0; k < count; k++) {
                pos.i++; // 0x60 func type tag
                const pCount = readU32Leb(wasm, pos);
                const params: number[] = [];
                for (let j = 0; j < pCount; j++) params.push(wasm[pos.i++]!);
                const rCount = readU32Leb(wasm, pos);
                const results: number[] = [];
                for (let j = 0; j < rCount; j++) results.push(wasm[pos.i++]!);
                types.push({ params, results });
            }
        } else if (secId === 2) {
            const count = readU32Leb(wasm, pos);
            for (let k = 0; k < count; k++) {
                const modLen = readU32Leb(wasm, pos);
                pos.i += modLen;
                const nameLen = readU32Leb(wasm, pos);
                pos.i += nameLen;
                const kind = wasm[pos.i++]!;
                if (kind === 0) {
                    const typeIdx = readU32Leb(wasm, pos);
                    importFuncTypes.push(typeIdx);
                    importFuncCount++;
                } else if (kind === 1) {
                    pos.i++; // elemtype
                    const flags = wasm[pos.i++]!;
                    readU32Leb(wasm, pos);
                    if (flags & 1) readU32Leb(wasm, pos);
                } else if (kind === 2) {
                    const flags = wasm[pos.i++]!;
                    readU32Leb(wasm, pos);
                    if (flags & 1) readU32Leb(wasm, pos);
                } else if (kind === 3) {
                    pos.i += 2; // valtype + mut
                }
            }
        } else if (secId === 3) {
            const count = readU32Leb(wasm, pos);
            for (let k = 0; k < count; k++) {
                funcTypes.push(readU32Leb(wasm, pos));
            }
        } else if (secId === 5) {
            const rawSection = wasm.slice(secStart, secEnd);
            const count = readU32Leb(wasm, pos);
            if (count > 0) {
                const flags = wasm[pos.i++]!;
                const initial = readU32Leb(wasm, pos);
                const max = (flags & 1) !== 0 ? readU32Leb(wasm, pos) : null;
                memory = { initial, max, rawSection };
            }
        } else if (secId === 7) {
            const count = readU32Leb(wasm, pos);
            for (let k = 0; k < count; k++) {
                const nameLen = readU32Leb(wasm, pos);
                const name = decoder.decode(wasm.subarray(pos.i, pos.i + nameLen));
                pos.i += nameLen;
                const kind = wasm[pos.i++]!;
                const idx = readU32Leb(wasm, pos);
                if (kind === 0) {
                    exportedFuncs.set(name, idx);
                }
            }
        } else if (secId === 10) {
            const count = readU32Leb(wasm, pos);
            for (let k = 0; k < count; k++) {
                const bodyLen = readU32Leb(wasm, pos);
                codeBodies.push(wasm.slice(pos.i, pos.i + bodyLen));
                pos.i += bodyLen;
            }
        }

        pos.i = secEnd;
    }

    return { types, importFuncCount, importFuncTypes, funcTypes, memory, exportedFuncs, codeBodies };
}

/** Extract all direct `call <funcIdx>` targets from a single function code body. */
function extractCallTargets(body: Uint8Array): number[] {
    const pos = { i: 0 };
    const localDeclCount = readU32Leb(body, pos);
    for (let k = 0; k < localDeclCount; k++) {
        readU32Leb(body, pos);
        pos.i++;
    }
    const targets: number[] = [];
    while (pos.i < body.length) {
        const op = body[pos.i++]!;
        switch (op) {
            case 0x02:
            case 0x03:
            case 0x04:
                pos.i++;
                break;
            case 0x10: // call
                targets.push(readU32Leb(body, pos));
                break;
            case 0x0c:
            case 0x0d:
            case 0x20:
            case 0x21:
            case 0x22:
            case 0x23:
            case 0x24:
                readU32Leb(body, pos);
                break;
            case 0x11:
                readU32Leb(body, pos);
                pos.i++;
                break;
            case 0x28: case 0x29: case 0x2b: case 0x2c: case 0x2d:
            case 0x36: case 0x37: case 0x39: case 0x3a:
                readU32Leb(body, pos);
                readU32Leb(body, pos);
                break;
            case 0x3f:
            case 0x40:
                pos.i++;
                break;
            case 0x41:
                readI32Leb(body, pos);
                break;
            case 0x42:
                while ((body[pos.i++]! & 0x80) !== 0) { /* skip */ }
                break;
            case 0x44:
                pos.i += 8;
                break;
            default:
                break;
        }
    }
    return targets;
}

function getExportedFuncBody(wasm: Uint8Array, exportName: string): Uint8Array {
    const parsed = parseWasmSections(wasm);
    const fnIdx = parsed.exportedFuncs.get(exportName);
    if (fnIdx === undefined) {
        throw new Error(`Export "${exportName}" not found`);
    }
    const localIdx = fnIdx - parsed.importFuncCount;
    const body = parsed.codeBodies[localIdx];
    if (!body) {
        throw new Error(`Code body for "${exportName}" (localIdx=${localIdx}) not found`);
    }
    return body;
}

/** Decode WASM opcodes from a single function code body (skipping local decls and immediates). */
function extractFunctionOpcodes(body: Uint8Array): number[] {
    const pos = { i: 0 };
    const localDeclCount = readU32Leb(body, pos);
    for (let k = 0; k < localDeclCount; k++) {
        readU32Leb(body, pos); // count
        pos.i++; // valtype
    }
    const opcodes: number[] = [];
    while (pos.i < body.length) {
        const op = body[pos.i++]!;
        opcodes.push(op);
        switch (op) {
            case 0x02: // block
            case 0x03: // loop
            case 0x04: // if
                pos.i++; // blocktype
                break;
            case 0x0c: // br
            case 0x0d: // br_if
            case 0x10: // call
            case 0x20: // local.get
            case 0x21: // local.set
            case 0x22: // local.tee
            case 0x23: // global.get
            case 0x24: // global.set
                readU32Leb(body, pos);
                break;
            case 0x11: // call_indirect
                readU32Leb(body, pos);
                pos.i++; // table idx
                break;
            case 0x28: case 0x29: case 0x2b: case 0x2c: case 0x2d:
            case 0x36: case 0x37: case 0x39: case 0x3a:
                readU32Leb(body, pos); // align
                readU32Leb(body, pos); // offset
                break;
            case 0x3f: // memory.size
            case 0x40: // memory.grow
                pos.i++; // mem idx 0x00
                break;
            case 0x41: // i32.const
                readI32Leb(body, pos);
                break;
            case 0x42: // i64.const
                while ((body[pos.i++]! & 0x80) !== 0) { /* skip */ }
                break;
            case 0x44: // f64.const
                pos.i += 8;
                break;
            default:
                break;
        }
    }
    return opcodes;
}

function instantiateWasm(wasm: Uint8Array): WebAssembly.Instance {
    const state: RuntimeState = { outputParts: [], instance: null };
    const imports = createHostImports(state);
    const mod = new WebAssembly.Module(wasm);
    const inst = new WebAssembly.Instance(mod, imports);
    state.instance = inst;
    return inst;
}

// ─── Test Fixtures ───────────────────────────────────────────────────────────

/**
 * Build a module with a 36-parameter self-tail-recursive function `step36` where
 * linearly-owned `Array<Int>` parameters sit at indices 31 (`arrA`) and 35 (`arrB`),
 * strictly above the former 30-parameter bitmask limit.
 *
 * `run_iters(iters)` initializes two 64-element arrays, calls `step36` for `iters`
 * iterations updating both `arrA` and `arrB` via `array_set`, and returns a checksum
 * combining mutated elements from `arrA` and `arrB` plus the untouched caller array
 * to prove both in-place COW reuse AND caller immutability.
 */
function build36ParamCowModule(): EdictModule {
    const ARRAY_LEN = 64;
    const params: Param[] = [
        { kind: "param", id: "p-0", name: "rem", type: { kind: "basic", name: "Int" } },
    ];
    for (let i = 1; i < 36; i++) {
        if (i === 31) {
            params.push({
                kind: "param",
                id: "p-31",
                name: "arrA",
                type: { kind: "array", element: { kind: "basic", name: "Int" } },
            });
        } else if (i === 35) {
            params.push({
                kind: "param",
                id: "p-35",
                name: "arrB",
                type: { kind: "array", element: { kind: "basic", name: "Int" } },
            });
        } else {
            params.push({
                kind: "param",
                id: `p-${i}`,
                name: `x${i}`,
                type: { kind: "basic", name: "Int" },
            });
        }
    }

    const recArgs: Expression[] = [
        {
            kind: "binop",
            id: "rec-rem",
            op: "-",
            left: { kind: "ident", id: "rec-rem-l", name: "rem" },
            right: { kind: "literal", id: "rec-rem-r", value: 1 },
        },
    ];
    for (let i = 1; i < 36; i++) {
        if (i === 31) {
            recArgs.push({
                kind: "call",
                id: "rec-set-a",
                fn: { kind: "ident", id: "fn-set-a", name: "array_set" },
                args: [
                    { kind: "ident", id: "id-arra-set", name: "arrA" },
                    {
                        kind: "binop",
                        id: "idx-a-mod",
                        op: "%",
                        left: { kind: "ident", id: "idx-a-rem", name: "rem" },
                        right: { kind: "literal", id: "idx-a-len", value: ARRAY_LEN },
                    },
                    {
                        kind: "binop",
                        id: "val-a-add",
                        op: "+",
                        left: { kind: "ident", id: "val-a-rem", name: "rem" },
                        right: { kind: "ident", id: "val-a-x30", name: "x30" },
                    },
                ],
            });
        } else if (i === 35) {
            recArgs.push({
                kind: "call",
                id: "rec-set-b",
                fn: { kind: "ident", id: "fn-set-b", name: "array_set" },
                args: [
                    { kind: "ident", id: "id-arrb-set", name: "arrB" },
                    {
                        kind: "binop",
                        id: "idx-b-mod",
                        op: "%",
                        left: { kind: "ident", id: "idx-b-rem", name: "rem" },
                        right: { kind: "literal", id: "idx-b-len", value: ARRAY_LEN },
                    },
                    {
                        kind: "binop",
                        id: "val-b-add",
                        op: "+",
                        left: { kind: "ident", id: "val-b-rem", name: "rem" },
                        right: { kind: "ident", id: "val-b-x34", name: "x34" },
                    },
                ],
            });
        } else {
            recArgs.push({ kind: "ident", id: `rec-x-${i}`, name: `x${i}` });
        }
    }

    const initElementsA: Expression[] = Array.from({ length: ARRAY_LEN }, (_, k) => ({
        kind: "literal",
        id: `init-a-${k}`,
        value: k,
    }));
    const initElementsB: Expression[] = Array.from({ length: ARRAY_LEN }, (_, k) => ({
        kind: "literal",
        id: `init-b-${k}`,
        value: k * 2,
    }));

    const callArgs: Expression[] = [
        { kind: "ident", id: "call-iters", name: "iters" },
    ];
    for (let i = 1; i < 36; i++) {
        if (i === 31) {
            callArgs.push({ kind: "ident", id: "call-a", name: "initA" });
        } else if (i === 35) {
            callArgs.push({ kind: "ident", id: "call-b", name: "initB" });
        } else {
            callArgs.push({ kind: "literal", id: `call-x-${i}`, value: i });
        }
    }

    return {
        kind: "module",
        id: "mod-cow36",
        name: "cow36",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn-step36",
                name: "step36",
                params,
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: "if-done",
                        condition: {
                            kind: "binop",
                            id: "cond-le",
                            op: "<=",
                            left: { kind: "ident", id: "c-rem", name: "rem" },
                            right: { kind: "literal", id: "c-0", value: 0 },
                        },
                        then: [
                            {
                                kind: "binop",
                                id: "res-sum",
                                op: "+",
                                left: {
                                    kind: "call",
                                    id: "get-a1",
                                    fn: { kind: "ident", id: "fn-get-a1", name: "array_get" },
                                    args: [
                                        { kind: "ident", id: "id-a1", name: "arrA" },
                                        { kind: "literal", id: "lit-1", value: 1 },
                                    ],
                                },
                                right: {
                                    kind: "call",
                                    id: "get-b2",
                                    fn: { kind: "ident", id: "fn-get-b2", name: "array_get" },
                                    args: [
                                        { kind: "ident", id: "id-b2", name: "arrB" },
                                        { kind: "literal", id: "lit-2", value: 2 },
                                    ],
                                },
                            },
                        ],
                        else: [
                            {
                                kind: "call",
                                id: "call-self",
                                fn: { kind: "ident", id: "id-self", name: "step36" },
                                args: recArgs,
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: "fn-run-iters",
                name: "run_iters",
                export: true,
                params: [
                    { kind: "param", id: "p-iters", name: "iters", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        id: "let-a",
                        name: "initA",
                        type: { kind: "array", element: { kind: "basic", name: "Int" } },
                        value: { kind: "array", id: "arr-lit-a", elements: initElementsA },
                    },
                    {
                        kind: "let",
                        id: "let-b",
                        name: "initB",
                        type: { kind: "array", element: { kind: "basic", name: "Int" } },
                        value: { kind: "array", id: "arr-lit-b", elements: initElementsB },
                    },
                    {
                        kind: "let",
                        id: "let-res",
                        name: "res",
                        type: { kind: "basic", name: "Int" },
                        value: {
                            kind: "call",
                            id: "call-step36",
                            fn: { kind: "ident", id: "id-step36", name: "step36" },
                            args: callArgs,
                        },
                    },
                    // Verify caller-owned initA[1] (1) and initB[2] (4) were NOT clobbered
                    {
                        kind: "binop",
                        id: "chk-total",
                        op: "+",
                        left: { kind: "ident", id: "id-res", name: "res" },
                        right: {
                            kind: "binop",
                            id: "chk-orig",
                            op: "+",
                            left: {
                                kind: "call",
                                id: "get-orig-a",
                                fn: { kind: "ident", id: "fn-orig-a", name: "array_get" },
                                args: [
                                    { kind: "ident", id: "id-orig-a", name: "initA" },
                                    { kind: "literal", id: "lit-oa", value: 1 },
                                ],
                            },
                            right: {
                                kind: "call",
                                id: "get-orig-b",
                                fn: { kind: "ident", id: "fn-orig-b", name: "array_get" },
                                args: [
                                    { kind: "ident", id: "id-orig-b", name: "initB" },
                                    { kind: "literal", id: "lit-ob", value: 2 },
                                ],
                            },
                        },
                    },
                ],
            },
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
                        kind: "call",
                        id: "call-run",
                        fn: { kind: "ident", id: "id-run", name: "run_iters" },
                        args: [{ kind: "literal", id: "lit-2000", value: 2000 }],
                    },
                ],
            },
        ],
    };
}

function buildMinimalModule(): EdictModule {
    return {
        kind: "module",
        id: "mod-min",
        name: "minimal",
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
                body: [{ kind: "literal", id: "lit-42", value: 42 }],
            },
        ],
    };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("Round 19 P0-1a: Stage 2 COW ownership for >= 30 TCO parameters", () => {
    it("enables O(1) in-place COW mutation for owned arrays at param indices 31 and 35 with Stage 0 === Stage 2 parity", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = build36ParamCowModule();
        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        const s0 = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            provenSafeNodes: ck.provenSafeNodes,
            backend: "typescript",
        });
        const s2Default = compile(ck.module!, {
            typeInfo: ck.typeInfo,
            provenSafeNodes: ck.provenSafeNodes,
        });
        const s2Direct = compileWithSelfHosted(ck.module!, {
            provenSafeNodes: ck.provenSafeNodes,
        });
        const s2Full = checkAndCompileWithSelfHosted(mod);

        expect(s0.ok).toBe(true);
        expect(s2Default.ok).toBe(true);
        expect(s2Direct?.ok).toBe(true);
        expect(s2Full?.ok).toBe(true);
        if (!s0.ok || !s2Default.ok || !s2Direct?.ok || !s2Full?.ok) return;

        // Expected return value:
        // Last write to arrA[1] happens at rem = 1 -> 1 + x30(30) = 31
        // Last write to arrB[2] happens at rem = 2 -> 2 + x34(34) = 36
        // Caller's initA[1] = 1, initB[2] = 4 (immutable!) -> 31 + 36 + 1 + 4 = 72
        const expected = 72;

        // All Stage 2 paths emit identical binaries
        expect(Buffer.compare(s2Default.wasm, s2Direct.wasm)).toBe(0);
        expect(Buffer.compare(s2Default.wasm, s2Full.wasm)).toBe(0);

        // Verify Stage 2 lowered BOTH array_set calls in step36 (param indices 31 & 35)
        // to the 4-argument __array_set_cow(arr, idx, val, owned) helper (and zero 3-arg array_set calls!)
        const parsedS2 = parseWasmSections(s2Default.wasm);
        const step36LocalIdx = parsedS2.funcTypes.findIndex(
            tIdx => parsedS2.types[tIdx]?.params.length === 37, // __env + 36 user params
        );
        expect(step36LocalIdx).toBeGreaterThanOrEqual(0);
        const step36CallTargets = extractCallTargets(parsedS2.codeBodies[step36LocalIdx]!);
        const callArities = step36CallTargets.map(fnIdx => {
            const tIdx = fnIdx < parsedS2.importFuncCount
                ? parsedS2.importFuncTypes[fnIdx]!
                : parsedS2.funcTypes[fnIdx - parsedS2.importFuncCount]!;
            return parsedS2.types[tIdx]!.params.length;
        });
        // 2 calls to 4-arg __array_set_cow (indices 31 & 35), 0 calls to 3-arg array_set
        expect(callArities.filter(a => a === 4).length).toBe(2);
        expect(callArities.filter(a => a === 3).length).toBe(0);

        for (const [label, wasm] of [
            ["Stage 0", s0.wasm],
            ["Stage 2 (compile)", s2Default.wasm],
            ["Stage 2 (checkAndCompileWithSelfHosted)", s2Full.wasm],
        ] as const) {
            const inst = instantiateWasm(wasm);
            const runIters = inst.exports.run_iters as (n: number) => number;
            const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
            const heapReset = inst.exports.__heap_reset as () => void;

            // Measure heap delta for 200 iterations vs 2,000 iterations
            heapReset();
            const hBefore200 = getHeapPtr();
            const r200 = runIters(200);
            const delta200 = getHeapPtr() - hBefore200;

            heapReset();
            const hBefore2000 = getHeapPtr();
            const r2000 = runIters(2000);
            const delta2000 = getHeapPtr() - hBefore2000;

            expect(r200, `${label} r200`).toBe(expected);
            expect(r2000, `${label} r2000`).toBe(expected);

            // True in-place COW: 2,000 iterations allocates the EXACT SAME bytes as 200 iterations!
            // (Without COW, 2,000 iterations on two 64-element arrays would allocate > 1 MB.)
            expect(delta2000, `${label} heap delta must be O(1) across 200 vs 2000 iters`).toBe(delta200);
            expect(delta2000, `${label} total heap delta must be tiny (< 4 KB)`).toBeLessThan(4096);
        }
    });
});

describe("Round 19 P0-1b: Unsigned overflow-safe __alloc in Stage 0 and Stage 2", () => {
    it("emits byte-identical __alloc bodies in Stage 0 and Stage 2 with i32.gt_u and zero i32.gt_s", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = buildMinimalModule();
        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        const s0 = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        const s2 = compileWithSelfHosted(ck.module!);
        const s2Full = checkAndCompileWithSelfHosted(mod);

        expect(s0.ok).toBe(true);
        expect(s2?.ok).toBe(true);
        expect(s2Full?.ok).toBe(true);
        if (!s0.ok || !s2?.ok || !s2Full?.ok) return;

        const body0 = getExportedFuncBody(s0.wasm, "__alloc");
        const body2 = getExportedFuncBody(s2.wasm, "__alloc");
        const body2Full = getExportedFuncBody(s2Full.wasm, "__alloc");

        // Stage 0 and Stage 2 __alloc must be byte-for-byte identical
        expect(Buffer.compare(body0, body2)).toBe(0);
        expect(Buffer.compare(body0, body2Full)).toBe(0);

        const ops = extractFunctionOpcodes(body2);
        expect(ops).toContain(0x4b); // i32.gt_u
        expect(ops).toContain(0x49); // i32.lt_u
        expect(ops).toContain(0x76); // i32.shr_u
        expect(ops).not.toContain(0x4a); // ZERO i32.gt_s!
    });

    it("traps cleanly on negative sizes, >2GB signed-wrap sizes, and 32-bit pointer wraparound in both Stage 0 and Stage 2", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = buildMinimalModule();
        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        const s0 = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        const s2 = compileWithSelfHosted(ck.module!);
        expect(s0.ok).toBe(true);
        expect(s2?.ok).toBe(true);
        if (!s0.ok || !s2?.ok) return;

        for (const [label, wasm] of [
            ["Stage 0", s0.wasm],
            ["Stage 2", s2.wasm],
        ] as const) {
            const inst = instantiateWasm(wasm);
            const alloc = inst.exports.__alloc as (size: number) => number;
            const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
            const setHeapPtr = inst.exports.__set_heap_ptr as (p: number) => void;
            const heapReset = inst.exports.__heap_reset as () => void;

            // Normal allocations succeed and remain 8-byte aligned
            const p0 = alloc(0);
            const p1 = alloc(1);
            const p2 = alloc(100_000);
            expect(p1, `${label} p1`).toBe(p0);
            expect(p2 - p1, `${label} 8-byte align`).toBe(8);
            expect(getHeapPtr() - p2, `${label} 100KB alloc`).toBe((100_000 + 7) & ~7);

            // Negative sizes must trap immediately without corrupting __heap_ptr
            const beforeNeg = getHeapPtr();
            for (const badSize of [-1, -16, -2147483648, 0xfffffff0 | 0]) {
                expect(() => alloc(badSize), `${label} size=${badSize}`).toThrow(WebAssembly.RuntimeError);
                expect(getHeapPtr(), `${label} heap unchanged after size=${badSize}`).toBe(beforeNeg);
            }

            // Huge positive sizes crossing 2GB (0x7FFFFFF0, 0x7FFFFFF8, 0x7FFFFFFF) must trap (NOT skip memory.grow!)
            for (const hugeSize of [0x7ffffff0, 0x7ffffff8, 0x7fffffff]) {
                expect(() => alloc(hugeSize), `${label} hugeSize=0x${hugeSize.toString(16)}`).toThrow(
                    WebAssembly.RuntimeError,
                );
                expect(getHeapPtr(), `${label} heap unchanged after hugeSize`).toBe(beforeNeg);
            }

            // Pointer near 2GB crossing into negative signed i32 (0x7FFFFFF0 + 32 -> 0x80000010) must trap!
            setHeapPtr(0x7ffffff0);
            expect(() => alloc(32), `${label} cross 2GB boundary`).toThrow(WebAssembly.RuntimeError);
            expect(getHeapPtr(), `${label} heap unchanged after 2GB cross`).toBe(0x7ffffff0);

            // Pointer above 2GB wrapping unsigned 32-bit back to 0 (0x80000010 + 0x7FFFFFF0 -> 0) must trap!
            setHeapPtr(0x80000010 | 0);
            expect(() => alloc(0x7ffffff0), `${label} unsigned u32 wraparound`).toThrow(WebAssembly.RuntimeError);

            // Reset leaves allocator healthy
            heapReset();
            const okPtr = alloc(64);
            expect(okPtr).toBeGreaterThan(0);
        }
    });
});

describe("Round 19 P0-2: Stage 2 maxMemoryPages support", () => {
    it("encodes exact maxMemoryPages (256, 1024, 2048, default 4096) identically across Stage 0 and all Stage 2 entry points", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = buildMinimalModule();
        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        for (const pages of [undefined, 256, 1024, 2048, 65536] as const) {
            const expectedMax = pages ?? 4096;
            const s0 = compile(ck.module!, {
                typeInfo: ck.typeInfo,
                backend: "typescript",
                ...(pages !== undefined ? { maxMemoryPages: pages } : {}),
            });
            const s2Compile = compile(ck.module!, {
                typeInfo: ck.typeInfo,
                ...(pages !== undefined ? { maxMemoryPages: pages } : {}),
            });
            const s2Direct = compileWithSelfHosted(
                ck.module!,
                pages !== undefined ? { maxMemoryPages: pages } : undefined,
            );
            const s2Full = checkAndCompileWithSelfHosted(
                mod,
                pages !== undefined ? { maxMemoryPages: pages } : undefined,
            );

            expect(s0.ok).toBe(true);
            expect(s2Compile.ok).toBe(true);
            expect(s2Direct?.ok).toBe(true);
            expect(s2Full?.ok).toBe(true);
            if (!s0.ok || !s2Compile.ok || !s2Direct?.ok || !s2Full?.ok) continue;

            const mem0 = parseWasmSections(s0.wasm).memory;
            const memC = parseWasmSections(s2Compile.wasm).memory;
            const memD = parseWasmSections(s2Direct.wasm).memory;
            const memF = parseWasmSections(s2Full.wasm).memory;

            expect(mem0?.max, `Stage 0 pages=${pages}`).toBe(expectedMax);
            expect(memC?.max, `compile() pages=${pages}`).toBe(expectedMax);
            expect(memD?.max, `compileWithSelfHosted() pages=${pages}`).toBe(expectedMax);
            expect(memF?.max, `checkAndCompileWithSelfHosted() pages=${pages}`).toBe(expectedMax);

            // Memory section bytes are byte-for-byte identical between Stage 0 and Stage 2
            expect(Buffer.compare(mem0!.rawSection, memC!.rawSection)).toBe(0);
            expect(Buffer.compare(mem0!.rawSection, memD!.rawSection)).toBe(0);
            expect(Buffer.compare(mem0!.rawSection, memF!.rawSection)).toBe(0);

            // All Stage 2 entry points produce byte-for-byte identical full WASM binaries
            expect(Buffer.compare(s2Compile.wasm, s2Direct.wasm)).toBe(0);
            expect(Buffer.compare(s2Compile.wasm, s2Full.wasm)).toBe(0);
        }
    });

    it("allocates > 16 MB (20 MB) cleanly with default 4096 pages and maxMemoryPages: 1024 in Stage 2 while explicit maxMemoryPages: 256 traps", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = buildMinimalModule();

        // 1024 pages = 64 MB -> 20 MB allocation succeeds and memory is readable/writable
        const resLarge = checkAndCompileWithSelfHosted(mod, { maxMemoryPages: 1024 });
        expect(resLarge?.ok).toBe(true);
        if (!resLarge?.ok) return;

        const instLarge = instantiateWasm(resLarge.wasm);
        const allocLarge = instLarge.exports.__alloc as (size: number) => number;
        const memLarge = instLarge.exports.memory as WebAssembly.Memory;

        const MB = 1024 * 1024;
        let lastPtr = 0;
        for (let i = 0; i < 20; i++) {
            lastPtr = allocLarge(MB);
            const view = new Uint8Array(memLarge.buffer);
            view[lastPtr] = i + 1;
            view[lastPtr + MB - 1] = 200 + i;
        }
        expect(memLarge.buffer.byteLength).toBeGreaterThanOrEqual(20 * MB);
        const finalView = new Uint8Array(memLarge.buffer);
        expect(finalView[lastPtr]).toBe(20);
        expect(finalView[lastPtr + MB - 1]).toBe(219);

        // Default (4096 pages = 256 MiB) also allocates 20 MB cleanly
        const resDefault = checkAndCompileWithSelfHosted(mod);
        expect(resDefault?.ok).toBe(true);
        if (!resDefault?.ok) return;

        const instDefault = instantiateWasm(resDefault.wasm);
        const allocDefault = instDefault.exports.__alloc as (size: number) => number;
        const memDefault = instDefault.exports.memory as WebAssembly.Memory;
        for (let i = 0; i < 20; i++) {
            allocDefault(MB);
        }
        expect(memDefault.buffer.byteLength).toBeGreaterThanOrEqual(20 * MB);

        // Explicit maxMemoryPages: 256 (16 MiB) must trap before reaching 20 MB
        const resSmall = checkAndCompileWithSelfHosted(mod, { maxMemoryPages: 256 });
        expect(resSmall?.ok).toBe(true);
        if (!resSmall?.ok) return;

        const instSmall = instantiateWasm(resSmall.wasm);
        const allocSmall = instSmall.exports.__alloc as (size: number) => number;
        expect(() => {
            for (let i = 0; i < 20; i++) {
                allocSmall(MB);
            }
        }).toThrow(WebAssembly.RuntimeError);
    });

    it("clamps out-of-range maxMemoryPages consistently across Stage 0 and Stage 2 and supports multi-module arrays", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = buildMinimalModule();
        const ck = await check(mod);
        expect(ck.ok).toBe(true);

        // > 65536 clamps to 65536; <= 0 falls back to 4096
        for (const [input, expected] of [
            [100_000, 65536],
            [0, 4096],
            [-10, 4096],
        ] as const) {
            const s0 = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript", maxMemoryPages: input });
            const s2 = compileWithSelfHosted(ck.module!, { maxMemoryPages: input });
            expect(s0.ok).toBe(true);
            expect(s2?.ok).toBe(true);
            if (!s0.ok || !s2?.ok) continue;
            expect(parseWasmSections(s0.wasm).memory?.max).toBe(expected);
            expect(parseWasmSections(s2.wasm).memory?.max).toBe(expected);
        }

        // Multi-module array preserves maxMemoryPages
        const modA: EdictModule = {
            kind: "module",
            id: "mod-a",
            name: "a",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-a",
                    name: "helper",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "literal", id: "la", value: 7 }],
                },
            ],
        };
        const modB: EdictModule = {
            kind: "module",
            id: "mod-b",
            name: "b",
            imports: [{ kind: "import", id: "imp-a", module: "a", names: ["helper"] }],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-b",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "call",
                            id: "cb",
                            fn: { kind: "ident", id: "ib", name: "helper" },
                            args: [],
                        },
                    ],
                },
            ],
        };
        const multiRes = checkAndCompileWithSelfHosted([modA, modB], { maxMemoryPages: 1024 });
        expect(multiRes?.ok).toBe(true);
        if (multiRes?.ok) {
            expect(parseWasmSections(multiRes.wasm).memory?.max).toBe(1024);
        }
    });
});

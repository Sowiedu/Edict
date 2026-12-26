// =============================================================================
// Round 22: Stage 2 Self-Hosted Mirror of p20-4 (Conditional/Match/Block/Let
// TCO COW + Pure Read-Only User Helpers) & p20-5 (4096-Page Default Memory)
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { EdictModule, Expression, FunctionDef, Param } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

// =============================================================================
// AST Builder Helpers
// =============================================================================

const INT: TypeExpr = { kind: "basic", name: "Int" };
const INT64: TypeExpr = { kind: "basic", name: "Int64" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const INT_ARR: TypeExpr = { kind: "array", element: INT };
const FLOAT_ARR: TypeExpr = { kind: "array", element: FLOAT };
const INT64_ARR: TypeExpr = { kind: "array", element: INT64 };

let idSeq = 0;
function uid(prefix = "r22s2"): string {
    return `${prefix}_${idSeq++}`;
}

const lit = (value: number | string | boolean, type?: TypeExpr): Expression =>
    ({ kind: "literal", id: uid("lit"), value, ...(type ? { type } : {}) });
const id = (name: string): Expression => ({ kind: "ident", id: uid("id"), name });
const bin = (op: any, left: Expression, right: Expression): Expression =>
    ({ kind: "binop", id: uid("bin"), op, left, right });
const call = (name: string, ...args: Expression[]): Expression =>
    ({ kind: "call", id: uid("call"), fn: id(name), args });
const iff = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression =>
    ({ kind: "if", id: uid("if"), condition, then: thenBranch, else: elseBranch });
const blk = (...body: Expression[]): Expression =>
    ({ kind: "block", id: uid("blk"), body });
const letBind = (name: string, value: Expression, type?: TypeExpr): Expression =>
    ({ kind: "let", id: uid("let"), name, value, ...(type ? { type } : {}) });
const param = (name: string, type: TypeExpr): Param =>
    ({ kind: "param", id: uid("p"), name, type });
const fnDef = (
    name: string,
    params: Param[],
    returnType: TypeExpr,
    body: Expression[],
    opts?: { effects?: any[]; export?: boolean },
): FunctionDef => ({
    kind: "fn",
    id: uid("fn"),
    name,
    params,
    effects: opts?.effects ?? ["pure"],
    returnType,
    contracts: [],
    body,
    ...(opts?.export ? { export: true } : {}),
});

function mkModule(definitions: EdictModule["definitions"], name = "r22_stage2_mod"): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

// =============================================================================
// WASM Binary Parsers (Types, Call Signatures, Memory Limits)
// =============================================================================

interface FuncType {
    params: number[];
    results: number[];
}

interface ParsedWasm {
    types: FuncType[];
    importFuncCount: number;
    importFuncTypes: number[];
    funcTypes: number[];
    codeBodies: Uint8Array[];
    exports: Map<string, { kind: number; index: number }>;
    memoryLimits?: { initial: number; max?: number };
}

function readU32(bytes: Uint8Array, state: { pos: number }): number {
    let r = 0;
    let shift = 0;
    while (true) {
        const b = bytes[state.pos++]!;
        r |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) return r >>> 0;
        shift += 7;
    }
}

function readI32(bytes: Uint8Array, state: { pos: number }): number {
    let r = 0;
    let shift = 0;
    while (true) {
        const b = bytes[state.pos++]!;
        r |= (b & 0x7f) << shift;
        shift += 7;
        if ((b & 0x80) === 0) {
            if (shift < 32 && (b & 0x40) !== 0) r |= (~0 << shift);
            return r;
        }
    }
}

function readI64(bytes: Uint8Array, state: { pos: number }): void {
    while ((bytes[state.pos++]! & 0x80) !== 0) {
        // skip LEB128 bytes
    }
}

function parseWasm(wasm: Uint8Array): ParsedWasm {
    const st = { pos: 8 };
    const types: FuncType[] = [];
    let importFuncCount = 0;
    const importFuncTypes: number[] = [];
    const funcTypes: number[] = [];
    const codeBodies: Uint8Array[] = [];
    const exports = new Map<string, { kind: number; index: number }>();
    let memoryLimits: { initial: number; max?: number } | undefined;

    while (st.pos < wasm.length) {
        const secId = wasm[st.pos++]!;
        const secLen = readU32(wasm, st);
        const secEnd = st.pos + secLen;

        if (secId === 1) {
            const count = readU32(wasm, st);
            for (let i = 0; i < count; i++) {
                st.pos++; // 0x60
                const pCnt = readU32(wasm, st);
                const params: number[] = [];
                for (let j = 0; j < pCnt; j++) params.push(wasm[st.pos++]!);
                const rCnt = readU32(wasm, st);
                const results: number[] = [];
                for (let j = 0; j < rCnt; j++) results.push(wasm[st.pos++]!);
                types.push({ params, results });
            }
        } else if (secId === 2) {
            const count = readU32(wasm, st);
            for (let i = 0; i < count; i++) {
                const modLen = readU32(wasm, st);
                st.pos += modLen;
                const nameLen = readU32(wasm, st);
                st.pos += nameLen;
                const kind = wasm[st.pos++]!;
                if (kind === 0) {
                    importFuncCount++;
                    importFuncTypes.push(readU32(wasm, st));
                } else if (kind === 1) {
                    st.pos++;
                    const flags = wasm[st.pos++]!;
                    readU32(wasm, st);
                    if (flags & 1) readU32(wasm, st);
                } else if (kind === 2) {
                    const flags = wasm[st.pos++]!;
                    readU32(wasm, st);
                    if (flags & 1) readU32(wasm, st);
                } else if (kind === 3) {
                    st.pos += 2;
                }
            }
        } else if (secId === 3) {
            const count = readU32(wasm, st);
            for (let i = 0; i < count; i++) funcTypes.push(readU32(wasm, st));
        } else if (secId === 5) {
            const count = readU32(wasm, st);
            if (count > 0) {
                const flags = wasm[st.pos++]!;
                const initial = readU32(wasm, st);
                const max = (flags & 1) !== 0 ? readU32(wasm, st) : undefined;
                memoryLimits = { initial, max };
            }
        } else if (secId === 7) {
            const count = readU32(wasm, st);
            const dec = new TextDecoder();
            for (let i = 0; i < count; i++) {
                const nLen = readU32(wasm, st);
                const name = dec.decode(wasm.subarray(st.pos, st.pos + nLen));
                st.pos += nLen;
                const kind = wasm[st.pos++]!;
                const index = readU32(wasm, st);
                exports.set(name, { kind, index });
            }
        } else if (secId === 10) {
            const count = readU32(wasm, st);
            for (let i = 0; i < count; i++) {
                const bodyLen = readU32(wasm, st);
                codeBodies.push(wasm.subarray(st.pos, st.pos + bodyLen));
                st.pos += bodyLen;
            }
        }
        st.pos = secEnd;
    }

    return { types, importFuncCount, importFuncTypes, funcTypes, codeBodies, exports, memoryLimits };
}

/** Extract all `call <fnIdx>` target indices from a single WASM function body. */
function extractCallTargets(body: Uint8Array): number[] {
    const st = { pos: 0 };
    const localDeclCount = readU32(body, st);
    for (let i = 0; i < localDeclCount; i++) {
        readU32(body, st);
        st.pos++; // valtype
    }
    const calls: number[] = [];
    while (st.pos < body.length) {
        const op = body[st.pos++]!;
        if (op === 0x02 || op === 0x03 || op === 0x04) {
            // block, loop, if blocktype
            const bt = body[st.pos]!;
            if (bt === 0x40 || bt === 0x7f || bt === 0x7e || bt === 0x7d || bt === 0x7c) {
                st.pos++;
            } else {
                readI32(body, st);
            }
        } else if (op === 0x0c || op === 0x0d) {
            readU32(body, st);
        } else if (op === 0x0e) {
            const n = readU32(body, st);
            for (let i = 0; i <= n; i++) readU32(body, st);
        } else if (op === 0x10) {
            calls.push(readU32(body, st));
        } else if (op === 0x11) {
            readU32(body, st);
            readU32(body, st);
        } else if (op >= 0x20 && op <= 0x24) {
            readU32(body, st);
        } else if (op >= 0x28 && op <= 0x3e) {
            readU32(body, st);
            readU32(body, st);
        } else if (op === 0x3f || op === 0x40) {
            readU32(body, st);
        } else if (op === 0x41) {
            readI32(body, st);
        } else if (op === 0x42) {
            readI64(body, st);
        } else if (op === 0x43) {
            st.pos += 4;
        } else if (op === 0x44) {
            st.pos += 8;
        } else if (op === 0xfc) {
            const sub = readU32(body, st);
            if (sub === 0x0a) {
                st.pos += 2; // memory.copy dst, src
            } else if (sub === 0x0b) {
                st.pos += 1; // memory.fill dst
            }
        }
    }
    return calls;
}

/** Format a FuncType's parameter signature like "iii", "ifi", "iili". */
function formatParamSig(ft: FuncType): string {
    return ft.params.map(t => (t === 0x7c ? "f" : t === 0x7e ? "l" : "i")).join("");
}

/** Return the parameter signatures of every call emitted by an exported function's underlying user body. */
function getExportedUserFnCallSigs(wasm: Uint8Array, exportName: string): string[] {
    const parsed = parseWasm(wasm);
    const exp = parsed.exports.get(exportName);
    if (!exp || exp.kind !== 0) throw new Error(`export ${exportName} not found`);
    // Stage 2 exports clean trampolines that call the underlying user function (with __env = 0)
    const trampLocalIdx = exp.index - parsed.importFuncCount;
    const trampCalls = extractCallTargets(parsed.codeBodies[trampLocalIdx]!);
    const targetFnIdx = trampCalls.length === 1 ? trampCalls[0]! : exp.index;
    const targetLocalIdx = targetFnIdx - parsed.importFuncCount;
    const targets = extractCallTargets(parsed.codeBodies[targetLocalIdx]!);
    return targets.map(fnIdx => {
        const tIdx = fnIdx < parsed.importFuncCount
            ? parsed.importFuncTypes[fnIdx]!
            : parsed.funcTypes[fnIdx - parsed.importFuncCount]!;
        return formatParamSig(parsed.types[tIdx]!);
    });
}

// =============================================================================
// Compilation & 4-Way Execution Helpers (Stage 0 + Stage 2, Native + Interpreter)
// =============================================================================

async function compileStage0AndStage2(
    mod: EdictModule,
    opts?: { maxMemoryPages?: number },
) {
    const ck = await check(mod);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

    const s0 = compile(ck.module!, {
        typeInfo: ck.typeInfo,
        backend: "typescript",
        emitWat: true,
        ...(opts?.maxMemoryPages !== undefined ? { maxMemoryPages: opts.maxMemoryPages } : {}),
    });
    expect(s0.ok, JSON.stringify(s0.ok ? [] : s0.errors)).toBe(true);

    const s2Checked = compileWithSelfHosted(ck.module!, {
        provenSafeNodes: ck.provenSafeNodes,
        ...(opts?.maxMemoryPages !== undefined ? { maxMemoryPages: opts.maxMemoryPages } : {}),
    });
    expect(s2Checked?.ok, JSON.stringify(s2Checked?.ok ? [] : s2Checked?.errors)).toBe(true);

    const s2Full = checkAndCompileWithSelfHosted(mod, {
        ...(opts?.maxMemoryPages !== undefined ? { maxMemoryPages: opts.maxMemoryPages } : {}),
    });
    expect(s2Full?.ok, JSON.stringify(s2Full?.ok ? [] : s2Full?.errors)).toBe(true);

    if (!s0.ok || !s2Checked?.ok || !s2Full?.ok) throw new Error("compile failed");
    // Both Stage 2 entry points must emit identical WASM binaries
    expect(Buffer.compare(s2Checked.wasm, s2Full.wasm)).toBe(0);

    return {
        s0Wasm: s0.wasm,
        s0Wat: s0.wat ?? "",
        s2Wasm: s2Checked.wasm,
        s2FullWasm: s2Full.wasm,
    };
}

function runNative(wasm: Uint8Array, exportName: string, args: number[] = []) {
    const state: any = { outputParts: [], instance: null };
    const inst = new WebAssembly.Instance(
        new WebAssembly.Module(wasm as BufferSource),
        createHostImports(state),
    );
    state.instance = inst;
    const h0 = (inst.exports.__get_heap_ptr as () => number)();
    const val = (inst.exports[exportName] as (...a: number[]) => number)(...args);
    const h1 = (inst.exports.__get_heap_ptr as () => number)();
    return { val, heapBytes: h1 - h0 };
}

function runInterpreter(wasm: Uint8Array, exportName: string, args: number[] = [], maxSteps = 20_000_000) {
    const state: any = { outputParts: [], instance: null };
    const { instance: inst } = wasmInstantiate(wasm, createHostImports(state), { maxSteps });
    state.instance = inst;
    const h0 = (inst.exports.__get_heap_ptr as () => number)();
    const val = (inst.exports[exportName] as (...a: number[]) => number)(...args);
    const h1 = (inst.exports.__get_heap_ptr as () => number)();
    return { val, heapBytes: h1 - h0 };
}

function assert4WayParity(
    s0Wasm: Uint8Array,
    s2Wasm: Uint8Array,
    exportName: string,
    args: number[],
    expected: number,
) {
    const s0Native = runNative(s0Wasm, exportName, args);
    const s0Interp = runInterpreter(s0Wasm, exportName, args);
    const s2Native = runNative(s2Wasm, exportName, args);
    const s2Interp = runInterpreter(s2Wasm, exportName, args);

    expect(s0Native.val, `Stage 0 native (${exportName})`).toBe(expected);
    expect(s0Interp.val, `Stage 0 interp (${exportName})`).toBe(expected);
    expect(s2Native.val, `Stage 2 native (${exportName})`).toBe(expected);
    expect(s2Interp.val, `Stage 2 interp (${exportName})`).toBe(expected);

    return { s0Native, s2Native };
}

// =============================================================================
// Task 2: Stage 2 p20-4 Conditional/Match/Block/Let TCO COW + Read-Only Helpers
// =============================================================================

describe("Round 22 Stage 2: p20-4 Conditional/Match/Block/Let TCO COW & Read-Only User Helpers", () => {
    it("emits __array_push_cow for inline if/else filter loop in Stage 2, runs 5,000 items in < 250 KB heap, and never mutates caller array", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);

        const mod = mkModule([
            fnDef(
                "filter_push",
                [param("i", INT), param("n", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            call(
                                "filter_push",
                                bin("+", id("i"), lit(1)),
                                id("n"),
                                iff(
                                    bin("and", bin(">=", id("i"), lit(10)), bin("==", bin("%", id("i"), lit(2)), lit(0))),
                                    [call("array_push", id("acc"), id("i"))],
                                    [id("acc")],
                                ),
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "run_check",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(11), lit(22), lit(33)] }, INT_ARR),
                    letBind("res", call("filter_push", lit(0), id("n"), id("orig")), INT_ARR),
                    letBind("origOk", bin(
                        "and",
                        bin("==", call("array_length", id("orig")), lit(3)),
                        bin("==", bin("+", call("array_get", id("orig"), lit(0)), call("array_get", id("orig"), lit(2))), lit(44)),
                    ), BOOL),
                    iff(id("origOk"), [call("array_length", id("res"))], [lit(-999)]),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("run_check", lit(5000))]),
        ]);

        const { s0Wasm, s0Wat, s2Wasm } = await compileStage0AndStage2(mod);
        expect(s0Wat).toContain("__array_push_cow");

        // Stage 2 filter_push MUST call 3-arg __array_push_cow (sig "iii"), NOT 2-arg array_push (sig "ii")!
        const s2Calls = getExportedUserFnCallSigs(s2Wasm, "filter_push");
        expect(s2Calls).toContain("iii");
        expect(s2Calls).not.toContain("ii");

        // 5,000-iteration O(N) heap check in Stage 2 (< 250 KB instead of > 50 MB O(N^2)!)
        const s2Run5000 = runNative(s2Wasm, "main");
        const s0Run5000 = runNative(s0Wasm, "main");
        // 3 initial + 2495 even numbers in [10, 5000) = 2498
        expect(s2Run5000.val).toBe(2498);
        expect(s0Run5000.val).toBe(2498);
        expect(s2Run5000.heapBytes).toBeLessThan(250_000);
        expect(s0Run5000.heapBytes).toBeLessThan(250_000);

        // 4-way execution parity (Stage 0 + Stage 2, Native + Interpreter)
        assert4WayParity(s0Wasm, s2Wasm, "run_check", [200], 98);
    });

    it("emits __array_push_cow for single-use let wrapping conditional and direct COW updates in Stage 2 with O(N) heap and unmutated caller", async () => {
        const mod = mkModule([
            // let next = if (cond) { array_push(acc, x) } else { acc }; ...; loop(..., next)
            fnDef(
                "let_cond_loop",
                [param("i", INT), param("n", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            letBind(
                                "next",
                                iff(
                                    bin("and", bin(">=", id("i"), lit(12)), bin("==", bin("%", id("i"), lit(2)), lit(0))),
                                    [call("array_push", id("acc"), id("i"))],
                                    [id("acc")],
                                ),
                                INT_ARR,
                            ),
                            letBind("curLen", call("array_length", id("next")), INT),
                            call(
                                "let_cond_loop",
                                bin("+", id("i"), iff(bin(">=", id("curLen"), lit(0)), [lit(1)], [lit(1)])),
                                id("n"),
                                id("next"),
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            // let next = array_push(acc, x); loop(..., next)
            fnDef(
                "let_direct_loop",
                [param("i", INT), param("n", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            letBind("next", call("array_push", id("acc"), id("i")), INT_ARR),
                            call("let_direct_loop", bin("+", id("i"), lit(1)), id("n"), id("next")),
                        ],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_let_cond",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(7), lit(8)] }, INT_ARR),
                    letBind("out", call("let_cond_loop", lit(0), id("n"), id("orig")), INT_ARR),
                    iff(
                        bin("and", bin("==", call("array_length", id("orig")), lit(2)), bin("==", call("array_get", id("orig"), lit(1)), lit(8))),
                        [call("array_length", id("out"))],
                        [lit(-1)],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_let_direct",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(42)] }, INT_ARR),
                    letBind("out", call("let_direct_loop", lit(0), id("n"), id("orig")), INT_ARR),
                    iff(
                        bin("and", bin("==", call("array_length", id("orig")), lit(1)), bin("==", call("array_get", id("orig"), lit(0)), lit(42))),
                        [call("array_length", id("out"))],
                        [lit(-1)],
                    ),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("test_let_cond", lit(5000))]),
        ]);

        const { s0Wasm, s2Wasm } = await compileStage0AndStage2(mod);

        // Both loops in Stage 2 call 3-arg __array_push_cow ("iii") and zero 2-arg array_push ("ii")
        const condCalls = getExportedUserFnCallSigs(s2Wasm, "let_cond_loop");
        expect(condCalls).toContain("iii");
        expect(condCalls).not.toContain("ii");

        const directCalls = getExportedUserFnCallSigs(s2Wasm, "let_direct_loop");
        expect(directCalls).toContain("iii");
        expect(directCalls).not.toContain("ii");

        // O(N) heap at N = 5,000 in Stage 2 (< 250 KB)
        const s2Cond5000 = runNative(s2Wasm, "test_let_cond", [5000]);
        expect(s2Cond5000.val).toBe(2496);
        expect(s2Cond5000.heapBytes).toBeLessThan(250_000);

        const s2Direct5000 = runNative(s2Wasm, "test_let_direct", [5000]);
        expect(s2Direct5000.val).toBe(5001);
        expect(s2Direct5000.heapBytes).toBeLessThan(250_000);

        // 4-way execution parity
        assert4WayParity(s0Wasm, s2Wasm, "test_let_cond", [120], 56);
        assert4WayParity(s0Wasm, s2Wasm, "test_let_direct", [120], 121);
    });

    it("emits COW helpers in Stage 2 for match, block, conditional array_set, conditional string_concat/'+', Float/Int64 arrays, and resets owned=0 on non-COW branch", async () => {
        const mod = mkModule([
            // Match-branch COW array_push + passthrough
            fnDef(
                "match_loop",
                [param("i", INT), param("n", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            call(
                                "match_loop",
                                bin("+", id("i"), lit(1)),
                                id("n"),
                                {
                                    kind: "match",
                                    id: uid("m"),
                                    target: bin("%", id("i"), lit(3)),
                                    arms: [
                                        {
                                            kind: "arm",
                                            id: uid("arm"),
                                            pattern: { kind: "literal_pattern", value: 0 },
                                            body: [id("acc")],
                                        },
                                        {
                                            kind: "arm",
                                            id: uid("arm"),
                                            pattern: { kind: "literal_pattern", value: 1 },
                                            body: [call("array_push", id("acc"), id("i"))],
                                        },
                                        {
                                            kind: "arm",
                                            id: uid("arm"),
                                            pattern: { kind: "wildcard" },
                                            body: [blk(
                                                letBind("v", bin("*", id("i"), lit(10)), INT),
                                                call("array_push", id("acc"), id("v")),
                                            )],
                                        },
                                    ],
                                },
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Conditional array_set (first 10 iterations take `else { acc }`)
            fnDef(
                "cond_set_loop",
                [param("i", INT), param("n", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            call(
                                "cond_set_loop",
                                bin("+", id("i"), lit(1)),
                                id("n"),
                                iff(
                                    bin(">=", id("i"), lit(10)),
                                    [call("array_set", id("acc"), bin("%", id("i"), lit(4)), id("i"))],
                                    [id("acc")],
                                ),
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Conditional String '+' and string_concat
            fnDef(
                "cond_str_loop",
                [param("i", INT), param("n", INT), param("acc", STR)],
                STR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            call(
                                "cond_str_loop",
                                bin("+", id("i"), lit(1)),
                                id("n"),
                                iff(
                                    bin("and", bin(">=", id("i"), lit(10)), bin("==", bin("%", id("i"), lit(2)), lit(0))),
                                    [bin("+", id("acc"), lit("ab"))],
                                    [
                                        iff(
                                            bin("==", bin("%", id("i"), lit(10)), lit(9)),
                                            [call("string_concat", id("acc"), lit("!"))],
                                            [id("acc")],
                                        ),
                                    ],
                                ),
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Conditional 64-bit Float array push
            fnDef(
                "cond_f64_loop",
                [param("i", INT), param("n", INT), param("acc", FLOAT_ARR)],
                FLOAT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            call(
                                "cond_f64_loop",
                                bin("+", id("i"), lit(1)),
                                id("n"),
                                iff(
                                    bin(">=", id("i"), lit(5)),
                                    [call("array_push", id("acc"), call("intToFloat", id("i")))],
                                    [id("acc")],
                                ),
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Conditional 64-bit Int64 array push
            fnDef(
                "cond_i64_loop",
                [param("i", INT), param("n", INT), param("acc", INT64_ARR)],
                INT64_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            call(
                                "cond_i64_loop",
                                bin("+", id("i"), lit(1)),
                                id("n"),
                                iff(
                                    bin(">=", id("i"), lit(5)),
                                    [call("array_push", id("acc"), lit(7, INT64))],
                                    [id("acc")],
                                ),
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Non-COW fallback branch resets owned = 0 so `fallback` caller array is NEVER mutated!
            fnDef(
                "reset_branch_loop",
                [param("i", INT), param("n", INT), param("fallback", INT_ARR), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            call(
                                "reset_branch_loop",
                                bin("+", id("i"), lit(1)),
                                id("n"),
                                id("fallback"),
                                iff(
                                    bin("==", id("i"), lit(5)),
                                    [id("fallback")],
                                    [call("array_push", id("acc"), id("i"))],
                                ),
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_match",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(99)] }, INT_ARR),
                    letBind("res", call("match_loop", lit(0), id("n"), id("orig")), INT_ARR),
                    iff(
                        bin("and", bin("==", call("array_length", id("orig")), lit(1)), bin("==", call("array_get", id("orig"), lit(0)), lit(99))),
                        [call("array_length", id("res"))],
                        [lit(-1)],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_cond_set",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(1), lit(2), lit(3), lit(4)] }, INT_ARR),
                    letBind("res", call("cond_set_loop", lit(0), id("n"), id("orig")), INT_ARR),
                    letBind("origSum", bin(
                        "+",
                        bin("+", call("array_get", id("orig"), lit(0)), call("array_get", id("orig"), lit(1))),
                        bin("+", call("array_get", id("orig"), lit(2)), call("array_get", id("orig"), lit(3))),
                    ), INT),
                    iff(bin("==", id("origSum"), lit(10)), [call("array_get", id("res"), lit(0))], [lit(-1)]),
                ],
                { export: true },
            ),
            fnDef(
                "test_cond_str",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", call("string_concat", lit("pre"), lit(":")), STR),
                    letBind("res", call("cond_str_loop", lit(0), id("n"), id("orig")), STR),
                    iff(bin("==", id("orig"), lit("pre:")), [call("string_length", id("res"))], [lit(-1)]),
                ],
                { export: true },
            ),
            fnDef(
                "test_cond_f64",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(1.5, FLOAT)] }, FLOAT_ARR),
                    letBind("res", call("cond_f64_loop", lit(0), id("n"), id("orig")), FLOAT_ARR),
                    iff(
                        bin("and", bin("==", call("array_length", id("orig")), lit(1)), bin("==", call("array_get", id("orig"), lit(0)), lit(1.5, FLOAT))),
                        [call("array_length", id("res"))],
                        [lit(-1)],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_cond_i64",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(9, INT64)] }, INT64_ARR),
                    letBind("res", call("cond_i64_loop", lit(0), id("n"), id("orig")), INT64_ARR),
                    iff(
                        bin("and", bin("==", call("array_length", id("orig")), lit(1)), bin("==", call("array_get", id("orig"), lit(0)), lit(9, INT64))),
                        [call("array_length", id("res"))],
                        [lit(-1)],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_reset_branch",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(1)] }, INT_ARR),
                    letBind("fb", { kind: "array", id: uid("arr"), elements: [lit(77), lit(88)] }, INT_ARR),
                    letBind("res", call("reset_branch_loop", lit(0), id("n"), id("fb"), id("orig")), INT_ARR),
                    // Both orig and fb MUST remain completely unmutated!
                    letBind("okOrig", bin("and", bin("==", call("array_length", id("orig")), lit(1)), bin("==", call("array_get", id("orig"), lit(0)), lit(1))), BOOL),
                    letBind("okFb", bin("and", bin("==", call("array_length", id("fb")), lit(2)), bin("==", call("array_get", id("fb"), lit(1)), lit(88))), BOOL),
                    iff(bin("and", id("okOrig"), id("okFb")), [call("array_length", id("res"))], [lit(-1)]),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("test_match", lit(30))]),
        ]);

        const { s0Wasm, s2Wasm } = await compileStage0AndStage2(mod);

        // Verify exact COW helper call signatures in Stage 2
        expect(getExportedUserFnCallSigs(s2Wasm, "match_loop")).toEqual(["iii", "iii"]); // 2x __array_push_cow
        expect(getExportedUserFnCallSigs(s2Wasm, "cond_set_loop")).toEqual(["iiii"]); // __array_set_cow
        expect(getExportedUserFnCallSigs(s2Wasm, "cond_str_loop")).toEqual(["iii", "iii"]); // 2x __string_concat_cow
        expect(getExportedUserFnCallSigs(s2Wasm, "cond_f64_loop")).toEqual(["ifi"]); // __array_push_f64_cow
        expect(getExportedUserFnCallSigs(s2Wasm, "cond_i64_loop")).toEqual(["ili"]); // __array_push_i64_cow
        expect(getExportedUserFnCallSigs(s2Wasm, "reset_branch_loop")).toEqual(["iii"]); // __array_push_cow

        // 4-way execution parity for all 6 tests
        assert4WayParity(s0Wasm, s2Wasm, "test_match", [90], 61);
        assert4WayParity(s0Wasm, s2Wasm, "test_cond_set", [20], 16);
        assert4WayParity(s0Wasm, s2Wasm, "test_cond_str", [100], 104);
        assert4WayParity(s0Wasm, s2Wasm, "test_cond_f64", [50], 46);
        assert4WayParity(s0Wasm, s2Wasm, "test_cond_i64", [50], 46);
        // At i=5 resets to fb (len 2), then pushes i=6..19 (14 items) -> len 16
        assert4WayParity(s0Wasm, s2Wasm, "test_reset_branch", [20], 16);

        // O(N) heap check for conditional string loop at N = 4,000 in Stage 2 (< 250 KB)
        const str4000 = runNative(s2Wasm, "test_cond_str", [4000]);
        expect(str4000.val).toBe(4 + 1995 * 2 + 400);
        expect(str4000.heapBytes).toBeLessThan(250_000);
    });

    it("registers __string_concat_cow in Stage 2 Pass 1 even when '+' COW is only inside a conditional/let branch and string_concat is unused elsewhere", async () => {
        const mod = mkModule([
            fnDef(
                "str_only_plus",
                [param("i", INT), param("n", INT), param("acc", STR)],
                STR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            letBind(
                                "next",
                                iff(
                                    bin(">=", id("i"), lit(3)),
                                    [bin("+", id("acc"), bin("+", lit("a"), lit("b")))],
                                    [id("acc")],
                                ),
                                STR,
                            ),
                            call("str_only_plus", bin("+", id("i"), lit(1)), id("n"), id("next")),
                        ],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "run_str",
                [param("n", INT)],
                INT,
                [
                    letBind("res", call("str_only_plus", lit(0), id("n"), lit("init")), STR),
                    call("string_length", id("res")),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("run_str", lit(100))]),
        ]);

        const { s0Wasm, s2Wasm } = await compileStage0AndStage2(mod);
        expect(getExportedUserFnCallSigs(s2Wasm, "str_only_plus")).toEqual(["iii"]); // __string_concat_cow
        assert4WayParity(s0Wasm, s2Wasm, "run_str", [100], 4 + 97 * 2);

        const s2Heap = runNative(s2Wasm, "run_str", [4000]);
        expect(s2Heap.val).toBe(4 + 3997 * 2);
        expect(s2Heap.heapBytes).toBeLessThan(250_000);
    });

    it("allows pure read-only recursive user helper find_idx(acc, target, 0) in Stage 2 COW loops while rejecting escaping helpers and unsafe let patterns", async () => {
        // Part A: Pure read-only recursive user helper enables COW
        const modGood = mkModule([
            fnDef(
                "find_idx",
                [param("acc", INT_ARR), param("target", INT), param("i", INT)],
                INT,
                [
                    iff(
                        bin(">=", id("i"), call("array_length", id("acc"))),
                        [lit(-1)],
                        [
                            iff(
                                bin("==", call("array_get", id("acc"), id("i")), id("target")),
                                [id("i")],
                                [call("find_idx", id("acc"), id("target"), bin("+", id("i"), lit(1)))],
                            ),
                        ],
                    ),
                ],
            ),
            fnDef(
                "upsert_loop",
                [param("i", INT), param("n", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin(">=", id("i"), id("n")),
                        [id("acc")],
                        [
                            letBind("key", bin("%", id("i"), lit(10)), INT),
                            letBind("idx", call("find_idx", id("acc"), id("key"), lit(0)), INT),
                            letBind(
                                "next",
                                iff(
                                    bin("<", id("idx"), lit(0)),
                                    [call("array_push", id("acc"), id("key"))],
                                    [call("array_set", id("acc"), id("idx"), bin("+", id("key"), lit(100)))],
                                ),
                                INT_ARR,
                            ),
                            call("upsert_loop", bin("+", id("i"), lit(1)), id("n"), id("next")),
                        ],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_upsert",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(500)] }, INT_ARR),
                    letBind("out", call("upsert_loop", lit(0), id("n"), id("orig")), INT_ARR),
                    iff(
                        bin("and", bin("==", call("array_length", id("orig")), lit(1)), bin("==", call("array_get", id("orig"), lit(0)), lit(500))),
                        [call("array_length", id("out"))],
                        [lit(-1)],
                    ),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("test_upsert", lit(25))]),
        ]);

        const good = await compileStage0AndStage2(modGood);
        const upsertCalls = getExportedUserFnCallSigs(good.s2Wasm, "upsert_loop");
        // find_idx takes (__env, acc, target, i) -> "iiii", array_set_cow -> "iiii", array_push_cow -> "iii"
        // Crucially, ZERO 2-arg non-COW array_push ("ii")!
        expect(upsertCalls).toContain("iii");
        expect(upsertCalls).not.toContain("ii");
        assert4WayParity(good.s0Wasm, good.s2Wasm, "test_upsert", [25], 16);

        // Part B: Escaping user helpers & unsafe let patterns MUST NOT emit COW in Stage 2 (caller stays unmutated!)
        const modBad = mkModule([
            {
                kind: "record",
                id: uid("rec"),
                name: "ArrBox",
                fields: [{ kind: "field", id: uid("fld"), name: "items", type: INT_ARR }],
            },
            // Escaping helper 1: returns acc directly
            fnDef("escape_ret", [param("acc", INT_ARR)], INT_ARR, [id("acc")]),
            fnDef(
                "loop_escape_ret",
                [param("i", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin("<=", id("i"), lit(0)),
                        [id("acc")],
                        [
                            letBind("dup", call("escape_ret", id("acc")), INT_ARR),
                            letBind("k", call("array_length", id("dup")), INT),
                            call("loop_escape_ret", bin("-", id("i"), lit(1)), call("array_push", id("acc"), id("k"))),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Escaping helper 2: wraps acc in a record (even with Int return type!)
            fnDef(
                "escape_record",
                [param("acc", INT_ARR)],
                INT,
                [
                    letBind(
                        "b",
                        {
                            kind: "record_expr",
                            id: uid("re"),
                            name: "ArrBox",
                            fields: [{ kind: "field_init", name: "items", value: id("acc") }],
                        },
                        { kind: "named", name: "ArrBox" },
                    ),
                    call("array_length", { kind: "access", id: uid("ac"), target: id("b"), field: "items" }),
                ],
            ),
            fnDef(
                "loop_escape_record",
                [param("i", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin("<=", id("i"), lit(0)),
                        [id("acc")],
                        [
                            letBind("k", call("escape_record", id("acc")), INT),
                            call("loop_escape_record", bin("-", id("i"), lit(1)), call("array_push", id("acc"), id("k"))),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Unsafe let 1: reads dead `acc` after `let next = array_push(acc, i)`
            fnDef(
                "loop_reads_dead_acc",
                [param("i", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin("<=", id("i"), lit(0)),
                        [id("acc")],
                        [
                            letBind("next", call("array_push", id("acc"), id("i")), INT_ARR),
                            letBind("oldLen", call("array_length", id("acc")), INT),
                            call("loop_reads_dead_acc", bin("-", id("i"), iff(bin(">=", id("oldLen"), lit(0)), [lit(1)], [lit(1)])), id("next")),
                        ],
                    ),
                ],
                { export: true },
            ),
            // Unsafe let 2: aliases `next` into `alias` while still passing `next`
            fnDef(
                "loop_aliases_next",
                [param("i", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin("<=", id("i"), lit(0)),
                        [id("acc")],
                        [
                            letBind("next", call("array_push", id("acc"), id("i")), INT_ARR),
                            letBind("alias", id("next"), INT_ARR),
                            call("loop_aliases_next", bin("-", id("i"), iff(bin(">=", call("array_length", id("alias")), lit(0)), [lit(1)], [lit(1)])), id("next")),
                        ],
                    ),
                ],
                { export: true },
            ),
            fnDef(
                "test_bad_all",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(10), lit(20)] }, INT_ARR),
                    letBind("r1", call("loop_escape_ret", id("n"), id("orig")), INT_ARR),
                    letBind("r2", call("loop_escape_record", id("n"), id("orig")), INT_ARR),
                    letBind("r3", call("loop_reads_dead_acc", id("n"), id("orig")), INT_ARR),
                    letBind("r4", call("loop_aliases_next", id("n"), id("orig")), INT_ARR),
                    iff(
                        bin("and", bin("==", call("array_length", id("orig")), lit(2)), bin("==", call("array_get", id("orig"), lit(0)), lit(10))),
                        [bin("+", bin("+", call("array_length", id("r1")), call("array_length", id("r2"))), bin("+", call("array_length", id("r3")), call("array_length", id("r4"))))],
                        [lit(-1)],
                    ),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("test_bad_all", lit(5))]),
        ]);

        const bad = await compileStage0AndStage2(modBad);
        // Every single unsafe loop MUST call 2-arg non-COW array_push ("ii") and ZERO 3-arg __array_push_cow ("iii")!
        for (const fnName of ["loop_escape_ret", "loop_escape_record", "loop_reads_dead_acc", "loop_aliases_next"]) {
            const calls = getExportedUserFnCallSigs(bad.s2Wasm, fnName);
            expect(calls, `${fnName} must NOT call 3-arg __array_push_cow`).not.toContain("iii");
            expect(calls, `${fnName} must call 2-arg non-COW array_push`).toContain("ii");
        }
        // 4 loops each add 5 elements to orig (len 2) => 4 * 7 = 28, with orig untouched
        assert4WayParity(bad.s0Wasm, bad.s2Wasm, "test_bad_all", [5], 28);
    });
});

// =============================================================================
// Task 1: Stage 2 p20-5 Default maxMemoryPages = 4096 (256 MiB)
// =============================================================================

describe("Round 22 Stage 2: p20-5 Default maxMemoryPages = 4096 (256 MiB)", () => {
    it("encodes default 4096 max pages in Stage 2 (including raw compiler.wasm without __maxMemoryPages), and honors explicit 256 and 32768", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = mkModule([fnDef("main", [], INT, [lit(42)])]);

        // 1. Standard Stage 0 & Stage 2 APIs (default, 256, 32768)
        for (const [opt, expectedMax] of [
            [undefined, 4096],
            [256, 256],
            [32768, 32768],
        ] as const) {
            const { s0Wasm, s2Wasm, s2FullWasm } = await compileStage0AndStage2(
                mod,
                opt !== undefined ? { maxMemoryPages: opt } : undefined,
            );
            expect(parseWasm(s0Wasm).memoryLimits?.max).toBe(expectedMax);
            expect(parseWasm(s2Wasm).memoryLimits?.max).toBe(expectedMax);
            expect(parseWasm(s2FullWasm).memoryLimits?.max).toBe(expectedMax);
            assert4WayParity(s0Wasm, s2Wasm, "main", [], 42);
        }

        // 2. Direct raw invocation of dist/compiler.wasm WITHOUT __maxMemoryPages metadata!
        // Proves Stage 2's internal fallback `defaultMaxPages` itself is 4096 (not 256).
        const compilerWasm = readFileSync(resolve(process.cwd(), "dist/compiler.wasm"));
        const compileRaw = (astObj: Record<string, unknown>): Uint8Array => {
            const state: any = { outputParts: [], instance: null, rawBytesOut: true };
            const inst = new WebAssembly.Instance(
                new WebAssembly.Module(compilerWasm),
                createHostImports(state, {
                    readFile: () => ({ ok: true, data: JSON.stringify(astObj) }),
                } as any),
            );
            state.instance = inst;
            const exitCode = (inst.exports.compile_checked as () => number)();
            expect(exitCode).toBe(0);
            expect(state.outputBytes).toBeInstanceOf(Uint8Array);
            return state.outputBytes as Uint8Array;
        };

        const rawNoMeta = compileRaw(mod as unknown as Record<string, unknown>);
        expect(parseWasm(rawNoMeta).memoryLimits?.max).toBe(4096);

        const rawZeroMeta = compileRaw({ ...mod, __maxMemoryPages: 0 });
        expect(parseWasm(rawZeroMeta).memoryLimits?.max).toBe(4096);

        const raw256Meta = compileRaw({ ...mod, __maxMemoryPages: 256 });
        expect(parseWasm(raw256Meta).memoryLimits?.max).toBe(256);

        const raw32768Meta = compileRaw({ ...mod, __maxMemoryPages: 32768 });
        expect(parseWasm(raw32768Meta).memoryLimits?.max).toBe(32768);
    });
});

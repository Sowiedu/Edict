// =============================================================================
// Round 22: Conditional/Let TCO COW + Read-Only Helpers, 4096-Page Default,
// and Stage 0 Shadowed-Builtin Dispatch
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    DEFAULT_MAX_MEMORY_PAGES,
    normalizeMaxMemoryPages,
} from "../../src/codegen/self-hosted-compiler.js";
import {
    findUniqueTcoParams,
    isUserFnParamReadOnly,
} from "../../src/codegen/ownership.js";
import { lowerModule } from "../../src/ir/lower.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { createHostImports } from "../../src/builtins/registry.js";
import type { EdictModule, Expression, FunctionDef, Param } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

// =============================================================================
// AST Builder Helpers
// =============================================================================

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const INT_ARR: TypeExpr = { kind: "array", element: INT };
const FLOAT_ARR: TypeExpr = { kind: "array", element: FLOAT };

let idSeq = 0;
function uid(prefix = "n"): string {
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

function mkModule(definitions: EdictModule["definitions"], name = "round22_mod"): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

// =============================================================================
// Compilation, Memory-Section & Dual-Runtime (Native + Interpreter) Helpers
// =============================================================================

async function compileStage0(
    mod: EdictModule,
    opts?: { maxMemoryPages?: number; emitWat?: boolean },
) {
    const ck = await check(mod);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
    const comp = compile(ck.module!, {
        typeInfo: ck.typeInfo,
        backend: "typescript",
        emitWat: opts?.emitWat ?? true,
        ...(opts?.maxMemoryPages !== undefined ? { maxMemoryPages: opts.maxMemoryPages } : {}),
    });
    expect(comp.ok, JSON.stringify(comp.ok ? [] : comp.errors)).toBe(true);
    if (!comp.ok) throw new Error("compile failed");
    return { wasm: comp.wasm, wat: comp.wat ?? "", module: ck.module!, typeInfo: ck.typeInfo! };
}

interface DualRunResult {
    nativeVal: number;
    interpVal: number;
    nativeHeapUsed: number;
    interpHeapUsed: number;
}

function runBothNativeAndInterpreter(
    wasm: Uint8Array,
    exportName = "main",
    args: number[] = [],
    maxSteps = 20_000_000,
): DualRunResult {
    // Native WebAssembly
    const nativeState: any = { outputParts: [], instance: null };
    const nativeInst = new WebAssembly.Instance(
        new WebAssembly.Module(wasm as BufferSource),
        createHostImports(nativeState),
    );
    nativeState.instance = nativeInst;
    const nativeStart = (nativeInst.exports.__get_heap_ptr as () => number)();
    const nativeVal = (nativeInst.exports[exportName] as (...a: number[]) => number)(...args);
    const nativeEnd = (nativeInst.exports.__get_heap_ptr as () => number)();

    // Pure-JS WASM interpreter
    const interpState: any = { outputParts: [], instance: null };
    const { instance: interpInst } = wasmInstantiate(
        wasm,
        createHostImports(interpState),
        { maxSteps },
    );
    interpState.instance = interpInst;
    const interpStart = (interpInst.exports.__get_heap_ptr as () => number)();
    const interpVal = (interpInst.exports[exportName] as (...a: number[]) => number)(...args);
    const interpEnd = (interpInst.exports.__get_heap_ptr as () => number)();

    expect(interpVal, `native vs interpreter mismatch for ${exportName}`).toBe(nativeVal);
    return {
        nativeVal,
        interpVal,
        nativeHeapUsed: nativeEnd - nativeStart,
        interpHeapUsed: interpEnd - interpStart,
    };
}

/** Parse the memory section (id 5) directly from a WASM binary. */
function parseMemoryLimits(wasm: Uint8Array): { initial: number; max: number | undefined } {
    let pos = 8; // skip \0asm + version
    const readU32 = (): number => {
        let r = 0;
        let s = 0;
        while (true) {
            const b = wasm[pos++]!;
            r |= (b & 0x7f) << s;
            if ((b & 0x80) === 0) return r >>> 0;
            s += 7;
        }
    };
    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 5) {
            const count = readU32();
            expect(count).toBeGreaterThan(0);
            const flags = wasm[pos++]!;
            const initial = readU32();
            const max = (flags & 1) !== 0 ? readU32() : undefined;
            return { initial, max };
        }
        pos = secEnd;
    }
    throw new Error("WASM binary has no memory section");
}

// =============================================================================
// Task 1: p20-4 Conditional/Let COW TCO Updates & Pure Read-Only User Helpers
// =============================================================================

describe("p20-4: Conditional & Let COW TCO Updates", () => {
    it("emits __array_push_cow for inline if/else filter loop, uses O(N) heap, and never mutates caller array", async () => {
        // Loop runs i = 0..n-1. For the first 10 iterations (i < 10) it ALWAYS takes `else { acc }`,
        // then pushes even i >= 10. Caller's original [11, 22, 33] must remain untouched!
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
            ),
            fnDef(
                "run_check",
                [param("n", INT)],
                INT,
                [
                    letBind("orig", { kind: "array", id: uid("arr"), elements: [lit(11), lit(22), lit(33)] }, INT_ARR),
                    letBind("res", call("filter_push", lit(0), id("n"), id("orig")), INT_ARR),
                    // Verify orig is STILL [11, 22, 33] (length 3, sum 66) AND res has expected length & tail
                    letBind("origOk", bin(
                        "and",
                        bin("==", call("array_length", id("orig")), lit(3)),
                        bin("==", bin("+", call("array_get", id("orig"), lit(0)), call("array_get", id("orig"), lit(2))), lit(44)),
                    ), BOOL),
                    iff(
                        id("origOk"),
                        [call("array_length", id("res"))],
                        [lit(-999)],
                    ),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("run_check", lit(5000))]),
        ]);

        const { wasm, wat } = await compileStage0(mod);
        expect(wat).toContain("__array_push_cow");

        // Native full 5,000-iteration O(N) heap check (< 200 KB instead of > 50 MB!)
        const nativeState: any = { outputParts: [], instance: null };
        const nativeInst = new WebAssembly.Instance(
            new WebAssembly.Module(wasm as BufferSource),
            createHostImports(nativeState),
        );
        nativeState.instance = nativeInst;
        const h0 = (nativeInst.exports.__get_heap_ptr as () => number)();
        const len5000 = (nativeInst.exports.main as () => number)();
        const h1 = (nativeInst.exports.__get_heap_ptr as () => number)();
        const heapBytes = h1 - h0;

        // 3 initial elements + 2495 pushed even numbers in [10, 5000) = 2498
        expect(len5000).toBe(2498);
        expect(heapBytes).toBeLessThan(200_000);

        // Native + interpreter parity check
        const parity = runBothNativeAndInterpreter(wasm, "run_check", [200]);
        // 3 + 95 even numbers in [10, 200) = 98
        expect(parity.nativeVal).toBe(98);
        expect(parity.interpVal).toBe(98);
    });

    it("emits __array_push_cow for single-use let wrapping conditional and direct COW updates, with O(N) heap and unmutated caller", async () => {
        const mod = mkModule([
            // Pattern (c): let next = if (cond) { array_push(acc, x) } else { acc }; loop(..., next)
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
                            // Read-only use of `next` before self-tail-call is also allowed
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
            ),
            // Pattern (d): let next = array_push(acc, x); loop(..., next)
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

        const { wasm, wat } = await compileStage0(mod);
        expect(wat).toContain("__array_push_cow");

        // Verify both functions achieve O(N) memory at N = 5000
        const nativeState: any = { outputParts: [], instance: null };
        const nativeInst = new WebAssembly.Instance(
            new WebAssembly.Module(wasm as BufferSource),
            createHostImports(nativeState),
        );
        nativeState.instance = nativeInst;

        const c0 = (nativeInst.exports.__get_heap_ptr as () => number)();
        const cLen = (nativeInst.exports.test_let_cond as (n: number) => number)(5000);
        const c1 = (nativeInst.exports.__get_heap_ptr as () => number)();
        // 2 + 2494 even numbers in [12, 5000) = 2496
        expect(cLen).toBe(2496);
        expect(c1 - c0).toBeLessThan(200_000);

        const d0 = (nativeInst.exports.__get_heap_ptr as () => number)();
        const dLen = (nativeInst.exports.test_let_direct as (n: number) => number)(5000);
        const d1 = (nativeInst.exports.__get_heap_ptr as () => number)();
        expect(dLen).toBe(5001);
        expect(d1 - d0).toBeLessThan(200_000);

        // Dual runtime parity (native + interpreter)
        const pCond = runBothNativeAndInterpreter(wasm, "test_let_cond", [120]);
        expect(pCond.nativeVal).toBe(2 + 54);
        const pDirect = runBothNativeAndInterpreter(wasm, "test_let_direct", [120]);
        expect(pDirect.nativeVal).toBe(121);
    });

    it("supports match-branch COW updates, conditional array_set, conditional string_concat / '+', and 64-bit Float array COW", async () => {
        const mod = mkModule([
            // Match-branch COW array_push + passthrough + array_pop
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
                                            body: [call("array_push", id("acc"), bin("*", id("i"), lit(10)))],
                                        },
                                    ],
                                },
                            ),
                        ],
                    ),
                ],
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
                    iff(
                        bin("==", id("origSum"), lit(10)),
                        [call("array_get", id("res"), lit(0))],
                        [lit(-1)],
                    ),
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
                    iff(
                        bin("==", id("orig"), lit("pre:")),
                        [call("string_length", id("res"))],
                        [lit(-1)],
                    ),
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
            fnDef("main", [], INT, [call("test_match", lit(30))]),
        ]);

        const { wasm, wat } = await compileStage0(mod);
        expect(wat).toContain("__array_push_cow");
        expect(wat).toContain("__array_set_cow");
        expect(wat).toContain("__string_concat_cow");
        expect(wat).toContain("__array_push_f64_cow");

        // Dual runtime parity for all four
        const mRes = runBothNativeAndInterpreter(wasm, "test_match", [90]);
        expect(mRes.nativeVal).toBe(1 + 60); // 2/3 of 90 push

        const sRes = runBothNativeAndInterpreter(wasm, "test_cond_set", [20]);
        // Last i < 20 with i % 4 == 0 is 16
        expect(sRes.nativeVal).toBe(16);

        const strRes = runBothNativeAndInterpreter(wasm, "test_cond_str", [100]);
        // "pre:" (4) + 45 evens in [10, 100) * 2 ("ab") + 10 multiples of 10 ending in 9 * 1 ("!") = 4 + 90 + 10 = 104
        expect(strRes.nativeVal).toBe(104);

        const fRes = runBothNativeAndInterpreter(wasm, "test_cond_f64", [50]);
        expect(fRes.nativeVal).toBe(1 + 45);

        // O(N) heap verification on string concat loop at N = 4000
        const nativeState: any = { outputParts: [], instance: null };
        const nativeInst = new WebAssembly.Instance(
            new WebAssembly.Module(wasm as BufferSource),
            createHostImports(nativeState),
        );
        nativeState.instance = nativeInst;
        const sh0 = (nativeInst.exports.__get_heap_ptr as () => number)();
        const slen = (nativeInst.exports.test_cond_str as (n: number) => number)(4000);
        const sh1 = (nativeInst.exports.__get_heap_ptr as () => number)();
        expect(slen).toBe(4 + 1995 * 2 + 400);
        expect(sh1 - sh0).toBeLessThan(200_000);
    });

    it("allows pure read-only recursive user helpers on acc while rejecting escaping, impure, and aliased-let patterns", async () => {
        const mod = mkModule([
            {
                kind: "record",
                id: uid("rec"),
                name: "ArrBox",
                fields: [{ kind: "field", id: uid("fld"), name: "items", type: INT_ARR }],
            },
            // Pure recursive scalar-returning read-only helper: find_idx(acc, target, i) -> Int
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
            // TCO dedup/update loop calling find_idx(acc, ...) before conditional COW push/set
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
            ),
            // Escaping helper 1: returns acc directly (non-scalar return type)
            fnDef("escape_ret", [param("acc", INT_ARR)], INT_ARR, [id("acc")]),
            fnDef(
                "loop_with_escape_ret",
                [param("i", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin("<=", id("i"), lit(0)),
                        [id("acc")],
                        [
                            letBind("dup", call("escape_ret", id("acc")), INT_ARR),
                            letBind("k", call("array_length", id("dup")), INT),
                            call("loop_with_escape_ret", bin("-", id("i"), lit(1)), call("array_push", id("acc"), id("k"))),
                        ],
                    ),
                ],
            ),
            // Escaping helper 2: stores acc in a record (even though return type is Int!)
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
                "loop_with_escape_record",
                [param("i", INT), param("acc", INT_ARR)],
                INT_ARR,
                [
                    iff(
                        bin("<=", id("i"), lit(0)),
                        [id("acc")],
                        [
                            letBind("k", call("escape_record", id("acc")), INT),
                            call("loop_with_escape_record", bin("-", id("i"), lit(1)), call("array_push", id("acc"), id("k"))),
                        ],
                    ),
                ],
            ),
            // Unsafe let pattern: reads old `acc` AFTER `let next = array_push(acc, i)`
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
            ),
            // Unsafe let pattern: aliases `next` into another local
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
            fnDef("main", [], INT, [call("test_upsert", lit(30))]),
        ]);

        const { wasm, wat, module: checkedMod, typeInfo } = await compileStage0(mod);
        const ir = lowerModule(checkedMod, typeInfo);
        const byName = new Map(ir.functions.map(f => [f.name, f]));

        // Read-only user helper classification
        expect(isUserFnParamReadOnly("find_idx", 0, ir.functions)).toBe(true);
        expect(isUserFnParamReadOnly("escape_ret", 0, ir.functions)).toBe(false);
        expect(isUserFnParamReadOnly("escape_record", 0, ir.functions)).toBe(false);

        // Ownership analysis verdicts
        expect(findUniqueTcoParams(byName.get("upsert_loop")!, ir.functions).has(2)).toBe(true);
        expect(findUniqueTcoParams(byName.get("loop_with_escape_ret")!, ir.functions).has(1)).toBe(false);
        expect(findUniqueTcoParams(byName.get("loop_with_escape_record")!, ir.functions).has(1)).toBe(false);
        expect(findUniqueTcoParams(byName.get("loop_reads_dead_acc")!, ir.functions).has(1)).toBe(false);
        expect(findUniqueTcoParams(byName.get("loop_aliases_next")!, ir.functions).has(1)).toBe(false);

        // WAT emits both COW helpers for upsert_loop
        expect(wat).toContain("__array_push_cow");
        expect(wat).toContain("__array_set_cow");

        // Dual-runtime parity and immutability of caller's [500]
        const res = runBothNativeAndInterpreter(wasm, "test_upsert", [25]);
        // orig=[500]; keys 0..9 pushed once, then keys 0..9 updated in-place to 100..109, then keys 0..4 pushed again
        expect(res.nativeVal).toBe(1 + 10 + 5);
    });
});

// =============================================================================
// Task 2: p20-5 Default maxMemoryPages = 4096 (256 MiB)
// =============================================================================

describe("p20-5: Default maxMemoryPages = 4096 (256 MiB)", () => {
    it("exports DEFAULT_MAX_MEMORY_PAGES = 4096 and normalizes defaults/clamps consistently", () => {
        expect(DEFAULT_MAX_MEMORY_PAGES).toBe(4096);
        expect(normalizeMaxMemoryPages()).toBe(4096);
        expect(normalizeMaxMemoryPages(undefined)).toBe(4096);
        expect(normalizeMaxMemoryPages(0)).toBe(4096);
        expect(normalizeMaxMemoryPages(-5)).toBe(4096);
        expect(normalizeMaxMemoryPages(Number.NaN)).toBe(4096);
        expect(normalizeMaxMemoryPages(Number.POSITIVE_INFINITY)).toBe(4096);
        expect(normalizeMaxMemoryPages(256)).toBe(256);
        expect(normalizeMaxMemoryPages(32768)).toBe(32768);
        expect(normalizeMaxMemoryPages(100_000)).toBe(65536);
    });

    it("encodes default 4096 max pages in Stage 0 while honoring explicit 256 and 32768", async () => {
        const mod = mkModule([fnDef("main", [], INT, [lit(7)])]);

        const defComp = await compileStage0(mod);
        const defLimits = parseMemoryLimits(defComp.wasm);
        expect(defLimits.initial).toBe(1);
        expect(defLimits.max).toBe(4096);

        const smallComp = await compileStage0(mod, { maxMemoryPages: 256 });
        const smallLimits = parseMemoryLimits(smallComp.wasm);
        expect(smallLimits.initial).toBe(1);
        expect(smallLimits.max).toBe(256);

        const largeComp = await compileStage0(mod, { maxMemoryPages: 32768 });
        const largeLimits = parseMemoryLimits(largeComp.wasm);
        expect(largeLimits.initial).toBe(1);
        expect(largeLimits.max).toBe(32768);

        // Both native WASM and interpreter run the default 4096-page binary cleanly
        const dual = runBothNativeAndInterpreter(defComp.wasm, "main");
        expect(dual.nativeVal).toBe(7);
    });
});

// =============================================================================
// Task 3: Pre-Existing Stage 0 Shadowed-Builtin Dispatch Fix
// =============================================================================

describe("Stage 0 shadowed-builtin dispatch (user fn & local lambda)", () => {
    it("dispatches to a user top-level function named string_concat even when String '+' also uses builtin string_concat", async () => {
        const mod = mkModule([
            // User function shadowing builtin `string_concat` with completely different signature (Int, Int) -> Int
            fnDef(
                "string_concat",
                [param("a", INT), param("b", INT)],
                INT,
                [bin("+", bin("*", id("a"), lit(100)), id("b"))],
                { export: true },
            ),
            fnDef(
                "main",
                [],
                INT,
                [
                    // Also use String '+' in the same module so builtin `string_concat` MUST coexist in WASM!
                    letBind("greeting", bin("+", lit("hello "), lit("world")), STR),
                    letBind("userRes", call("string_concat", lit(3), lit(4)), INT),
                    bin("+", id("userRes"), call("string_length", id("greeting"))),
                ],
            ),
        ]);

        const { wasm } = await compileStage0(mod);
        // 3 * 100 + 4 = 304; "hello world".length = 11; total = 315
        const mainRes = runBothNativeAndInterpreter(wasm, "main");
        expect(mainRes.nativeVal).toBe(315);

        // Direct export call to shadowed user function `string_concat`
        const directRes = runBothNativeAndInterpreter(wasm, "string_concat", [7, 8]);
        expect(directRes.nativeVal).toBe(708);
    });

    it("dispatches to a local lambda named string_concat (both direct and captured in a nested lambda)", async () => {
        const INT_BIN_FN: TypeExpr = {
            kind: "fn_type",
            params: [INT, INT],
            effects: ["pure"],
            returnType: INT,
        };
        const INT_UNARY_FN: TypeExpr = {
            kind: "fn_type",
            params: [INT],
            effects: ["pure"],
            returnType: INT,
        };
        const mod = mkModule([
            fnDef(
                "test_local_shadow",
                [param("x", INT), param("y", INT)],
                INT,
                [
                    letBind(
                        "string_concat",
                        {
                            kind: "lambda",
                            id: uid("lam"),
                            params: [param("a", INT), param("b", INT)],
                            body: [bin("+", bin("*", id("a"), lit(10)), id("b"))],
                        },
                        INT_BIN_FN,
                    ),
                    // Nested lambda capturing the local shadowing `string_concat`
                    letBind(
                        "captured",
                        {
                            kind: "lambda",
                            id: uid("lam"),
                            params: [param("z", INT)],
                            body: [call("string_concat", id("z"), lit(9))],
                        },
                        INT_UNARY_FN,
                    ),
                    // Also use String '+' in the same function
                    letBind("s", bin("+", lit("ab"), lit("cd")), STR),
                    bin(
                        "+",
                        bin("+", call("string_concat", id("x"), id("y")), call("captured", lit(2))),
                        call("string_length", id("s")),
                    ),
                ],
                { export: true },
            ),
            fnDef("main", [], INT, [call("test_local_shadow", lit(7), lit(5))]),
        ]);

        const { wasm } = await compileStage0(mod);
        // string_concat(7, 5) = 75, captured(2) = 29, "abcd".length = 4 => 108
        const res = runBothNativeAndInterpreter(wasm, "main");
        expect(res.nativeVal).toBe(108);
    });
});

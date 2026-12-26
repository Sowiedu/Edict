// =============================================================================
// Round 20-2: N-ary string_concat Fusion, Tiny Leaf Pure-Helper Inlining,
// and Z3 / Tier-1 Bounds-Check Erasure for string_byte_at
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { StringTable } from "../../src/codegen/string-table.js";
import { FunctionContext, type CompilationContext } from "../../src/codegen/types.js";
import { compileIRCall } from "../../src/codegen/compile-ir-calls.js";
import { runDirect, runDebug } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { lowerModule } from "../../src/ir/lower.js";
import { optimize } from "../../src/ir/optimize.js";
import type { IRCall } from "../../src/ir/types.js";
import {
    analyzeProvenSafeChecks,
    collectProvenSafeNodes,
} from "../../src/contracts/proven-safe.js";
import {
    createParamVariables,
    translateExpr,
    type TranslationContext,
} from "../../src/contracts/translate.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type { EdictModule, Expression, FunctionDef, TypeExpr } from "../../src/ast/types.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TString: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };

let idSeq = 0;
const nid = (p: string): string => `${p}_${++idSeq}`;
const lit = (value: number | boolean | string, type?: TypeExpr): Expression =>
    type ? { kind: "literal", id: nid("lit"), value, type } : { kind: "literal", id: nid("lit"), value };
const id = (name: string): Expression => ({ kind: "ident", id: nid("id"), name });
const bin = (op: any, left: Expression, right: Expression): Expression =>
    ({ kind: "binop", id: nid("bin"), op, left, right });
const call = (fn: string, args: Expression[], customId?: string): Expression =>
    ({ kind: "call", id: customId ?? nid("call"), fn: id(fn), args });
const let_ = (name: string, value: Expression, type?: TypeExpr): Expression =>
    type ? { kind: "let", id: nid("let"), name, type, value } : { kind: "let", id: nid("let"), name, value };
const if_ = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression =>
    ({ kind: "if", id: nid("if"), condition, then: thenBranch, else: elseBranch });

function makeMod(definitions: FunctionDef[], name = "round20_test"): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name,
        imports: [],
        definitions,
    };
}

async function checkAndCompileTs(
    mod: EdictModule,
    opts?: { debugMode?: boolean; proven?: boolean; emitWat?: boolean },
) {
    const ck = await check(mod);
    if (!ck.ok) throw new Error(`check failed: ${JSON.stringify(ck.errors)}`);
    const proven = opts?.proven ? analyzeProvenSafeChecks(ck.module) : undefined;
    const res = compile(ck.module, {
        typeInfo: ck.typeInfo,
        backend: "typescript",
        debugMode: opts?.debugMode,
        emitWat: opts?.emitWat ?? true,
        ...(proven ? { provenSafeNodes: collectProvenSafeNodes(proven) } : {}),
    });
    if (!res.ok) throw new Error(`compile failed: ${JSON.stringify(res.errors)}`);
    return { wasm: res.wasm, wat: res.wat ?? "", typeInfo: ck.typeInfo, module: ck.module, proven };
}

/** Extract a single `(func $name ...)` block from emitted WAT. */
function extractWatFunc(wat: string, fnName: string): string {
    const marker = `(func $${fnName} `;
    const start = wat.indexOf(marker);
    if (start === -1) return "";
    let depth = 0;
    for (let i = start; i < wat.length; i++) {
        const ch = wat[i];
        if (ch === "(") depth++;
        else if (ch === ")") {
            depth--;
            if (depth === 0) return wat.slice(start, i + 1);
        }
    }
    return wat.slice(start);
}

/** Count occurrences of a substring in text. */
function countMatches(haystack: string, needle: string): number {
    let count = 0;
    let pos = 0;
    while ((pos = haystack.indexOf(needle, pos)) !== -1) {
        count++;
        pos += needle.length;
    }
    return count;
}

/** Decode an Edict length-prefixed UTF-8 string from WASM linear memory. */
function readWasmString(memory: WebAssembly.Memory, ptr: number): string {
    const view = new DataView(memory.buffer);
    const len = view.getInt32(ptr, true);
    const bytes = new Uint8Array(memory.buffer, ptr + 4, len);
    return new TextDecoder().decode(bytes);
}

/** Write an Edict length-prefixed UTF-8 string into WASM linear memory via __alloc. */
function writeWasmString(
    memory: WebAssembly.Memory,
    alloc: (size: number) => number,
    str: string,
): number {
    const encoded = new TextEncoder().encode(str);
    const ptr = alloc(4 + encoded.length);
    new DataView(memory.buffer).setInt32(ptr, encoded.length, true);
    new Uint8Array(memory.buffer, ptr + 4, encoded.length).set(encoded);
    return ptr;
}

// =============================================================================
// 1. N-ary string_concat / `+` Chain Fusion (p19-2b)
// =============================================================================

describe("N-ary string_concat / + chain fusion", () => {
    it("fuses 3-part, 8-part, and 14-part chains (binop + and string_concat) to 1 __alloc and 0 string_concat calls", async () => {
        // 3-part right-nested string_concat
        const fn3: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "concat3", export: true,
            params: [
                { kind: "param", id: nid("p"), name: "a", type: TString },
                { kind: "param", id: nid("p"), name: "b", type: TString },
            ],
            effects: ["pure"], returnType: TString, contracts: [],
            body: [
                call("string_concat", [
                    id("a"),
                    call("string_concat", [lit("::"), id("b")]),
                ]),
            ],
        };

        // 8-part balanced tree mixing `+`, `string_concat`, empty literals, and adjacent literals
        const fn8: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "concat8", export: true,
            params: [
                { kind: "param", id: nid("p"), name: "a", type: TString },
                { kind: "param", id: nid("p"), name: "b", type: TString },
                { kind: "param", id: nid("p"), name: "c", type: TString },
                { kind: "param", id: nid("p"), name: "d", type: TString },
            ],
            effects: ["pure"], returnType: TString, contracts: [],
            body: [
                call("string_concat", [
                    bin("+", bin("+", id("a"), lit("")), bin("+", lit("["), lit("UTF8:"))),
                    bin("+", bin("+", id("b"), lit("]")), call("string_concat", [id("c"), bin("+", lit("—"), id("d"))])),
                ]),
            ],
        };

        // 14-part chain (13 binary concats) mixing dynamic params, literals, UTF-8, and empty strings
        const parts14: Expression[] = [
            lit("hdr{"), id("s0"), lit("|"), id("s1"), lit("|"), id("s2"),
            lit("→"), id("s3"), lit(""), lit("/"), id("s4"), lit("#"), id("s5"), lit("}"),
        ];
        const chain14 = parts14.reduce((acc, p, i) =>
            i % 2 === 0 ? bin("+", acc, p) : call("string_concat", [acc, p]),
        );

        const fn14: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "concat14", export: true,
            params: [
                { kind: "param", id: nid("p"), name: "s0", type: TString },
                { kind: "param", id: nid("p"), name: "s1", type: TString },
                { kind: "param", id: nid("p"), name: "s2", type: TString },
                { kind: "param", id: nid("p"), name: "s3", type: TString },
                { kind: "param", id: nid("p"), name: "s4", type: TString },
                { kind: "param", id: nid("p"), name: "s5", type: TString },
            ],
            effects: ["pure"], returnType: TString, contracts: [],
            body: [chain14],
        };

        const mod = makeMod([fn3, fn8, fn14]);
        const { wasm, wat } = await checkAndCompileTs(mod);

        // Verify WAT for all 3 functions: exactly 1 __alloc, 0 string_concat calls, memory.copy used
        for (const fnName of ["concat3", "concat8", "concat14"]) {
            const fnWat = extractWatFunc(wat, fnName);
            expect(countMatches(fnWat, "call $__alloc")).toBe(1);
            expect(fnWat).not.toContain("call $string_concat");
            expect(fnWat).not.toContain("call $__string_concat_cow");
            expect(fnWat).toContain("memory.copy");
        }
        // Entire module tree-shook string_concat & __string_concat_cow helpers!
        expect(wat).not.toContain("(func $string_concat ");
        expect(wat).not.toContain("(func $__string_concat_cow ");

        // Execute in native V8 WASM
        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const mem = inst.exports.memory as WebAssembly.Memory;
        const alloc = inst.exports.__alloc as (n: number) => number;
        const concat3 = inst.exports.concat3 as (a: number, b: number) => number;
        const concat8 = inst.exports.concat8 as (a: number, b: number, c: number, d: number) => number;
        const concat14 = inst.exports.concat14 as (
            s0: number, s1: number, s2: number, s3: number, s4: number, s5: number,
        ) => number;

        const w = (s: string) => writeWasmString(mem, alloc, s);
        expect(readWasmString(mem, concat3(w("alpha"), w("beta")))).toBe("alpha::beta");
        expect(readWasmString(mem, concat3(w(""), w("")))).toBe("::");
        expect(readWasmString(mem, concat8(w("α"), w("βγ"), w(""), w("🚀")))).toBe("α[UTF8:βγ]—🚀");
        expect(
            readWasmString(mem, concat14(w("one"), w(""), w("café"), w("四"), w("five"), w("🎯"))),
        ).toBe("hdr{one||café→四/five#🎯}");

        // Execute in WASM interpreter for full parity
        const interp = wasmInstantiate(wasm);
        const iMem = interp.instance.exports.memory as WebAssembly.Memory;
        const iAlloc = interp.instance.exports.__alloc as (n: number) => number;
        const iConcat14 = interp.instance.exports.concat14 as (
            s0: number, s1: number, s2: number, s3: number, s4: number, s5: number,
        ) => number;
        const iw = (s: string) => writeWasmString(iMem, iAlloc, s);
        expect(
            readWasmString(iMem, iConcat14(iw("one"), iw(""), iw("café"), iw("四"), iw("five"), iw("🎯"))),
        ).toBe("hdr{one||café→四/five#🎯}");
    });

    it("preserves exact left-to-right evaluation order on side-effecting operands", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: nid("mod"),
            name: "concat_order_test",
            imports: [],
            definitions: [
                {
                    kind: "fn", id: nid("fn"), name: "emit",
                    params: [{ kind: "param", id: nid("p"), name: "s", type: TString }],
                    effects: ["io"], returnType: TString, contracts: [],
                    body: [call("print", [id("s")]), id("s")],
                },
                {
                    kind: "fn", id: nid("fn"), name: "main",
                    params: [], effects: ["io"], returnType: TInt, contracts: [],
                    body: [
                        // Right-nested tree whose leaves must still evaluate A, B, C, D in order
                        let_("out", call("string_concat", [
                            call("emit", [lit("A")]),
                            call("string_concat", [
                                call("emit", [lit("B")]),
                                bin("+", call("emit", [lit("C")]), call("emit", [lit("D")])),
                            ]),
                        ]), TString),
                        call("print", [lit("|")]),
                        call("print", [id("out")]),
                        lit(0),
                    ],
                },
            ],
        };

        const { wasm, wat } = await checkAndCompileTs(mod);
        const mainWat = extractWatFunc(wat, "main");
        expect(countMatches(mainWat, "call $__alloc")).toBe(1);
        expect(mainWat).not.toContain("call $string_concat");

        const res = await runDirect(wasm, "main");
        expect(res.exitCode).toBe(0);
        expect(res.output).toBe("ABCD|ABCD");
    });

    it("does NOT fuse when string_concat is shadowed by a user function", async () => {
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "string_concat",
                params: [
                    { kind: "param", id: nid("p"), name: "a", type: TString },
                    { kind: "param", id: nid("p"), name: "b", type: TString },
                ],
                effects: ["pure"], returnType: TString, contracts: [],
                body: [id("a")],
            },
            {
                kind: "fn", id: nid("fn"), name: "main",
                params: [], effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    let_("r", call("string_concat", [
                        call("string_concat", [lit("first"), lit("second")]),
                        lit("third"),
                    ]), TString),
                    call("string_length", [id("r")]),
                ],
            },
        ]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        if (!ck.ok) return;
        const opt = optimize(lowerModule(ck.module, ck.typeInfo), { disableInlining: true });
        const mainFn = opt.functions.find(f => f.name === "main")!;
        const letExpr = mainFn.body[0]!;
        expect(letExpr.kind).toBe("ir_let");
        if (letExpr.kind === "ir_let") {
            expect(letExpr.value.kind).toBe("ir_call");
            if (letExpr.value.kind === "ir_call" && letExpr.value.fn.kind === "ir_ident") {
                expect(letExpr.value.fn.name).toBe("string_concat");
            }
        }
    });

    it("preserves O(1) TCO COW string accumulator while fusing inner 3-part suffix", async () => {
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "buildCsv", export: true,
                params: [
                    { kind: "param", id: nid("p"), name: "acc", type: TString },
                    { kind: "param", id: nid("p"), name: "item", type: TString },
                    { kind: "param", id: nid("p"), name: "n", type: TInt },
                ],
                effects: ["pure"], returnType: TString, contracts: [],
                body: [
                    if_(
                        bin("<=", id("n"), lit(0)),
                        [id("acc")],
                        [
                            call("buildCsv", [
                                bin("+", id("acc"), bin("+", bin("+", lit("["), id("item")), lit("]"))),
                                id("item"),
                                bin("-", id("n"), lit(1)),
                            ]),
                        ],
                    ),
                ],
            },
        ]);

        const { wasm, wat } = await checkAndCompileTs(mod);
        const fnWat = extractWatFunc(wat, "buildCsv");
        // Outer accumulator still uses __string_concat_cow; inner 3-part `[` + item + `]` fused!
        expect(fnWat).toContain("call $__string_concat_cow");
        expect(fnWat).not.toContain("call $string_concat");

        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const mem = inst.exports.memory as WebAssembly.Memory;
        const alloc = inst.exports.__alloc as (n: number) => number;
        const buildCsv = inst.exports.buildCsv as (acc: number, item: number, n: number) => number;
        const resPtr = buildCsv(writeWasmString(mem, alloc, ""), writeWasmString(mem, alloc, "ok"), 4);
        expect(readWasmString(mem, resPtr)).toBe("[ok][ok][ok][ok]");
    });

    it("delivers large speedup and 14x fewer allocations on a 14-part concat benchmark", async () => {
        // Fused 14-part expression
        const parts14: Expression[] = [
            lit("k0="), id("a"), lit(";k1="), id("b"), lit(";k2="), id("c"),
            lit(";k3="), id("d"), lit(";k4="), id("e"), lit(";k5="), id("f"),
            lit(";k6="), id("g"),
        ];
        const fusedExpr = parts14.reduce((acc, p) => bin("+", acc, p));

        // Unfused baseline: force 13 separate 2-way string_concat calls via sequential let bindings
        const unfusedBody: Expression[] = [
            let_("t0", call("string_concat", [lit("k0="), id("a")]), TString),
            let_("t1", call("string_concat", [id("t0"), lit(";k1=")]), TString),
            let_("t2", call("string_concat", [id("t1"), id("b")]), TString),
            let_("t3", call("string_concat", [id("t2"), lit(";k2=")]), TString),
            let_("t4", call("string_concat", [id("t3"), id("c")]), TString),
            let_("t5", call("string_concat", [id("t4"), lit(";k3=")]), TString),
            let_("t6", call("string_concat", [id("t5"), id("d")]), TString),
            let_("t7", call("string_concat", [id("t6"), lit(";k4=")]), TString),
            let_("t8", call("string_concat", [id("t7"), id("e")]), TString),
            let_("t9", call("string_concat", [id("t8"), lit(";k5=")]), TString),
            let_("t10", call("string_concat", [id("t9"), id("f")]), TString),
            let_("t11", call("string_concat", [id("t10"), lit(";k6=")]), TString),
            call("string_concat", [id("t11"), id("g")]),
        ];

        const makeParams = () => ["a", "b", "c", "d", "e", "f", "g"].map(name => ({
            kind: "param" as const, id: nid("p"), name, type: TString,
        }));
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "fused14", export: true,
                params: makeParams(), effects: ["pure"], returnType: TString, contracts: [],
                body: [fusedExpr],
            },
            {
                kind: "fn", id: nid("fn"), name: "unfused14", export: true,
                params: makeParams(), effects: ["pure"], returnType: TString, contracts: [],
                body: unfusedBody,
            },
        ]);

        const { wasm, wat } = await checkAndCompileTs(mod);
        const fusedWat = extractWatFunc(wat, "fused14");
        const unfusedWat = extractWatFunc(wat, "unfused14");
        expect(countMatches(fusedWat, "call $__alloc")).toBe(1);
        expect(countMatches(fusedWat, "call $string_concat")).toBe(0);
        expect(countMatches(unfusedWat, "call $string_concat")).toBe(13);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const mem = inst.exports.memory as WebAssembly.Memory;
        const alloc = inst.exports.__alloc as (n: number) => number;
        const getHeap = inst.exports.__get_heap_ptr as () => number;
        const setHeap = inst.exports.__set_heap_ptr as (p: number) => void;
        const fused14 = inst.exports.fused14 as (...args: number[]) => number;
        const unfused14 = inst.exports.unfused14 as (...args: number[]) => number;

        const args = ["alpha01", "bravo02", "charlie03", "delta04", "echo05", "foxtrot06", "golf07"].map(
            s => writeWasmString(mem, alloc, s),
        );
        const baseHeap = getHeap();

        // Parity + heap bytes allocated per call
        const fPtr = fused14(...args);
        const fusedBytes = getHeap() - baseHeap;
        const fStr = readWasmString(mem, fPtr);
        setHeap(baseHeap);

        const uPtr = unfused14(...args);
        const unfusedBytes = getHeap() - baseHeap;
        const uStr = readWasmString(mem, uPtr);
        setHeap(baseHeap);

        expect(fStr).toBe(uStr);
        expect(fusedBytes).toBeLessThan(unfusedBytes / 4);

        // Benchmark: 50,000 iterations each (avoid JS ...spread overhead inside the tight loop)
        const ITERS = 50_000;
        const [a0, a1, a2, a3, a4, a5, a6] = args as [number, number, number, number, number, number, number];
        for (let i = 0; i < 1000; i++) {
            fused14(a0, a1, a2, a3, a4, a5, a6);
            setHeap(baseHeap);
            unfused14(a0, a1, a2, a3, a4, a5, a6);
            setHeap(baseHeap);
        }

        let fusedMs = Number.POSITIVE_INFINITY;
        let unfusedMs = Number.POSITIVE_INFINITY;
        const ROUNDS = 5;
        const BATCH_ITERS = Math.max(1000, Math.floor(ITERS / ROUNDS));
        for (let b = 0; b < ROUNDS; b++) {
            const t0 = performance.now();
            for (let i = 0; i < BATCH_ITERS; i++) {
                fused14(a0, a1, a2, a3, a4, a5, a6);
                setHeap(baseHeap);
            }
            fusedMs = Math.min(fusedMs, (performance.now() - t0) * ROUNDS);

            const t1 = performance.now();
            for (let i = 0; i < BATCH_ITERS; i++) {
                unfused14(a0, a1, a2, a3, a4, a5, a6);
                setHeap(baseHeap);
            }
            unfusedMs = Math.min(unfusedMs, (performance.now() - t1) * ROUNDS);
        }

        console.log(
            `[p19-2b benchmark] 14-part concat (${ITERS} iters): fused=${fusedMs.toFixed(2)}ms (${fusedBytes}B/call) vs unfused=${unfusedMs.toFixed(2)}ms (${unfusedBytes}B/call), speedup=${(unfusedMs / Math.max(fusedMs, 0.001)).toFixed(2)}x`,
        );
        expect(fusedMs).toBeLessThan(unfusedMs);
    });
});

// =============================================================================
// 2. Tiny Non-Recursive Leaf Pure-Helper Inlining (p19-3b)
// =============================================================================

describe("Tiny non-recursive leaf pure-helper inlining", () => {
    it("inlines byte-classification helper (b used 4 times) with zero calls in TCO loop and single arg evaluation", async () => {
        // Exactly 15 IR expression nodes: (b >= 48 and b <= 57) or (b >= 97 and b <= 122)
        const isAlnumFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "is_ascii_alnum",
            params: [{ kind: "param", id: nid("p"), name: "b", type: TInt }],
            effects: ["pure"], returnType: TBool, contracts: [],
            body: [
                bin("or",
                    bin("and", bin(">=", id("b"), lit(48)), bin("<=", id("b"), lit(57))),
                    bin("and", bin(">=", id("b"), lit(97)), bin("<=", id("b"), lit(122))),
                ),
            ],
        };

        // Tight TCO loop calling is_ascii_alnum on every byte of a Bytes buffer
        const scanLoopFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "countAlnum", export: true,
            params: [
                { kind: "param", id: nid("p"), name: "buf", type: TBytes },
                { kind: "param", id: nid("p"), name: "i", type: TInt },
                { kind: "param", id: nid("p"), name: "n", type: TInt },
                { kind: "param", id: nid("p"), name: "acc", type: TInt },
            ],
            effects: ["pure"], returnType: TInt,
            contracts: [
                { kind: "pre", id: nid("pre"), condition: bin(">=", id("i"), lit(0)) },
                { kind: "pre", id: nid("pre"), condition: bin("<=", id("n"), call("bytes_length", [id("buf")])) },
            ],
            body: [
                if_(
                    bin(">=", id("i"), id("n")),
                    [id("acc")],
                    [
                        let_("b", call("bytes_byte_at", [id("buf"), id("i")]), TInt),
                        let_("nextAcc", if_(call("is_ascii_alnum", [id("b")]), [bin("+", id("acc"), lit(1))], [id("acc")]), TInt),
                        call("countAlnum", [id("buf"), bin("+", id("i"), lit(1)), id("n"), id("nextAcc")]),
                    ],
                ),
            ],
        };

        // Also test non-trivial expression passed to is_ascii_alnum(bytes_byte_at(buf, i)):
        // the arg expression must be evaluated ONCE (not 4 times!)
        const singleEvalFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "checkDirectArg", export: true,
            params: [
                { kind: "param", id: nid("p"), name: "buf", type: TBytes },
                { kind: "param", id: nid("p"), name: "i", type: TInt },
            ],
            effects: ["pure"], returnType: TBool, contracts: [],
            body: [
                call("is_ascii_alnum", [call("bytes_byte_at", [id("buf"), id("i")])]),
            ],
        };

        const mainFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "main",
            params: [], effects: ["pure"], returnType: TInt, contracts: [],
            body: [
                let_("buf", call("string_to_bytes", [lit("abc-123_xyz!")]), TBytes),
                call("countAlnum", [id("buf"), lit(0), call("bytes_length", [id("buf")]), lit(0)]),
            ],
        };

        const mod = makeMod([isAlnumFn, scanLoopFn, singleEvalFn, mainFn]);
        const { wasm, wat } = await checkAndCompileTs(mod, { proven: true });

        // Tight TCO loop has ZERO WASM `call` instructions!
        const loopWat = extractWatFunc(wat, "countAlnum");
        expect(loopWat).toContain("loop $__tco_loop");
        expect(loopWat).not.toContain("call ");

        // Non-trivial arg to is_ascii_alnum(bytes_byte_at(buf, i)) is evaluated ONCE (not 4x!)
        const directWat = extractWatFunc(wat, "checkDirectArg");
        expect(directWat).not.toContain("call $is_ascii_alnum");
        expect(countMatches(directWat, "call $bytes_byte_at")).toBe(1);

        // Native V8 and interpreter parity: "abc-123_xyz!" has 9 lowercase/digit chars
        const nativeRes = await runDirect(wasm, "main");
        expect(nativeRes.exitCode).toBe(0);
        expect(nativeRes.returnValue).toBe(9);

        const interp = wasmInstantiate(wasm);
        expect((interp.instance.exports.main as () => number)()).toBe(9);
    });

    it("evaluates impure call argument to pure leaf helper exactly once in left-to-right order", async () => {
        const isDigitFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "is_digit",
            params: [{ kind: "param", id: nid("p"), name: "b", type: TInt }],
            effects: ["pure"], returnType: TBool, contracts: [],
            body: [bin("and", bin(">=", id("b"), lit(48)), bin("<=", id("b"), lit(57)))],
        };
        const traceByteFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "traceByte",
            params: [{ kind: "param", id: nid("p"), name: "v", type: TInt }],
            effects: ["io"], returnType: TInt, contracts: [],
            body: [call("print", [lit("X")]), id("v")],
        };
        const mainFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "main",
            params: [], effects: ["io"], returnType: TInt, contracts: [],
            body: [
                if_(call("is_digit", [call("traceByte", [lit(53)])]), [lit(1)], [lit(0)]),
            ],
        };

        const { wasm, wat } = await checkAndCompileTs(makeMod([isDigitFn, traceByteFn, mainFn]));
        const mainWat = extractWatFunc(wat, "main");
        expect(mainWat).not.toContain("call $is_digit");
        expect(countMatches(mainWat, "call $traceByte")).toBe(1);

        const res = await runDirect(wasm, "main");
        expect(res.returnValue).toBe(1);
        expect(res.output).toBe("X"); // Printed ONCE, never twice!
    });

    it("safely alpha-renames internal let bindings across multiple and nested inlined call sites", async () => {
        const helperFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "mix",
            params: [
                { kind: "param", id: nid("p"), name: "x", type: TInt },
                { kind: "param", id: nid("p"), name: "y", type: TInt },
            ],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [
                let_("tmp", bin("+", id("x"), id("y")), TInt),
                let_("tmp", bin("*", id("tmp"), lit(2)), TInt),
                bin("+", id("tmp"), id("x")),
            ],
        };

        const callerFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "caller", export: true,
            params: [
                { kind: "param", id: nid("p"), name: "a", type: TInt },
                { kind: "param", id: nid("p"), name: "b", type: TInt },
            ],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [
                let_("tmp", lit(1000), TInt),
                let_("r1", call("mix", [id("a"), id("b")]), TInt),
                let_("r2", call("mix", [call("mix", [id("b"), id("a")]), bin("+", id("a"), lit(1))]), TInt),
                bin("+", id("tmp"), bin("+", id("r1"), id("r2"))),
            ],
        };

        const { wasm, wat } = await checkAndCompileTs(makeMod([helperFn, callerFn]));
        const callerWat = extractWatFunc(wat, "caller");
        expect(callerWat).not.toContain("call $mix");

        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const caller = inst.exports.caller as (a: number, b: number) => number;
        // mix(x, y) = 2*(x+y) + x
        // a=3, b=5: r1 = mix(3, 5) = 19; inner = mix(5, 3) = 21; r2 = mix(21, 4) = 71; total = 1000 + 19 + 71 = 1090
        expect(caller(3, 5)).toBe(1090);
    });

    it("does NOT inline recursive, impure, oversized (>32 scalar IR nodes), or closure-target helpers, and skips inlining in debugMode", async () => {
        // 1. Recursive function (<= 15 nodes)
        const recFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "countdown",
            params: [{ kind: "param", id: nid("p"), name: "n", type: TInt }],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [if_(bin("<=", id("n"), lit(0)), [lit(0)], [call("countdown", [bin("-", id("n"), lit(1))])])],
        };

        // 2. Impure function (<= 15 nodes)
        const impureFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "logAndDouble",
            params: [{ kind: "param", id: nid("p"), name: "x", type: TInt }],
            effects: ["io"], returnType: TInt, contracts: [],
            body: [call("print", [lit(".")]), bin("*", id("x"), lit(2))],
        };

        // 3. Oversized pure scalar leaf (> 32 IR nodes: 37 IR nodes; evaluates to 5*x + 10 for x=2 -> 20)
        const zeroAtTwo = () => bin("-", id("x"), lit(2));
        const bigFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "bigPure",
            params: [{ kind: "param", id: nid("p"), name: "x", type: TInt }],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [
                bin("+",
                    bin("+",
                        bin("+", bin("+", id("x"), lit(1)), bin("+", id("x"), lit(2))),
                        bin("+", bin("+", id("x"), lit(3)), bin("+", id("x"), lit(4))),
                    ),
                    bin("+",
                        id("x"),
                        bin("+",
                            bin("+", bin("+", zeroAtTwo(), zeroAtTwo()), bin("+", zeroAtTwo(), zeroAtTwo())),
                            zeroAtTwo(),
                        ),
                    ),
                ),
            ],
        };

        // 4. First-class function value / closure target (<= 15 nodes): NOT inlined
        const cbTargetFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "doubleVal",
            params: [{ kind: "param", id: nid("p"), name: "x", type: TInt }],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [bin("*", id("x"), lit(2))],
        };

        const applyFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "applyInt",
            params: [
                {
                    kind: "param", id: nid("p"), name: "f",
                    type: { kind: "fn_type", params: [TInt], effects: ["pure"], returnType: TInt },
                },
                { kind: "param", id: nid("p"), name: "v", type: TInt },
            ],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [{ kind: "call", id: nid("call"), fn: id("f"), args: [id("v")] }],
        };

        // 5. Tiny pure leaf eligible in normal mode, but preserved in debugMode
        const tinyFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "inc",
            params: [{ kind: "param", id: nid("p"), name: "x", type: TInt }],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [bin("+", id("x"), lit(1))],
        };

        const mainFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "main",
            params: [], effects: ["io"], returnType: TInt, contracts: [],
            body: [
                let_("a", call("countdown", [lit(3)]), TInt),
                let_("b", call("logAndDouble", [lit(4)]), TInt),
                let_("c", call("bigPure", [lit(2)]), TInt),
                let_("d", call("inc", [id("c")]), TInt),
                let_("e", call("doubleVal", [lit(5)]), TInt),
                let_("f", call("applyInt", [id("doubleVal"), lit(3)]), TInt),
                bin("+", bin("+", bin("+", id("a"), id("b")), id("d")), bin("+", id("e"), id("f"))),
            ],
        };

        const mod = makeMod([recFn, impureFn, bigFn, cbTargetFn, applyFn, tinyFn, mainFn]);

        // Normal mode: tinyFn IS inlined; recFn, impureFn, bigFn, cbTargetFn are NOT inlined
        const normal = await checkAndCompileTs(mod);
        const mainNormalWat = extractWatFunc(normal.wat, "main");
        expect(mainNormalWat).toContain("call $countdown");
        expect(mainNormalWat).toContain("call $logAndDouble");
        expect(mainNormalWat).toContain("call $bigPure");
        expect(mainNormalWat).toContain("call $doubleVal");
        expect(mainNormalWat).not.toContain("call $inc");

        const normalRes = await runDirect(normal.wasm, "main");
        // a=0, b=8, c=5*2+10=20, d=21, e=10, f=6 -> 45
        expect(normalRes.returnValue).toBe(45);

        // debugMode: tinyFn is NOT inlined so call stack traces include `inc`
        const dbg = await checkAndCompileTs(mod, { debugMode: true });
        const mainDbgWat = extractWatFunc(dbg.wat, "main");
        expect(mainDbgWat).toContain("call $inc");

        const dbgRes = await runDebug(dbg.wasm, "main");
        expect(dbgRes.returnValue).toBe(45);
    });

    it("folds constant calls to inlined leaf helpers and speeds up tight TCO byte-classification loops", async () => {
        const isAlnumFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "is_alnum_small",
            params: [{ kind: "param", id: nid("p"), name: "b", type: TInt }],
            effects: ["pure"], returnType: TBool, contracts: [],
            body: [
                bin("or",
                    bin("and", bin(">=", id("b"), lit(48)), bin("<=", id("b"), lit(57))),
                    bin("and", bin(">=", id("b"), lit(97)), bin("<=", id("b"), lit(122))),
                ),
            ],
        };
        // Oversized (>32 scalar IR nodes: 39 IR nodes) semantically identical helper to benchmark un-inlined call overhead
        const isAlnumBigFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "is_alnum_big",
            params: [{ kind: "param", id: nid("p"), name: "b", type: TInt }],
            effects: ["pure"], returnType: TBool, contracts: [],
            body: [
                bin("or",
                    bin("or",
                        bin("or",
                            bin("or",
                                bin("and", bin(">=", id("b"), lit(48)), bin("<=", id("b"), lit(57))),
                                bin("and", bin(">=", id("b"), lit(97)), bin("<=", id("b"), lit(122))),
                            ),
                            bin("and", bin("==", id("b"), lit(-999)), bin("==", id("b"), lit(-998))),
                        ),
                        bin("and", bin("==", id("b"), lit(-997)), bin("==", id("b"), lit(-996))),
                    ),
                    bin("and", bin("==", id("b"), lit(-995)), bin("==", id("b"), lit(-994))),
                ),
            ],
        };

        const makeScanner = (fnName: string, predName: string): FunctionDef => ({
            kind: "fn", id: nid("fn"), name: fnName, export: true,
            params: [
                { kind: "param", id: nid("p"), name: "buf", type: TBytes },
                { kind: "param", id: nid("p"), name: "i", type: TInt },
                { kind: "param", id: nid("p"), name: "n", type: TInt },
                { kind: "param", id: nid("p"), name: "acc", type: TInt },
            ],
            effects: ["pure"], returnType: TInt,
            contracts: [
                { kind: "pre", id: nid("pre"), condition: bin(">=", id("i"), lit(0)) },
                { kind: "pre", id: nid("pre"), condition: bin("<=", id("n"), call("bytes_length", [id("buf")])) },
            ],
            body: [
                if_(
                    bin(">=", id("i"), id("n")),
                    [id("acc")],
                    [
                        let_("b", call("bytes_byte_at", [id("buf"), id("i")]), TInt),
                        let_("next", if_(call(predName, [id("b")]), [bin("+", id("acc"), lit(1))], [id("acc")]), TInt),
                        call(fnName, [id("buf"), bin("+", id("i"), lit(1)), id("n"), id("next")]),
                    ],
                ),
            ],
        });

        const constFoldFn: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "constFoldCheck", export: true,
            params: [], effects: ["pure"], returnType: TBool, contracts: [],
            body: [call("is_alnum_small", [lit(97)])],
        };

        const mod = makeMod([
            isAlnumFn,
            isAlnumBigFn,
            makeScanner("scanInlined", "is_alnum_small"),
            makeScanner("scanCalled", "is_alnum_big"),
            constFoldFn,
        ]);

        const { wasm, wat, module: checkedMod, typeInfo } = await checkAndCompileTs(mod, { proven: true });

        // Constant call to inlined leaf helper folds all the way to ir_literal(true)
        const optIr = optimize(lowerModule(checkedMod, typeInfo));
        const cfFn = optIr.functions.find(f => f.name === "constFoldCheck")!;
        expect(cfFn.body).toHaveLength(1);
        expect(cfFn.body[0]!.kind).toBe("ir_literal");
        if (cfFn.body[0]!.kind === "ir_literal") {
            expect(cfFn.body[0]!.value).toBe(true);
        }

        // scanInlined has 0 call instructions; scanCalled retains call $is_alnum_big
        expect(extractWatFunc(wat, "scanInlined")).not.toContain("call ");
        expect(extractWatFunc(wat, "scanCalled")).toContain("call $is_alnum_big");

        // Benchmark on 16 KB buffer x 200 scans (= 3.2M bytes classified)
        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const mem = inst.exports.memory as WebAssembly.Memory;
        const alloc = inst.exports.__alloc as (n: number) => number;
        const scanInlined = inst.exports.scanInlined as (buf: number, i: number, n: number, acc: number) => number;
        const scanCalled = inst.exports.scanCalled as (buf: number, i: number, n: number, acc: number) => number;

        const SIZE = 16_384;
        const bufPtr = alloc(4 + SIZE);
        new DataView(mem.buffer).setInt32(bufPtr, SIZE, true);
        const bytesView = new Uint8Array(mem.buffer, bufPtr + 4, SIZE);
        for (let i = 0; i < SIZE; i++) bytesView[i] = 32 + (i % 95);

        const c1 = scanInlined(bufPtr, 0, SIZE, 0);
        const c2 = scanCalled(bufPtr, 0, SIZE, 0);
        expect(c1).toBe(c2);
        expect(c1).toBeGreaterThan(0);

        // Warmup
        for (let r = 0; r < 20; r++) {
            scanInlined(bufPtr, 0, SIZE, 0);
            scanCalled(bufPtr, 0, SIZE, 0);
        }

        const RUNS = 200;
        const BATCH_RUNS = 70;
        let inlinedMs = Number.POSITIVE_INFINITY;
        let calledMs = Number.POSITIVE_INFINITY;
        for (let b = 0; b < 3; b++) {
            const t0 = performance.now();
            for (let r = 0; r < BATCH_RUNS; r++) scanInlined(bufPtr, 0, SIZE, 0);
            inlinedMs = Math.min(inlinedMs, (performance.now() - t0) * (RUNS / BATCH_RUNS));

            const t1 = performance.now();
            for (let r = 0; r < BATCH_RUNS; r++) scanCalled(bufPtr, 0, SIZE, 0);
            calledMs = Math.min(calledMs, (performance.now() - t1) * (RUNS / BATCH_RUNS));
        }

        const isCoverage = Boolean((globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } }).__vitest_worker__?.config?.coverage?.enabled);
        console.log(
            `[p19-3b benchmark] ${(SIZE * RUNS / 1e6).toFixed(2)}M byte classifications: inlined=${inlinedMs.toFixed(2)}ms vs called=${calledMs.toFixed(2)}ms, speedup=${(calledMs / Math.max(inlinedMs, 0.001)).toFixed(2)}x`,
        );
        // Structural proof (0 calls in WAT above) always runs; under --coverage or 2-core CI contention
        // a tight wall-clock ratio can invert on OS scheduling preemption.
        if (!isCoverage && !process.env.CI) {
            expect(inlinedMs).toBeLessThan(calledMs * 1.15);
        }
        expect(inlinedMs).toBeLessThan(500);
    });
});

// =============================================================================
// 3. Z3 / Tier-1 Bounds-Check Erasure & SMT Modeling for string_byte_at (p19-3a)
// =============================================================================

describe("string_byte_at bounds-check erasure (proven-safe.ts, translate.ts, codegen)", () => {
    it("proves in-bounds string_byte_at via string_byte_length, string_length, literals, and concat, and rejects unsafe calls", () => {
        const idIfByteLen = "c_sba_if_bytelen";
        const idIfCharLen = "c_sba_if_charlen";
        const idPreByteLen = "c_sba_pre_bytelen";
        const idPreCharLen = "c_sba_pre_charlen";
        const idLitAscii = "c_sba_lit_ascii";
        const idLitUtf8 = "c_sba_lit_utf8";
        const idConcatSafe = "c_sba_concat_safe";

        const idUnguarded = "c_sba_unguarded";
        const idMissingLower = "c_sba_missing_lower";
        const idOffByOne = "c_sba_off_by_one";
        const idLitOob = "c_sba_lit_oob";
        const idUtf8Oob = "c_sba_utf8_oob";
        const idEmptyOob = "c_sba_empty_oob";
        const idShadowedIdx = "c_sba_shadowed_idx";

        const fnGuards: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "testGuards",
            params: [
                { kind: "param", id: nid("p"), name: "s", type: TString },
                { kind: "param", id: nid("p"), name: "t", type: TString },
                { kind: "param", id: nid("p"), name: "i", type: TInt },
            ],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [
                // Safe: 0 <= i < string_byte_length(s)
                if_(
                    bin("and", bin(">=", id("i"), lit(0)), bin("<", id("i"), call("string_byte_length", [id("s")]))),
                    [call("string_byte_at", [id("s"), id("i")], idIfByteLen)],
                    [lit(-1)],
                ),
                // Safe: 0 <= i < string_length(s) (since string_length(s) <= string_byte_length(s) for all UTF-8)
                if_(
                    bin("and", bin(">=", id("i"), lit(0)), bin("<", id("i"), call("string_length", [id("s")]))),
                    [call("string_byte_at", [id("s"), id("i")], idIfCharLen)],
                    [lit(-1)],
                ),
                // Safe: literal ASCII ("hello" has 5 bytes, idx 4 in bounds)
                call("string_byte_at", [lit("hello"), lit(4)], idLitAscii),
                // Safe: literal UTF-8 ("é" has 2 UTF-8 bytes, idx 1 in bounds)
                call("string_byte_at", [lit("é"), lit(1)], idLitUtf8),
                // Safe: string_concat(s, t) has byte length >= string_byte_length(s)
                let_("joined", call("string_concat", [id("s"), id("t")]), TString),
                if_(
                    bin("and", bin(">=", id("i"), lit(0)), bin("<", id("i"), call("string_byte_length", [id("s")]))),
                    [call("string_byte_at", [id("joined"), id("i")], idConcatSafe)],
                    [lit(-1)],
                ),
                // Unsafe: unguarded
                call("string_byte_at", [id("s"), id("i")], idUnguarded),
                // Unsafe: missing lower bound i >= 0
                if_(
                    bin("<", id("i"), call("string_byte_length", [id("s")])),
                    [call("string_byte_at", [id("s"), id("i")], idMissingLower)],
                    [lit(-1)],
                ),
                // Unsafe: off-by-one i <= string_byte_length(s)
                if_(
                    bin("and", bin(">=", id("i"), lit(0)), bin("<=", id("i"), call("string_byte_length", [id("s")]))),
                    [call("string_byte_at", [id("s"), id("i")], idOffByOne)],
                    [lit(-1)],
                ),
                // Unsafe: literal OOB
                call("string_byte_at", [lit("hello"), lit(5)], idLitOob),
                call("string_byte_at", [lit("é"), lit(2)], idUtf8Oob),
                call("string_byte_at", [lit(""), lit(0)], idEmptyOob),
                // Unsafe: shadowed i breaks guard
                if_(
                    bin("and", bin(">=", id("i"), lit(0)), bin("<", id("i"), call("string_byte_length", [id("s")]))),
                    [
                        let_("i", bin("+", id("i"), lit(1)), TInt),
                        call("string_byte_at", [id("s"), id("i")], idShadowedIdx),
                    ],
                    [lit(-1)],
                ),
                lit(0),
            ],
        };

        const fnPreByteLen: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "preByteLen",
            params: [
                { kind: "param", id: nid("p"), name: "s", type: TString },
                { kind: "param", id: nid("p"), name: "i", type: TInt },
            ],
            effects: ["pure"], returnType: TInt,
            contracts: [
                { kind: "pre", id: nid("pre"), condition: bin(">=", id("i"), lit(0)) },
                { kind: "pre", id: nid("pre"), condition: bin("<", id("i"), call("string_byte_length", [id("s")])) },
            ],
            body: [call("string_byte_at", [id("s"), id("i")], idPreByteLen)],
        };

        const fnPreCharLen: FunctionDef = {
            kind: "fn", id: nid("fn"), name: "preCharLen",
            params: [
                { kind: "param", id: nid("p"), name: "s", type: TString },
                { kind: "param", id: nid("p"), name: "i", type: TInt },
            ],
            effects: ["pure"], returnType: TInt,
            contracts: [
                { kind: "pre", id: nid("pre"), condition: bin(">=", id("i"), lit(0)) },
                { kind: "pre", id: nid("pre"), condition: bin("<", id("i"), call("string_length", [id("s")])) },
            ],
            body: [call("string_byte_at", [id("s"), id("i")], idPreCharLen)],
        };

        const mod = makeMod([fnGuards, fnPreByteLen, fnPreCharLen]);
        const report = analyzeProvenSafeChecks(mod);
        const allProven = collectProvenSafeNodes(report);

        const expectedProven = [
            idIfByteLen,
            idIfCharLen,
            idPreByteLen,
            idPreCharLen,
            idLitAscii,
            idLitUtf8,
            idConcatSafe,
        ];
        const expectedUnproven = [
            idUnguarded,
            idMissingLower,
            idOffByOne,
            idLitOob,
            idUtf8Oob,
            idEmptyOob,
            idShadowedIdx,
        ];

        expect(report.totalChecked).toBe(expectedProven.length + expectedUnproven.length);
        for (const nodeId of expectedProven) {
            expect(report.provenBytesAtIds.has(nodeId), `expected ${nodeId} proven`).toBe(true);
            expect(allProven.has(nodeId), `expected ${nodeId} in provenSafeNodes`).toBe(true);
        }
        for (const nodeId of expectedUnproven) {
            expect(report.provenBytesAtIds.has(nodeId), `expected ${nodeId} unproven`).toBe(false);
            expect(allProven.has(nodeId), `expected ${nodeId} not in provenSafeNodes`).toBe(false);
        }
        expect(report.provenBytesAtIds.size).toBe(expectedProven.length);
    });

    it("models string_byte_at return value axioms in translate.ts (0..255 in bounds, -1 OOB)", () => {
        const ctx = createSoundBuiltinSolver();
        const tctx: TranslationContext = {
            ctx,
            variables: new Map(),
            errors: [],
            paramConstraints: [],
        };
        createParamVariables(tctx, [
            { kind: "param", id: "p_s", name: "s", type: TString },
            { kind: "param", id: "p_i", name: "i", type: TInt },
        ]);

        const iVar = tctx.variables.get("i")!;
        const sByteLen = tctx.variables.get("__str_byte_len_s")!;
        const sCharLen = tctx.variables.get("__str_len_s")!;

        const sbaExpr = translateExpr(tctx, call("string_byte_at", [id("s"), id("i")]), "c1", "f");
        expect(sbaExpr).not.toBeNull();
        expect(tctx.errors).toHaveLength(0);

        const checkUnsat = (extra: any[]) => {
            const solver = new ctx.Solver();
            for (const c of tctx.paramConstraints!) solver.add(c);
            for (const e of extra) solver.add(e);
            return solver.checkSync!();
        };

        // Always in [-1, 255]
        expect(checkUnsat([sbaExpr.lt(ctx.Int.val(-1))])).toBe("unsat");
        expect(checkUnsat([sbaExpr.gt(ctx.Int.val(255))])).toBe("unsat");
        // Unguarded can be -1 (NOT falsely proven >= 0)
        expect(checkUnsat([sbaExpr.lt(ctx.Int.val(0))])).toBe("sat");

        // In bounds via string_byte_length(s): 0 <= result <= 255
        expect(checkUnsat([iVar.ge(ctx.Int.val(0)), iVar.lt(sByteLen), sbaExpr.lt(ctx.Int.val(0))])).toBe("unsat");
        // In bounds via string_length(s): 0 <= result <= 255 (via __str_len_s <= __str_byte_len_s)
        expect(checkUnsat([iVar.ge(ctx.Int.val(0)), iVar.lt(sCharLen), sbaExpr.lt(ctx.Int.val(0))])).toBe("unsat");
        // Out of bounds: result == -1
        expect(checkUnsat([iVar.lt(ctx.Int.val(0)), sbaExpr.neq(ctx.Int.val(-1))])).toBe("unsat");
        expect(checkUnsat([iVar.ge(sByteLen), sbaExpr.neq(ctx.Int.val(-1))])).toBe("unsat");

        // Literal UTF-8 string ("héllo" = 6 bytes): idx 5 in bounds, idx 6 OOB
        const litInBounds = translateExpr(tctx, call("string_byte_at", [lit("héllo"), lit(5)]), "c2", "f");
        const litOob = translateExpr(tctx, call("string_byte_at", [lit("héllo"), lit(6)]), "c3", "f");
        expect(litInBounds).not.toBeNull();
        expect(litOob).not.toBeNull();
        expect(checkUnsat([litInBounds.lt(ctx.Int.val(0))])).toBe("unsat");
        expect(checkUnsat([litOob.neq(ctx.Int.val(-1))])).toBe("unsat");
    });

    it("inlines proven-safe string_byte_at to unchecked i32.load8_u offset=4 in compileIRCall", () => {
        const mod = new binaryen.Module();
        const strings = new StringTable();
        const interned = strings.intern("héllo");
        mod.setMemory(1, 1, "memory", strings.toMemorySegments(mod));

        const cc: CompilationContext = {
            mod,
            strings,
            fnSigs: new Map([["string_byte_at", { returnType: binaryen.i32, paramTypes: [binaryen.i32, binaryen.i32] }]]),
            errors: [],
            constGlobals: new Map(),
            recordLayouts: new Map(),
            enumLayouts: new Map(),
            fnTableIndices: new Map(),
            tableFunctions: [],
            provenSafeNodes: new Set(["call_sba_proven"]),
        };

        const ctx = new FunctionContext([
            { name: "s", wasmType: binaryen.i32 },
            { name: "i", wasmType: binaryen.i32 },
        ]);

        const irCall: IRCall = {
            kind: "ir_call",
            sourceId: "call_sba_proven",
            resolvedType: TInt,
            fn: { kind: "ir_ident", sourceId: "fn_sba", resolvedType: TInt, name: "string_byte_at", scope: "function" },
            args: [
                { kind: "ir_ident", sourceId: "arg_s", resolvedType: TString, name: "s", scope: "local" },
                { kind: "ir_ident", sourceId: "arg_i", resolvedType: TInt, name: "i", scope: "local" },
            ],
            callKind: "builtin",
            stringParamIndices: [],
            argCoercions: {},
        };

        const body = compileIRCall(irCall, cc, ctx);
        mod.addFunction(
            "readByte",
            binaryen.createType([binaryen.i32, binaryen.i32]),
            binaryen.i32,
            ctx.varTypes,
            body,
        );
        mod.addFunctionExport("readByte", "readByte");

        const wat = mod.emitText();
        expect(wat).toContain("i32.load8_u offset=4");
        expect(wat).not.toContain("call $string_byte_at");

        const wasm = mod.emitBinary();
        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const readByte = inst.exports.readByte as (s: number, i: number) => number;
        // "héllo" UTF-8 bytes: 'h'=104, 0xC3=195, 0xA9=169, 'l'=108, 'l'=108, 'o'=111
        const expectedBytes = [104, 195, 169, 108, 108, 111];
        for (let i = 0; i < expectedBytes.length; i++) {
            expect(readByte(interned.offset, i)).toBe(expectedBytes[i]);
        }
    });
});

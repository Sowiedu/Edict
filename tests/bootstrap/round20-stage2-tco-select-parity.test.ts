// =============================================================================
// Round 20: Stage 2 Parity for TCO Loop Inlining, Unchanged-Param Skipping,
//           Hoisted COW Acquire + Inlined Owned array_set, and WASM select
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    checkAndCompileWithSelfHosted,
    compileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { analyzeProvenSafeChecks, collectProvenSafeNodes } from "../../src/contracts/proven-safe.js";
import type {
    BinaryOperator,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TArrInt: TypeExpr = { kind: "array", element: TInt };
const TArrFloat: TypeExpr = { kind: "array", element: TFloat };

let seq = 0;
const uid = (p: string): string => `r20_${p}_${++seq}`;
const lit = (value: number | boolean | string, type?: TypeExpr): Expression =>
    type ? { kind: "literal", id: uid("lit"), value, type } : { kind: "literal", id: uid("lit"), value };
const id = (name: string): Expression => ({ kind: "ident", id: uid("id"), name });
const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({
    kind: "binop",
    id: uid("bin"),
    op,
    left,
    right,
});
const call = (fn: string, args: Expression[]): Expression => ({
    kind: "call",
    id: uid("call"),
    fn: id(fn),
    args,
});
const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({
    kind: "let",
    id: uid("let"),
    name,
    type,
    value,
});
const if_ = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
    kind: "if",
    id: uid("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const param = (name: string, type: TypeExpr): Param => ({
    kind: "param",
    id: uid("p"),
    name,
    type,
});

function makeMod(name: string, definitions: FunctionDef[]): EdictModule {
    return {
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    };
}

/** Extract the WAT text for a single defined function matching a parameter count or export name. */
function extractWatFunction(wat: string, predicate: (fnBlock: string) => boolean): string {
    const blocks = wat.split(/\n(?=\s*\(func )/);
    const found = blocks.find(b => b.trimStart().startsWith("(func ") && predicate(b));
    if (!found) {
        throw new Error(`Matching function not found in WAT:\n${wat}`);
    }
    return found;
}

/** Extract the innermost hot loop body `(loop ... )` inside a disassembled WAT function. */
function extractInnermostLoopWat(fnWat: string): string {
    // Stage 2 wrapWithAcquire nests: block -> loop (restart) -> block (acquire) -> loop (hot)
    const lastLoopStart = fnWat.lastIndexOf("(loop");
    // Disassembler prints flat `loop` lines rather than S-exprs
    if (lastLoopStart >= 0) return fnWat.slice(lastLoopStart);
    const lines = fnWat.split("\n");
    let loopLine = -1;
    for (let i = 0; i < lines.length; i++) {
        if (/^\s*loop\b/.test(lines[i]!)) {
            loopLine = i;
        }
    }
    if (loopLine < 0) {
        throw new Error(`No loop instruction found in function WAT:\n${fnWat}`);
    }
    const loopIndent = lines[loopLine]!.match(/^(\s*)/)![1]!.length;
    for (let i = loopLine + 1; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        const indent = lines[i]!.match(/^(\s*)/)![1]!.length;
        if (trimmed === "end" && indent === loopIndent) {
            return lines.slice(loopLine, i + 1).join("\n");
        }
    }
    return lines.slice(loopLine).join("\n");
}

/**
 * Build a numeric TCO kernel with:
 * - 14 parameters (10 unchanged scalar params `k0..k9` passed straight through)
 * - `intToFloat`, `floatToInt`, `sqrt`, `array_length`
 * - Proven-safe `array_get` and owned `array_set` on BOTH `Array<Int>` and `Array<Float>`
 * - Pure trivial scalar `if/else` (both Int and Float) eligible for WASM `select`
 */
function buildHotNumericKernelModule(): EdictModule {
    const unchangedParams: Param[] = Array.from({ length: 10 }, (_, k) =>
        param(`k${k}`, k % 2 === 0 ? TInt : TFloat),
    );
    const params: Param[] = [
        param("a", TArrInt),
        param("b", TArrFloat),
        param("i", TInt),
        param("n", TInt),
        ...unchangedParams,
    ];

    const recArgs: Expression[] = [
        call("array_set", [id("a"), id("i"), id("nextInt")]),
        call("array_set", [id("b"), id("i"), id("nextFlt")]),
        bin("+", id("i"), lit(1)),
        id("n"),
        ...unchangedParams.map(p => id(p.name)),
    ];

    const kernelFn: FunctionDef = {
        kind: "fn",
        id: uid("fn"),
        name: "numericKernel",
        params,
        effects: ["pure"],
        returnType: TArrInt,
        contracts: [
            { kind: "pre", id: uid("pre"), condition: bin(">=", id("i"), lit(0)) },
            { kind: "pre", id: uid("pre"), condition: bin("<=", id("n"), call("array_length", [id("a")])) },
            { kind: "pre", id: uid("pre"), condition: bin("<=", id("n"), call("array_length", [id("b")])) },
        ],
        body: [
            if_(
                bin("<", id("i"), id("n")),
                [
                    let_("av", TInt, call("array_get", [id("a"), id("i")])),
                    let_("bv", TFloat, call("array_get", [id("b"), id("i")])),
                    let_("lenSum", TInt, bin("+", call("array_length", [id("a")]), call("array_length", [id("b")]))),
                    let_("scale", TFloat, bin("+", id("k1"), id("k3"))),
                    let_("root", TFloat, call("sqrt", [bin("+", call("intToFloat", [bin("+", id("av"), id("k0"))]), id("bv"))])),
                    let_("clampedF", TFloat, if_(bin(">", id("root"), id("k5")), [id("root")], [id("k7")])),
                    let_("trunc", TInt, call("floatToInt", [bin("*", id("clampedF"), id("scale"))])),
                    let_("bonus", TInt, if_(bin(">", id("av"), id("k2")), [id("k4")], [id("k6")])),
                    let_("nextInt", TInt, bin("+", bin("+", id("trunc"), id("bonus")), bin("+", id("k8"), id("lenSum")))),
                    let_("nextFlt", TFloat, bin("+", id("clampedF"), id("k9"))),
                    call("numericKernel", recArgs),
                ],
                [id("a")],
            ),
        ],
    };

    const mainFn: FunctionDef = {
        kind: "fn",
        id: uid("fn"),
        name: "main",
        params: [],
        effects: ["pure"],
        returnType: TInt,
        contracts: [],
        body: [
            let_("origA", TArrInt, {
                kind: "array",
                id: uid("arr"),
                elements: [lit(4), lit(9), lit(16), lit(25), lit(36), lit(49)],
            }),
            let_("origB", TArrFloat, {
                kind: "array",
                id: uid("arr"),
                elements: [
                    lit(0.25, TFloat),
                    lit(0.5, TFloat),
                    lit(0.75, TFloat),
                    lit(1.25, TFloat),
                    lit(1.5, TFloat),
                    lit(2.0, TFloat),
                ],
            }),
            let_("outA", TArrInt, call("numericKernel", [
                id("origA"),
                id("origB"),
                lit(0),
                lit(6),
                // k0..k9 (alternating Int / Float)
                lit(3), lit(2.5, TFloat),
                lit(15), lit(1.5, TFloat),
                lit(11), lit(4.0, TFloat),
                lit(5), lit(2.0, TFloat),
                lit(7), lit(0.5, TFloat),
            ])),
            // Sum updated outA and untouched caller origA to verify both results and COW immutability
            let_("sumOut", TInt, bin("+",
                bin("+",
                    bin("+", call("array_get", [id("outA"), lit(0)]), call("array_get", [id("outA"), lit(1)])),
                    bin("+", call("array_get", [id("outA"), lit(2)]), call("array_get", [id("outA"), lit(3)])),
                ),
                bin("+", call("array_get", [id("outA"), lit(4)]), call("array_get", [id("outA"), lit(5)])),
            )),
            let_("sumOrig", TInt, bin("+",
                bin("+",
                    bin("+", call("array_get", [id("origA"), lit(0)]), call("array_get", [id("origA"), lit(1)])),
                    bin("+", call("array_get", [id("origA"), lit(2)]), call("array_get", [id("origA"), lit(3)])),
                ),
                bin("+", call("array_get", [id("origA"), lit(4)]), call("array_get", [id("origA"), lit(5)])),
            )),
            bin("+", bin("*", id("sumOut"), lit(1000)), id("sumOrig")),
        ],
    };

    return makeMod("round20_numeric_kernel", [kernelFn, mainFn]);
}

describe("Round 20: Stage 2 parity for TCO loop inlining, unchanged-param skipping, hoisted COW acquire, and select", () => {
    it("matches Stage 0 and wasm-interpreter on a 14-param hot TCO kernel with zero inner-loop calls and compact binary size", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);
        const mod = buildHotNumericKernelModule();

        // Stage 0 reference compilation (with provenSafeNodes)
        const ck = await check(mod);
        expect(ck.ok, !ck.ok ? JSON.stringify(ck.errors) : "").toBe(true);
        if (!ck.ok) return;
        const proven = analyzeProvenSafeChecks(ck.module);
        expect(proven.provenArrayGetIds.size).toBeGreaterThanOrEqual(2);
        expect(proven.provenArraySetIds.size).toBe(2);
        const provenNodes = collectProvenSafeNodes(proven);

        const s0 = compile(ck.module, {
            typeInfo: ck.typeInfo,
            provenSafeNodes: provenNodes,
            backend: "typescript",
            emitWat: true,
        });
        expect(s0.ok, !s0.ok ? JSON.stringify(s0.errors) : "").toBe(true);
        if (!s0.ok) return;

        // Stage 2 full pipeline compilation (auto-computes provenSafeNodes!)
        const s2 = checkAndCompileWithSelfHosted(mod, { emitWat: true });
        expect(s2).not.toBeNull();
        expect(s2!.ok, !s2?.ok ? JSON.stringify(s2?.errors) : "").toBe(true);
        if (!s2!.ok) return;

        // Stage 2 compileWithSelfHosted produces identical binary
        const s2Direct = compileWithSelfHosted(ck.module, { provenSafeNodes: provenNodes });
        expect(s2Direct?.ok).toBe(true);
        if (s2Direct?.ok) {
            expect(Buffer.compare(s2.wasm, s2Direct.wasm)).toBe(0);
        }

        // Exact execution parity across Stage 0 (native V8), Stage 2 (native V8), and wasm-interpreter!
        const resS0 = await runDirect(s0.wasm, "main");
        const resS2 = await runDirect(s2.wasm, "main");
        const interpS2 = wasmInstantiate(s2.wasm);
        const resInterp = (interpS2.instance.exports.main as () => number)();

        expect(resS0.exitCode).toBe(0);
        expect(resS2.exitCode).toBe(0);
        expect(resS2.returnValue).toBe(resS0.returnValue);
        expect(resInterp).toBe(resS0.returnValue);
        // Verify caller origA sum (4+9+16+25+36+49 = 139) remained intact
        expect(resS2.returnValue! % 1000).toBe(139);

        // Inspect disassembled Stage 2 WAT of numericKernel (15 params: __env + a,b,i,n + k0..k9)
        const wat = s2.wat ?? "";
        const kernelWat = extractWatFunction(wat, b => b.includes("(param i32 i32 i32 i32 i32 i32 f64 i32 f64 i32 f64 i32 f64 i32 f64)"));
        const hotLoopWat = extractInnermostLoopWat(kernelWat);

        // 1. Hot loop emits select, f64.convert_i32_s, f64.sqrt, i32.trunc_sat_f64_s, direct i32.store/f64.store
        expect(hotLoopWat).toContain("select");
        expect(hotLoopWat).toContain("f64.convert_i32_s");
        expect(hotLoopWat).toContain("f64.sqrt");
        expect(hotLoopWat).toContain("i32.trunc_sat_f64_s");
        expect(hotLoopWat).toContain("i32.store offset=4");
        expect(hotLoopWat).toContain("f64.store offset=4");

        // 2. ZERO helper calls inside the hot loop!
        expect(hotLoopWat).not.toMatch(/\bcall\b/);

        // 3. Unchanged params `n` (local 4) and `k0..k9` (locals 5..14) are NEVER written via local.set!
        for (let localIdx = 4; localIdx <= 14; localIdx++) {
            expect(hotLoopWat, `unchanged param local ${localIdx} must not be copied`).not.toMatch(
                new RegExp(`\\blocal\\.set\\s+${localIdx}\\b`),
            );
        }

        // 4. COW acquire copies live OUTSIDE the hot loop (exactly 2 calls in kernelWat, 0 in hotLoopWat)
        const allKernelCalls = kernelWat.match(/\bcall\s+\$?[\w]+\b/g) ?? [];
        expect(allKernelCalls.length).toBe(2);

        // 5. Stage 2 binary size is within a few percent of Stage 0
        const sizeRatio = s2.wasm.length / s0.wasm.length;
        expect(sizeRatio).toBeLessThan(1.05);
    });

    it("inlines exact floatToInt inside Stage 2 TCO loops across all saturation and special float edge cases", async () => {
        const mod = makeMod("round20_fti_edges", [
            {
                kind: "fn",
                id: uid("fn"),
                name: "loopFti",
                export: true,
                params: [param("x", TFloat), param("n", TInt), param("acc", TInt)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    if_(
                        bin("<=", id("n"), lit(0)),
                        [id("acc")],
                        [call("loopFti", [id("x"), bin("-", id("n"), lit(1)), call("floatToInt", [id("x")])])],
                    ),
                ],
            },
            {
                kind: "fn",
                id: uid("fn"),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [call("loopFti", [lit(42.9, TFloat), lit(2), lit(0)])],
            },
        ]);

        const s2 = checkAndCompileWithSelfHosted(mod, { emitWat: true });
        expect(s2?.ok).toBe(true);
        if (!s2?.ok) return;

        // Disassembly confirms zero helper calls in loopFti and saturating trunc emitted
        const loopWat = extractWatFunction(s2.wat!, b => b.includes("(param i32 f64 i32 i32)"));
        expect(loopWat).toContain("i32.trunc_sat_f64_s");
        expect(loopWat).not.toMatch(/\bcall\b/);

        const nativeInst = new WebAssembly.Instance(new WebAssembly.Module(s2.wasm));
        const nativeFti = nativeInst.exports.loopFti as (x: number, n: number, acc: number) => number;
        const interpInst = wasmInstantiate(s2.wasm);
        const interpFti = interpInst.instance.exports.loopFti as (x: number, n: number, acc: number) => number;

        const cases = [
            0, -0, 1.9, -1.9, 42.5, -42.5,
            2147483647, 2147483647.9, -2147483648, -2147483648.9,
            2147483648.0, -2147483649.0, 4294967296.0, 4294967297.5, -4294967297.5,
            1e20, -1e20, 1e30, -1e30,
            Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
        ];
        for (const x of cases) {
            const expected = Math.trunc(x) | 0;
            expect(nativeFti(x, 1, 0), `native x=${x}`).toBe(expected);
            expect(interpFti(x, 1, 0), `interp x=${x}`).toBe(expected);
        }
    });

    it("handles out-of-bounds array_get and owned array_set safely inside Stage 2 TCO loops (Int and Float)", async () => {
        const mod = makeMod("round20_oob_tco", [
            {
                kind: "fn",
                id: uid("fn"),
                name: "oobLoop",
                params: [
                    param("a", TArrInt),
                    param("b", TArrFloat),
                    param("i", TInt),
                    param("acc", TInt),
                ],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    if_(
                        bin(">=", id("i"), lit(5)),
                        [bin("+", bin("+", id("acc"), call("array_get", [id("a"), lit(0)])), call("floatToInt", [call("array_get", [id("b"), lit(1)])]))],
                        [
                            let_("nextAcc", TInt, bin("+", bin("+", id("acc"), call("array_get", [id("a"), id("i")])), call("floatToInt", [call("array_get", [id("b"), id("i")])]))),
                            call("oobLoop", [
                                call("array_set", [id("a"), id("i"), lit(7)]),
                                call("array_set", [id("b"), id("i"), lit(9.5, TFloat)]),
                                bin("+", id("i"), lit(1)),
                                id("nextAcc"),
                            ]),
                        ],
                    ),
                ],
            },
            {
                kind: "fn",
                id: uid("fn"),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    call("oobLoop", [
                        { kind: "array", id: uid("arr"), elements: [lit(3), lit(4)] },
                        { kind: "array", id: uid("arr"), elements: [lit(1.5, TFloat), lit(2.5, TFloat)] },
                        lit(-2),
                        lit(0),
                    ]),
                ],
            },
        ]);

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        if (!ck.ok) return;
        const s0 = compile(ck.module, { typeInfo: ck.typeInfo, backend: "typescript" });
        const s2 = checkAndCompileWithSelfHosted(mod, { emitWat: true });
        expect(s0.ok && s2?.ok).toBe(true);
        if (!s0.ok || !s2?.ok) return;

        // Inner loop must have zero helper calls even when bounds checks are retained
        const oobWat = extractWatFunction(s2.wat!, b => b.includes("(param i32 i32 i32 i32 i32)"));
        const hotLoop = extractInnermostLoopWat(oobWat);
        expect(hotLoop).not.toMatch(/\bcall\b/);

        const r0 = await runDirect(s0.wasm, "main");
        const r2 = await runDirect(s2.wasm, "main");
        const ri = (wasmInstantiate(s2.wasm).instance.exports.main as () => number)();
        expect(r2.exitCode).toBe(0);
        expect(r2.returnValue).toBe(r0.returnValue);
        expect(ri).toBe(r0.returnValue);
    });

    it("does NOT emit select for trapping/non-trivial if/else and still copies shadowed TCO params", async () => {
        const mod = makeMod("round20_safety_guards", [
            // Non-trivial else branch (100 / d) MUST NOT lower to select (would trap on d == 0!)
            {
                kind: "fn",
                id: uid("fn"),
                name: "safeDiv",
                export: true,
                params: [param("d", TInt)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [if_(bin("!=", id("d"), lit(0)), [bin("/", lit(100), id("d"))], [lit(99)])],
            },
            // Trivial scalar if/else with Float literal coercion (if c then x else 0) DOES lower to select
            {
                kind: "fn",
                id: uid("fn"),
                name: "pickFltOrZero",
                export: true,
                params: [param("c", TBool), param("x", TFloat)],
                effects: ["pure"],
                returnType: TFloat,
                contracts: [],
                body: [if_(id("c"), [id("x")], [lit(0)])],
            },
            // String literal if/else MUST NOT lower to select (matches Stage 0)
            {
                kind: "fn",
                id: uid("fn"),
                name: "pickStr",
                params: [param("c", TBool)],
                effects: ["pure"],
                returnType: TStr,
                contracts: [],
                body: [if_(id("c"), [lit("yes")], [lit("no")])],
            },
            // TCO param shadowed by a local `let`: `let x = x + 1` MUST still update param `x`!
            {
                kind: "fn",
                id: uid("fn"),
                name: "shadowTco",
                export: true,
                params: [param("x", TInt), param("n", TInt)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    if_(
                        bin("<=", id("n"), lit(0)),
                        [id("x")],
                        [
                            let_("x", TInt, bin("+", id("x"), lit(1))),
                            call("shadowTco", [id("x"), bin("-", id("n"), lit(1))]),
                        ],
                    ),
                ],
            },
            {
                kind: "fn",
                id: uid("fn"),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    bin("+",
                        bin("+", call("safeDiv", [lit(0)]), call("safeDiv", [lit(4)])),
                        bin("+",
                            call("floatToInt", [bin("+", call("pickFltOrZero", [lit(true), lit(7.5, TFloat)]), call("pickFltOrZero", [lit(false), lit(7.5, TFloat)]))]),
                            bin("+", call("shadowTco", [lit(10), lit(5)]), call("string_length", [call("pickStr", [lit(true)])])),
                        ),
                    ),
                ],
            },
        ]);

        const s2 = checkAndCompileWithSelfHosted(mod, { emitWat: true });
        expect(s2?.ok, !s2?.ok ? JSON.stringify(s2?.errors) : "").toBe(true);
        if (!s2?.ok) return;

        // safeDiv must use structured `if`, NOT `select`
        const safeDivWat = extractWatFunction(s2.wat!, b => b.includes("i32.div_s"));
        expect(safeDivWat).not.toContain("select");
        expect(safeDivWat).toContain("if (result i32)");

        // pickFltOrZero must use `select`
        const pickFltWat = extractWatFunction(s2.wat!, b => b.includes("(param i32 i32 f64) (result f64)"));
        expect(pickFltWat).toContain("select");

        // Execution parity (safeDiv(0)=99 + safeDiv(4)=25 + floatToInt(7.5+0)=7 + shadowTco(10,5)=15 + len("yes")=3 = 149)
        const r2 = await runDirect(s2.wasm, "main");
        const ri = (wasmInstantiate(s2.wasm).instance.exports.main as () => number)();
        expect(r2.exitCode).toBe(0);
        expect(r2.returnValue).toBe(149);
        expect(ri).toBe(149);
    });

    it("does NOT inline shadowed builtins (sqrt, intToFloat, array_length, floatToInt, array_get)", async () => {
        const mod = makeMod("round20_shadowed_builtins", [
            {
                kind: "fn",
                id: uid("fn"),
                name: "shadowDirect",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    let_("sqrt", { kind: "fn_type", params: [TInt], effects: ["pure"], returnType: TInt }, {
                        kind: "lambda",
                        id: uid("lam"),
                        params: [param("v", TInt)],
                        body: [bin("+", id("v"), lit(100))],
                    }),
                    let_("intToFloat", { kind: "fn_type", params: [TInt], effects: ["pure"], returnType: TInt }, {
                        kind: "lambda",
                        id: uid("lam"),
                        params: [param("v", TInt)],
                        body: [bin("*", id("v"), lit(3))],
                    }),
                    let_("array_length", { kind: "fn_type", params: [TInt], effects: ["pure"], returnType: TInt }, {
                        kind: "lambda",
                        id: uid("lam"),
                        params: [param("v", TInt)],
                        body: [bin("+", id("v"), lit(42))],
                    }),
                    bin("+",
                        call("sqrt", [lit(9)]),
                        bin("+", call("intToFloat", [lit(7)]), call("array_length", [lit(5)])),
                    ),
                ],
            },
            {
                kind: "fn",
                id: uid("fn"),
                name: "shadowInTco",
                params: [param("n", TInt), param("acc", TInt)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    let_("floatToInt", { kind: "fn_type", params: [TInt], effects: ["pure"], returnType: TInt }, {
                        kind: "lambda",
                        id: uid("lam"),
                        params: [param("v", TInt)],
                        body: [bin("+", id("v"), lit(10))],
                    }),
                    let_("array_get", { kind: "fn_type", params: [TInt, TInt], effects: ["pure"], returnType: TInt }, {
                        kind: "lambda",
                        id: uid("lam"),
                        params: [param("a", TInt), param("b", TInt)],
                        body: [bin("+", id("a"), id("b"))],
                    }),
                    if_(
                        bin("<=", id("n"), lit(0)),
                        [id("acc")],
                        [
                            call("shadowInTco", [
                                bin("-", id("n"), lit(1)),
                                bin("+", id("acc"), bin("+", call("floatToInt", [id("n")]), call("array_get", [id("n"), lit(2)]))),
                            ]),
                        ],
                    ),
                ],
            },
            {
                kind: "fn",
                id: uid("fn"),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [bin("+", call("shadowDirect", []), call("shadowInTco", [lit(3), lit(0)]))],
            },
        ]);

        const s2 = checkAndCompileWithSelfHosted(mod, { emitWat: true });
        expect(s2?.ok, !s2?.ok ? JSON.stringify(s2?.errors) : "").toBe(true);
        if (!s2?.ok) return;

        // None of the inlined float/trunc opcodes should appear when shadowed
        expect(s2.wat!).not.toContain("f64.sqrt");
        expect(s2.wat!).not.toContain("f64.convert_i32_s");
        expect(s2.wat!).not.toContain("i32.trunc_sat_f64_s");

        // shadowDirect: (9+100) + (7*3) + (5+42) = 109 + 21 + 47 = 177
        // shadowInTco(3, 0): n=3 -> 13+5=18, n=2 -> 12+4=16, n=1 -> 11+3=14 => 48
        // Total = 225
        const r2 = await runDirect(s2.wasm, "main");
        const ri = (wasmInstantiate(s2.wasm).instance.exports.main as () => number)();
        expect(r2.exitCode).toBe(0);
        expect(r2.returnValue).toBe(225);
        expect(ri).toBe(225);
    });
});

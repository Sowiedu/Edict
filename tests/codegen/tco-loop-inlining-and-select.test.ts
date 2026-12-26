import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { analyzeProvenSafeChecks, collectProvenSafeNodes } from "../../src/contracts/proven-safe.js";
import type { EdictModule, Expression, FunctionDef, TypeExpr } from "../../src/ast/types.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TArrInt: TypeExpr = { kind: "array", element: TInt };
const TArrFloat: TypeExpr = { kind: "array", element: TFloat };

let idSeq = 0;
const nid = (p: string) => `${p}_${++idSeq}`;
const lit = (value: number | boolean | string, type?: TypeExpr): Expression =>
    type ? { kind: "literal", id: nid("lit"), value, type } : { kind: "literal", id: nid("lit"), value };
const id = (name: string): Expression => ({ kind: "ident", id: nid("id"), name });
const bin = (op: any, left: Expression, right: Expression): Expression => ({ kind: "binop", id: nid("bin"), op, left, right });
const call = (fn: string, args: Expression[]): Expression => ({ kind: "call", id: nid("call"), fn: id(fn), args });
const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({ kind: "let", id: nid("let"), name, type, value });
const if_ = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
    kind: "if", id: nid("if"), condition, then: thenBranch, else: elseBranch,
});

function makeMod(definitions: FunctionDef[]): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name: "tco_loop_inlining_test",
        imports: [],
        definitions,
    };
}

async function compileTs(mod: EdictModule, opts?: { proven?: boolean; emitWat?: boolean }) {
    const ck = await check(mod);
    if (!ck.ok) throw new Error(`check failed: ${JSON.stringify(ck.errors)}`);
    const proven = opts?.proven ? analyzeProvenSafeChecks(ck.module) : undefined;
    const res = compile(ck.module, {
        typeInfo: ck.typeInfo,
        backend: "typescript",
        emitWat: opts?.emitWat ?? true,
        ...(proven ? { provenSafeNodes: collectProvenSafeNodes(proven) } : {}),
    });
    if (!res.ok) throw new Error(`compile failed: ${JSON.stringify(res.errors)}`);
    return { wasm: res.wasm, wat: res.wat ?? "", proven };
}

describe("TCO loop inlining, select lowering, and proven array_set", () => {
    it("lowers pure scalar if/else to WASM select in both native V8 and WASM interpreter", async () => {
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "pickInt",
                params: [
                    { kind: "param", id: nid("p"), name: "c", type: TBool },
                    { kind: "param", id: nid("p"), name: "a", type: TInt },
                    { kind: "param", id: nid("p"), name: "b", type: TInt },
                ],
                effects: ["pure"], returnType: TInt, contracts: [],
                body: [if_(id("c"), [id("a")], [id("b")])],
            },
            {
                kind: "fn", id: nid("fn"), name: "pickFloat",
                params: [
                    { kind: "param", id: nid("p"), name: "x", type: TFloat },
                    { kind: "param", id: nid("p"), name: "y", type: TFloat },
                ],
                effects: ["pure"], returnType: TFloat, contracts: [],
                body: [if_(bin(">", id("x"), id("y")), [id("x")], [id("y")])],
            },
            {
                kind: "fn", id: nid("fn"), name: "safeDiv",
                params: [{ kind: "param", id: nid("p"), name: "d", type: TInt }],
                effects: ["pure"], returnType: TInt, contracts: [],
                body: [if_(bin("==", id("d"), lit(0)), [lit(99)], [bin("/", lit(100), id("d"))])],
            },
            {
                kind: "fn", id: nid("fn"), name: "main",
                params: [], effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    bin("+",
                        bin("+", call("pickInt", [lit(true), lit(10), lit(20)]), call("pickInt", [lit(false), lit(10), lit(20)])),
                        bin("+", call("floatToInt", [call("pickFloat", [lit(3.5, TFloat), lit(7.5, TFloat)])]), call("safeDiv", [lit(0)])),
                    ),
                ],
            },
        ]);

        const { wasm, wat } = await compileTs(mod);
        expect(wat).toContain("select");

        const native = await runDirect(wasm, "main");
        expect(native.exitCode).toBe(0);
        expect(native.returnValue).toBe(10 + 20 + 7 + 99);

        const interpInst = wasmInstantiate(wasm);
        const interpVal = (interpInst.instance.exports.main as () => number)();
        expect(interpVal).toBe(10 + 20 + 7 + 99);
    });

    it("inlines intToFloat, sqrt, and array_length directly as WASM instructions", async () => {
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "compute",
                params: [
                    { kind: "param", id: nid("p"), name: "arr", type: TArrInt },
                    { kind: "param", id: nid("p"), name: "n", type: TInt },
                ],
                effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    bin("+",
                        call("array_length", [id("arr")]),
                        call("floatToInt", [call("sqrt", [call("intToFloat", [id("n")])])]),
                    ),
                ],
            },
            {
                kind: "fn", id: nid("fn"), name: "main",
                params: [], effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    call("compute", [
                        { kind: "array", id: nid("arr"), elements: [lit(1), lit(2), lit(3)] },
                        lit(81),
                    ]),
                ],
            },
        ]);

        const { wasm, wat } = await compileTs(mod);
        const computeSection = wat.slice(wat.indexOf("(func $compute"), wat.indexOf("(func $main"));
        expect(computeSection).not.toContain("call $intToFloat");
        expect(computeSection).not.toContain("call $sqrt");
        expect(computeSection).not.toContain("call $array_length");
        expect(computeSection).toContain("f64.convert_i32_s");
        expect(computeSection).toContain("f64.sqrt");

        const res = await runDirect(wasm, "main");
        expect(res.returnValue).toBe(12);
    });

    it("inlines floatToInt inside TCO loops and matches Math.trunc(x) | 0 across all edge values", async () => {
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "loopFti",
                export: true,
                params: [
                    { kind: "param", id: nid("p"), name: "x", type: TFloat },
                    { kind: "param", id: nid("p"), name: "n", type: TInt },
                    { kind: "param", id: nid("p"), name: "acc", type: TInt },
                ],
                effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    if_(
                        bin("<=", id("n"), lit(0)),
                        [id("acc")],
                        [call("loopFti", [id("x"), bin("-", id("n"), lit(1)), call("floatToInt", [id("x")])])],
                    ),
                ],
            },
        ]);

        const { wasm, wat } = await compileTs(mod);
        const loopFn = wat.slice(wat.indexOf("(func $loopFti"), wat.indexOf("(func $__alloc"));
        expect(loopFn).not.toContain("call $floatToInt");
        expect(loopFn).toContain("i32.trunc_sat_f64_s");

        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const loopFti = inst.exports.loopFti as (x: number, n: number, acc: number) => number;
        const cases = [
            0, -0, 1.9, -1.9, 42.5, -42.5,
            2147483647, 2147483647.9, -2147483648, -2147483648.9,
            2147483648.0, -2147483649.0, 4294967296.0, 4294967297.5, -4294967297.5,
            1e20, -1e20, 1e30, -1e30,
            Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
        ];
        for (const x of cases) {
            expect(loopFti(x, 1, 0)).toBe(Math.trunc(x) | 0);
        }
    });

    it("acquires COW ownership outside the TCO loop, preserves caller immutability, and inlines proven array_set", async () => {
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "fillLoop",
                params: [
                    { kind: "param", id: nid("p"), name: "a", type: TArrInt },
                    { kind: "param", id: nid("p"), name: "b", type: TArrFloat },
                    { kind: "param", id: nid("p"), name: "i", type: TInt },
                    { kind: "param", id: nid("p"), name: "n", type: TInt },
                ],
                effects: ["pure"],
                returnType: TArrInt,
                contracts: [
                    { kind: "pre", id: nid("pre"), condition: bin(">=", id("i"), lit(0)) },
                    { kind: "pre", id: nid("pre"), condition: bin("<=", id("n"), call("array_length", [id("a")])) },
                    { kind: "pre", id: nid("pre"), condition: bin("<=", id("n"), call("array_length", [id("b")])) },
                ],
                body: [
                    if_(
                        bin("<", id("i"), id("n")),
                        [
                            let_("curA", TInt, call("array_get", [id("a"), id("i")])),
                            let_("curB", TFloat, call("array_get", [id("b"), id("i")])),
                            call("fillLoop", [
                                call("array_set", [id("a"), id("i"), bin("+", id("curA"), lit(10))]),
                                call("array_set", [id("b"), id("i"), bin("+", id("curB"), lit(1.5, TFloat))]),
                                bin("+", id("i"), lit(1)),
                                id("n"),
                            ]),
                        ],
                        [id("a")],
                    ),
                ],
            },
            {
                kind: "fn", id: nid("fn"), name: "main",
                params: [], effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    let_("origA", TArrInt, { kind: "array", id: nid("arr"), elements: [lit(1), lit(2), lit(3), lit(4)] }),
                    let_("origB", TArrFloat, { kind: "array", id: nid("arr"), elements: [lit(0.5, TFloat), lit(1.5, TFloat), lit(2.5, TFloat), lit(3.5, TFloat)] }),
                    let_("updated", TArrInt, call("fillLoop", [id("origA"), id("origB"), lit(0), lit(4)])),
                    // Return sum(updated) * 100 + sum(origA) to verify caller origA was NOT mutated.
                    let_("sumUpdated", TInt, bin("+",
                        bin("+", call("array_get", [id("updated"), lit(0)]), call("array_get", [id("updated"), lit(1)])),
                        bin("+", call("array_get", [id("updated"), lit(2)]), call("array_get", [id("updated"), lit(3)])),
                    )),
                    let_("sumOrig", TInt, bin("+",
                        bin("+", call("array_get", [id("origA"), lit(0)]), call("array_get", [id("origA"), lit(1)])),
                        bin("+", call("array_get", [id("origA"), lit(2)]), call("array_get", [id("origA"), lit(3)])),
                    )),
                    bin("+", bin("*", id("sumUpdated"), lit(100)), id("sumOrig")),
                ],
            },
        ]);

        const { wasm, wat, proven } = await compileTs(mod, { proven: true });
        expect(proven!.provenArraySetIds.size).toBe(2);

        // Inside $__tco_loop there must be zero calls to COW helpers or array_get
        const loopStart = wat.indexOf("loop $__tco_loop");
        const acquireEnd = wat.indexOf("br $__tco_done");
        const hotLoop = wat.slice(loopStart, acquireEnd);
        expect(hotLoop).not.toContain("call $__array_set_cow");
        expect(hotLoop).not.toContain("call $__array_set_f64_cow");
        expect(hotLoop).not.toContain("call $array_get");
        expect(hotLoop).toContain("i32.store offset=4");
        expect(hotLoop).toContain("f64.store offset=4");

        // __alloc uses unsigned comparison i32.gt_u
        const allocFn = wat.slice(wat.indexOf("(func $__alloc"), wat.indexOf("(func $__string_eq"));
        expect(allocFn).toContain("i32.gt_u");
        expect(allocFn).not.toContain("i32.gt_s");

        const res = await runDirect(wasm, "main");
        expect(res.exitCode).toBe(0);
        // sumUpdated = 11+12+13+14 = 50, sumOrig = 1+2+3+4 = 10
        expect(res.returnValue).toBe(5010);
    });

    it("handles out-of-bounds array_get and array_set cleanly inside TCO loops", async () => {
        const mod = makeMod([
            {
                kind: "fn", id: nid("fn"), name: "oobLoop",
                params: [
                    { kind: "param", id: nid("p"), name: "a", type: TArrInt },
                    { kind: "param", id: nid("p"), name: "i", type: TInt },
                    { kind: "param", id: nid("p"), name: "acc", type: TInt },
                ],
                effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    if_(
                        bin(">=", id("i"), lit(5)),
                        [bin("+", id("acc"), call("array_get", [id("a"), lit(0)]))],
                        [
                            call("oobLoop", [
                                call("array_set", [id("a"), id("i"), lit(7)]),
                                bin("+", id("i"), lit(1)),
                                bin("+", id("acc"), call("array_get", [id("a"), id("i")])),
                            ]),
                        ],
                    ),
                ],
            },
            {
                kind: "fn", id: nid("fn"), name: "main",
                params: [], effects: ["pure"], returnType: TInt, contracts: [],
                body: [
                    call("oobLoop", [
                        { kind: "array", id: nid("arr"), elements: [lit(3), lit(4)] },
                        lit(-2),
                        lit(0),
                    ]),
                ],
            },
        ]);

        const { wasm } = await compileTs(mod);
        const res = await runDirect(wasm, "main");
        expect(res.exitCode).toBe(0);
        // Reads at i = -2 (0), -1 (0), 0 (3), 1 (4), 2 (0), 3 (0), 4 (0) -> acc = 7; final a[0] = 7 -> 14
        expect(res.returnValue).toBe(14);
    });
});

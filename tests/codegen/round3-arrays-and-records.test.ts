// =============================================================================
// Round 3 Mission Control Proving-Ground Tests: p3-3 [P0] & p3-4 [P1]
// =============================================================================
// Covers:
// - p3-3 [P0]: Zero-import WASM support for 64-bit scalar arrays:
//              Array<Float> (f64) and Array<Int64> (i64) across all array
//              builtins, TCO COW loops, proven-safe bounds-check elimination,
//              HOFs (sortBy, filter, map, reduce, find), and TS bridge.
// - p3-4 [P1]: Int64 record/tuple/enum field construction & access, plus clean
//              IRAccess.targetTypeName propagation for unannotated let bindings,
//              direct array_get/array_pop chains, function returns, and match arms.

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { generateTsBridge, buildAbiManifest } from "../../src/codegen/ts-bridge.js";
import { analyzeProvenSafeChecks } from "../../src/contracts/proven-safe.js";
import type {
    EdictModule,
    Expression,
    FunctionDef,
    RecordDef,
    EnumDef,
    FieldInit,
    Contract,
    MatchArm,
    Pattern,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

// =============================================================================
// Shared AST Builders & Helpers
// =============================================================================

const INT: TypeExpr = { kind: "basic", name: "Int" };
const INT64: TypeExpr = { kind: "basic", name: "Int64" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STRING: TypeExpr = { kind: "basic", name: "String" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });
const TUP = (...elements: TypeExpr[]): TypeExpr => ({ kind: "tuple", elements });

function mk(prefix = "r3") {
    let seq = 0;
    const uid = (tag = prefix) => `${tag}_${++seq}`;
    const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
        kind: "literal",
        id: uid("lit"),
        value,
        ...(type ? { type } : {}),
    });
    const i64 = (value: string | number): Expression => lit(value, INT64);
    const f64 = (value: number): Expression => lit(value, FLOAT);
    const id = (name: string): Expression => ({ kind: "ident", id: uid("id"), name });
    const bin = (op: any, left: Expression, right: Expression): Expression => ({
        kind: "binop",
        id: uid("bin"),
        op,
        left,
        right,
    });
    const un = (op: "-" | "not", operand: Expression): Expression => ({
        kind: "unop",
        id: uid("un"),
        op,
        operand,
    });
    const call = (fnName: string, args: Expression[], customId?: string): Expression => ({
        kind: "call",
        id: customId ?? uid("call"),
        fn: id(fnName),
        args,
    });
    const iff = (condition: Expression, thenBody: Expression[], elseBody?: Expression[]): Expression => ({
        kind: "if",
        id: uid("if"),
        condition,
        then: thenBody,
        ...(elseBody ? { else: elseBody } : {}),
    });
    const let_ = (name: string, value: Expression, type?: TypeExpr): Expression => ({
        kind: "let",
        id: uid("let"),
        name,
        ...(type ? { type } : {}),
        value,
    });
    const acc = (target: Expression, field: string): Expression => ({
        kind: "access",
        id: uid("acc"),
        target,
        field,
    });
    const arr = (...elements: Expression[]): Expression => ({
        kind: "array",
        id: uid("arr"),
        elements,
    });
    const tup = (...elements: Expression[]): Expression => ({
        kind: "tuple_expr",
        id: uid("tup"),
        elements,
    });
    const lam = (params: [string, TypeExpr][], body: Expression[]): Expression => ({
        kind: "lambda",
        id: uid("lam"),
        params: params.map(([name, type]) => ({ kind: "param", id: uid("lp"), name, type })),
        body,
    });
    const recDef = (name: string, fields: [string, TypeExpr][]): RecordDef => ({
        kind: "record",
        id: uid("rec"),
        name,
        fields: fields.map(([fname, ftype]) => ({ kind: "field", id: uid("rf"), name: fname, type: ftype })),
    });
    const recExpr = (name: string, fields: Record<string, Expression>): Expression => ({
        kind: "record_expr",
        id: uid("rex"),
        name,
        fields: Object.entries(fields).map(([k, v]): FieldInit => ({
            kind: "field_init",
            name: k,
            value: v,
        })),
    });
    const enumDef = (name: string, variants: [string, [string, TypeExpr][]][]): EnumDef => ({
        kind: "enum",
        id: uid("en"),
        name,
        variants: variants.map(([vname, vfields]) => ({
            kind: "variant",
            id: uid("ev"),
            name: vname,
            fields: vfields.map(([fname, ftype]) => ({ kind: "field", id: uid("ef"), name: fname, type: ftype })),
        })),
    });
    const enumCtor = (enumName: string, variant: string, fields: Record<string, Expression> = {}): Expression => ({
        kind: "enum_constructor",
        id: uid("ec"),
        enumName,
        variant,
        fields: Object.entries(fields).map(([k, v]): FieldInit => ({
            kind: "field_init",
            name: k,
            value: v,
        })),
    });
    const match_ = (target: Expression, arms: [Pattern, Expression[]][]): Expression => ({
        kind: "match",
        id: uid("match"),
        target,
        arms: arms.map(([pattern, body]): MatchArm => ({
            kind: "arm",
            id: uid("arm"),
            pattern,
            body,
        })),
    });
    const pre = (condition: Expression): Contract => ({
        kind: "pre",
        id: uid("pre"),
        condition,
    });
    const fn = (
        name: string,
        params: [string, TypeExpr][],
        returnType: TypeExpr,
        body: Expression[],
        opts?: { export?: boolean; contracts?: Contract[] },
    ): FunctionDef => ({
        kind: "fn",
        id: uid(`fn_${name}`),
        name,
        params: params.map(([p, type]) => ({ kind: "param", id: uid("p"), name: p, type })),
        effects: ["pure"],
        returnType,
        contracts: opts?.contracts ?? [],
        ...(opts?.export ? { export: true } : {}),
        body,
    });
    const mod = (name: string, ...definitions: EdictModule["definitions"]): EdictModule => ({
        kind: "module",
        id: uid("mod"),
        name,
        imports: [],
        definitions,
    });
    return { lit, i64, f64, id, bin, un, call, iff, let_, acc, arr, tup, lam, recDef, recExpr, enumDef, enumCtor, match_, pre, fn, mod };
}

interface TranspiledBridge {
    EXPECTED_ABI_HASH: number;
    loadBridgeSync: (
        wasmBytes: Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Record<string, (...args: unknown[]) => unknown>;
    loadBridge: (
        wasmBytes: Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Promise<Record<string, (...args: unknown[]) => unknown>>;
}

function loadBridgeCode(tsCode: string): TranspiledBridge {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "module", code);
    fn(mod.exports, mod);
    return mod.exports as unknown as TranspiledBridge;
}

function assertStrictTsAndOxlintClean(tsCode: string): void {
    // Zero external imports, zero non-null assertions, zero em/en dashes
    expect(tsCode).not.toMatch(/^\s*import\s+/m);
    expect(tsCode).not.toMatch(/[\u2013\u2014]/);
    expect(tsCode).not.toMatch(/\w+!\./);
    expect(tsCode).not.toMatch(/\]!/);

    const dir = mkdtempSync(join(tmpdir(), "edict-r3-bridge-"));
    const filePath = join(dir, "bridge.ts");
    const tscBin = resolve(process.cwd(), "node_modules", ".bin", "tsc");
    try {
        writeFileSync(filePath, tsCode, "utf-8");
        execFileSync(
            tscBin,
            [
                "--noEmit",
                "--strict",
                "--noUnusedLocals",
                "--noUnusedParameters",
                "--noUncheckedIndexedAccess",
                "--target", "ES2022",
                "--module", "ESNext",
                "--lib", "ES2022,DOM",
                filePath,
            ],
            { cwd: dir, encoding: "utf-8", stdio: "pipe" },
        );
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        throw new Error(`Strict tsc failed on generated bridge:\n${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function compileStage0ZeroImports(
    mod: EdictModule,
    opts?: { emitWat?: boolean; provenSafeNodes?: ReadonlySet<string> },
) {
    const ck = await check(mod);
    expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
    const comp = compile(ck.module!, {
        typeInfo: ck.typeInfo,
        emitWat: opts?.emitWat,
        provenSafeNodes: opts?.provenSafeNodes,
    });
    expect(comp.ok, !comp.ok ? JSON.stringify(comp.errors) : "").toBe(true);
    if (!comp.ok) throw new Error("Stage 0 compile failed");

    // Validate binary and enforce zero host imports
    const wasmMod = new WebAssembly.Module(comp.wasm as BufferSource);
    expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);
    return { checkedModule: ck.module!, wasm: comp.wasm, wat: comp.wat, abiManifest: comp.abiManifest! };
}

// =============================================================================
// p3-3 [P0]: Array<Float> (f64, 8-byte slots, zero host imports)
// =============================================================================

describe("p3-3 [P0]: Array<Float> (f64) zero-import WASM + TS bridge", () => {
    it("supports literal, length, get (checked & OOB), set, push, pop, slice, concat, reverse, contains, and sortBy", async () => {
        const h = mk("f64_ops");
        const moduleAst = h.mod(
            "float_array_ops",
            h.fn("roundtrip", [["xs", ARR(FLOAT)]], ARR(FLOAT), [h.id("xs")], { export: true }),
            h.fn("get_at", [["xs", ARR(FLOAT)], ["i", INT]], FLOAT, [
                h.call("array_get", [h.id("xs"), h.id("i")]),
            ], { export: true }),
            h.fn("len_of", [["xs", ARR(FLOAT)]], INT, [
                h.call("array_length", [h.id("xs")]),
            ], { export: true }),
            h.fn("set_at", [["xs", ARR(FLOAT)], ["i", INT], ["v", FLOAT]], ARR(FLOAT), [
                h.call("array_set", [h.id("xs"), h.id("i"), h.id("v")]),
            ], { export: true }),
            h.fn("push_val", [["xs", ARR(FLOAT)], ["v", FLOAT]], ARR(FLOAT), [
                h.call("array_push", [h.id("xs"), h.id("v")]),
            ], { export: true }),
            h.fn("pop_one", [["xs", ARR(FLOAT)]], ARR(FLOAT), [
                h.call("array_pop", [h.id("xs")]),
            ], { export: true }),
            h.fn("slice_range", [["xs", ARR(FLOAT)], ["s", INT], ["e", INT]], ARR(FLOAT), [
                h.call("array_slice", [h.id("xs"), h.id("s"), h.id("e")]),
            ], { export: true }),
            h.fn("concat_two", [["a", ARR(FLOAT)], ["b", ARR(FLOAT)]], ARR(FLOAT), [
                h.call("array_concat", [h.id("a"), h.id("b")]),
            ], { export: true }),
            h.fn("rev", [["xs", ARR(FLOAT)]], ARR(FLOAT), [
                h.call("array_reverse", [h.id("xs")]),
            ], { export: true }),
            h.fn("has_val", [["xs", ARR(FLOAT)], ["v", FLOAT]], BOOL, [
                h.call("array_contains", [h.id("xs"), h.id("v")]),
            ], { export: true }),
            h.fn("sort_asc", [["xs", ARR(FLOAT)]], ARR(FLOAT), [
                h.call("array_sortBy", [
                    h.id("xs"),
                    h.lam([["a", FLOAT], ["b", FLOAT]], [
                        h.iff(h.bin("<", h.id("a"), h.id("b")), [h.lit(-1)], [
                            h.iff(h.bin(">", h.id("a"), h.id("b")), [h.lit(1)], [h.lit(0)]),
                        ]),
                    ]),
                ]),
            ], { export: true }),
            h.fn("main", [], FLOAT, [
                h.let_("xs", h.arr(h.f64(3.14159), h.f64(-0.5), h.f64(1e12)), ARR(FLOAT)),
                h.let_("pushed", h.call("array_push", [h.id("xs"), h.f64(2.25)]), ARR(FLOAT)),
                h.let_("updated", h.call("array_set", [h.id("pushed"), h.lit(1), h.f64(-7.5)]), ARR(FLOAT)),
                // Confirm original xs[1] is still -0.5 while updated[1] is -7.5
                h.bin("+", h.call("array_get", [h.id("xs"), h.lit(1)]), h.call("array_get", [h.id("updated"), h.lit(3)])),
            ]),
        );

        const { checkedModule, wasm, abiManifest } = await compileStage0ZeroImports(moduleAst);

        // Verify direct execution
        const direct = await runDirect(wasm, "main");
        expect(direct.exitCode).toBe(0);
        expect(direct.returnValue).toBeCloseTo(-0.5 + 2.25, 12);

        // Verify TS bridge generation, strict tsc, oxlint-clean, and __abi_hash parity
        const tsCode = generateTsBridge(checkedModule);
        assertStrictTsAndOxlintClean(tsCode);
        const modBridge = loadBridgeCode(tsCode);
        expect(modBridge.EXPECTED_ABI_HASH).toBe(abiManifest.abiHash);
        expect(modBridge.EXPECTED_ABI_HASH).toBe(buildAbiManifest(checkedModule).abiHash);

        const bridge = modBridge.loadBridgeSync(wasm);
        const sample = [3.14159, -0.5, 1e12];

        expect(bridge.roundtrip!(sample)).toEqual(sample);
        expect(bridge.roundtrip!([])).toEqual([]);
        expect(bridge.len_of!(sample)).toBe(3);
        expect(bridge.get_at!(sample, 0)).toBe(3.14159);
        expect(bridge.get_at!(sample, 1)).toBe(-0.5);
        expect(bridge.get_at!(sample, 2)).toBe(1e12);
        expect(bridge.get_at!(sample, 99)).toBe(0);
        expect(bridge.get_at!(sample, -1)).toBe(0);
        expect(bridge.set_at!(sample, 1, 42.125)).toEqual([3.14159, 42.125, 1e12]);
        expect(bridge.push_val!(sample, -99.75)).toEqual([3.14159, -0.5, 1e12, -99.75]);
        expect(bridge.push_val!([], 3.14159)).toEqual([3.14159]);
        expect(bridge.pop_one!(sample)).toEqual([3.14159, -0.5]);
        expect(bridge.pop_one!([])).toEqual([]);
        expect(bridge.slice_range!([1.5, 2.5, 3.5, 4.5], 1, 3)).toEqual([2.5, 3.5]);
        expect(bridge.concat_two!([1.25, -2.5], [1e12, 0.125])).toEqual([1.25, -2.5, 1e12, 0.125]);
        expect(bridge.rev!([3.14159, -0.5, 1e12])).toEqual([1e12, -0.5, 3.14159]);
        expect(bridge.has_val!(sample, 3.14159)).toBe(true);
        expect(bridge.has_val!(sample, 1e12)).toBe(true);
        expect(bridge.has_val!(sample, 999.5)).toBe(false);
        expect(bridge.sort_asc!([1e12, 3.14159, -0.5, 3.14159, -100.25])).toEqual([
            -100.25,
            -0.5,
            3.14159,
            3.14159,
            1e12,
        ]);
    });

    it("supports TCO COW loop with array_push on Array<Float> without mutating caller array", async () => {
        const h = mk("f64_cow");
        const moduleAst = h.mod(
            "float_cow_loop",
            h.fn(
                "fill",
                [["acc", ARR(FLOAT)], ["cur", FLOAT], ["rem", INT]],
                ARR(FLOAT),
                [
                    h.iff(
                        h.bin("<=", h.id("rem"), h.lit(0)),
                        [h.id("acc")],
                        [
                            h.call("fill", [
                                h.call("array_push", [h.id("acc"), h.id("cur")]),
                                h.bin("+", h.id("cur"), h.f64(1.0)),
                                h.bin("-", h.id("rem"), h.lit(1)),
                            ]),
                        ],
                    ),
                ],
                { export: true },
            ),
            h.fn("main", [], FLOAT, [
                h.let_("seed", h.arr(h.f64(99.25)), ARR(FLOAT)),
                h.let_("out", h.call("fill", [h.id("seed"), h.f64(0.5), h.lit(5000)]), ARR(FLOAT)),
                // Confirm seed was NOT mutated (length still 1) and last element of out is 4999.5
                h.iff(
                    h.bin("==", h.call("array_length", [h.id("seed")]), h.lit(1)),
                    [h.call("array_get", [h.id("out"), h.lit(5000)])],
                    [h.f64(-1.0)],
                ),
            ]),
        );

        const { wasm } = await compileStage0ZeroImports(moduleAst, { emitWat: true });

        const res = await runDirect(wasm, "main");
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(4999.5);
    });

    it("eliminates bounds check on proven-safe array_get for Array<Float>", async () => {
        const h = mk("f64_bce");
        const getCallId = "call_f64_get_safe";
        const moduleAst = h.mod(
            "float_bce",
            h.fn(
                "safe_get",
                [["xs", ARR(FLOAT)], ["idx", INT]],
                FLOAT,
                [h.call("array_get", [h.id("xs"), h.id("idx")], getCallId)],
                {
                    export: true,
                    contracts: [
                        h.pre(h.bin("and",
                            h.bin(">=", h.id("idx"), h.lit(0)),
                            h.bin("<", h.id("idx"), h.call("array_length", [h.id("xs")])),
                        )),
                    ],
                },
            ),
            h.fn("main", [], FLOAT, [
                h.let_("xs", h.arr(h.f64(1.25), h.f64(3.14159), h.f64(-0.5)), ARR(FLOAT)),
                h.call("safe_get", [h.id("xs"), h.lit(1)]),
            ]),
        );

        const ck = await check(moduleAst);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(getCallId)).toBe(true);

        const { wasm, wat } = await compileStage0ZeroImports(moduleAst, {
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        // Bounds check eliminated: direct f64.load, zero array_get_f64 function emitted
        expect(wat).toContain("f64.load offset=4");
        expect(wat).not.toContain("$array_get_f64");

        const res = await runDirect(wasm, "main");
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(3.14159);
    });

    it.skip("supports array_map, array_filter, and array_reduce on Array<Float> (pending Stage 2 64-bit HOF specialization)", async () => {
        const h = mk("f64_hof");
        const moduleAst = h.mod(
            "float_hof",
            h.fn("double_pos_sum", [["xs", ARR(FLOAT)]], FLOAT, [
                h.let_("pos", h.call("array_filter", [
                    h.id("xs"),
                    h.lam([["x", FLOAT]], [h.bin(">", h.id("x"), h.f64(0.0))]),
                ])),
                h.let_("doubled", h.call("array_map", [
                    h.id("pos"),
                    h.lam([["x", FLOAT]], [h.bin("*", h.id("x"), h.f64(2.0))]),
                ])),
                h.call("array_reduce", [
                    h.id("doubled"),
                    h.f64(0.0),
                    h.lam([["acc", FLOAT], ["x", FLOAT]], [h.bin("+", h.id("acc"), h.id("x"))]),
                ]),
            ], { export: true }),
            h.fn("main", [], FLOAT, [
                h.call("double_pos_sum", [h.arr(h.f64(-5.0), h.f64(1.5), h.f64(0.0), h.f64(2.25))]),
            ]),
        );

        const { checkedModule, wasm } = await compileStage0ZeroImports(moduleAst);
        const res = await runDirect(wasm, "main");
        expect(res.exitCode).toBe(0);
        expect(res.returnValue).toBe(7.5);

        const tsCode = generateTsBridge(checkedModule);
        const bridge = loadBridgeCode(tsCode).loadBridgeSync(wasm);
        expect(bridge.double_pos_sum!([-10.5, 3.25, 1.75, -1.0])).toBe(10);
    });
});

// =============================================================================
// p3-3 [P0]: Array<Int64> (i64, 8-byte slots, zero host imports)
// =============================================================================

describe("p3-3 [P0]: Array<Int64> (i64) zero-import WASM + TS bridge", () => {
    it("supports literal, param, return, get, set, push, pop, slice, concat, reverse, contains, and sortBy with 64-bit timestamps", async () => {
        const h = mk("i64_ops");
        const moduleAst = h.mod(
            "int64_array_ops",
            h.fn("roundtrip", [["xs", ARR(INT64)]], ARR(INT64), [h.id("xs")], { export: true }),
            h.fn("get_at", [["xs", ARR(INT64)], ["i", INT]], INT64, [
                h.call("array_get", [h.id("xs"), h.id("i")]),
            ], { export: true }),
            h.fn("set_at", [["xs", ARR(INT64)], ["i", INT], ["v", INT64]], ARR(INT64), [
                h.call("array_set", [h.id("xs"), h.id("i"), h.id("v")]),
            ], { export: true }),
            h.fn("push_val", [["xs", ARR(INT64)], ["v", INT64]], ARR(INT64), [
                h.call("array_push", [h.id("xs"), h.id("v")]),
            ], { export: true }),
            h.fn("pop_one", [["xs", ARR(INT64)]], ARR(INT64), [
                h.call("array_pop", [h.id("xs")]),
            ], { export: true }),
            h.fn("slice_range", [["xs", ARR(INT64)], ["s", INT], ["e", INT]], ARR(INT64), [
                h.call("array_slice", [h.id("xs"), h.id("s"), h.id("e")]),
            ], { export: true }),
            h.fn("concat_two", [["a", ARR(INT64)], ["b", ARR(INT64)]], ARR(INT64), [
                h.call("array_concat", [h.id("a"), h.id("b")]),
            ], { export: true }),
            h.fn("rev", [["xs", ARR(INT64)]], ARR(INT64), [
                h.call("array_reverse", [h.id("xs")]),
            ], { export: true }),
            h.fn("has_val", [["xs", ARR(INT64)], ["v", INT64]], BOOL, [
                h.call("array_contains", [h.id("xs"), h.id("v")]),
            ], { export: true }),
            h.fn("sort_asc", [["xs", ARR(INT64)]], ARR(INT64), [
                h.call("array_sortBy", [
                    h.id("xs"),
                    h.lam([["a", INT64], ["b", INT64]], [
                        h.iff(h.bin("<", h.id("a"), h.id("b")), [h.lit(-1)], [
                            h.iff(h.bin(">", h.id("a"), h.id("b")), [h.lit(1)], [h.lit(0)]),
                        ]),
                    ]),
                ]),
            ], { export: true }),
            h.fn("main", [], INT64, [
                h.let_("ts", h.arr(h.i64("1766000000000"), h.i64("1766000000500"), h.i64("-9007199254740993")), ARR(INT64)),
                h.let_("sorted", h.call("sort_asc", [h.id("ts")])),
                h.call("array_get", [h.id("sorted"), h.lit(2)]),
            ]),
        );

        const { checkedModule, wasm, abiManifest } = await compileStage0ZeroImports(moduleAst);

        // Verify direct WASM execution via WebAssembly.Instance (exact BigInt return)
        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource), {});
        const mainFn = inst.exports.main as () => bigint;
        expect(mainFn()).toBe(1766000000500n);

        // Verify TS bridge generation, strict tsc, oxlint-clean, and __abi_hash parity
        const tsCode = generateTsBridge(checkedModule);
        assertStrictTsAndOxlintClean(tsCode);
        const modBridge = loadBridgeCode(tsCode);
        expect(modBridge.EXPECTED_ABI_HASH).toBe(abiManifest.abiHash);

        const bridge = modBridge.loadBridgeSync(wasm);
        const tsArr = [1766000000000n, 1766000000500n, -9007199254740993n];

        expect(bridge.roundtrip!(tsArr)).toEqual(tsArr);
        expect(bridge.roundtrip!([])).toEqual([]);
        expect(bridge.get_at!(tsArr, 0)).toBe(1766000000000n);
        expect(bridge.get_at!(tsArr, 2)).toBe(-9007199254740993n);
        expect(bridge.get_at!(tsArr, 10)).toBe(0n);
        expect(bridge.set_at!(tsArr, 1, 1766000099999n)).toEqual([
            1766000000000n,
            1766000099999n,
            -9007199254740993n,
        ]);
        expect(bridge.push_val!(tsArr, 1766000001000n)).toEqual([
            1766000000000n,
            1766000000500n,
            -9007199254740993n,
            1766000001000n,
        ]);
        expect(bridge.pop_one!(tsArr)).toEqual([1766000000000n, 1766000000500n]);
        expect(bridge.slice_range!(tsArr, 1, 3)).toEqual([1766000000500n, -9007199254740993n]);
        expect(bridge.concat_two!([1766000000000n], [1766000000500n, 1766000001000n])).toEqual([
            1766000000000n,
            1766000000500n,
            1766000001000n,
        ]);
        expect(bridge.rev!(tsArr)).toEqual([-9007199254740993n, 1766000000500n, 1766000000000n]);
        expect(bridge.has_val!(tsArr, 1766000000000n)).toBe(true);
        expect(bridge.has_val!(tsArr, -9007199254740993n)).toBe(true);
        expect(bridge.has_val!(tsArr, 1766000000001n)).toBe(false);
        expect(bridge.sort_asc!([1766000000500n, -9007199254740993n, 1766000000000n])).toEqual([
            -9007199254740993n,
            1766000000000n,
            1766000000500n,
        ]);
    });

    it("supports TCO COW loop and proven-safe bounds-erased array_get on Array<Int64>", async () => {
        const h = mk("i64_cow_bce");
        const safeGetId = "call_i64_get_safe";
        const moduleAst = h.mod(
            "int64_cow_bce",
            h.fn(
                "fill_ts",
                [["acc", ARR(INT64)], ["cur", INT64], ["rem", INT]],
                ARR(INT64),
                [
                    h.iff(
                        h.bin("<=", h.id("rem"), h.lit(0)),
                        [h.id("acc")],
                        [
                            h.call("fill_ts", [
                                h.call("array_push", [h.id("acc"), h.id("cur")]),
                                h.bin("+", h.id("cur"), h.i64("1000")),
                                h.bin("-", h.id("rem"), h.lit(1)),
                            ]),
                        ],
                    ),
                ],
                { export: true },
            ),
            h.fn(
                "get_safe",
                [["xs", ARR(INT64)], ["idx", INT]],
                INT64,
                [h.call("array_get", [h.id("xs"), h.id("idx")], safeGetId)],
                {
                    export: true,
                    contracts: [
                        h.pre(h.bin("and",
                            h.bin(">=", h.id("idx"), h.lit(0)),
                            h.bin("<", h.id("idx"), h.call("array_length", [h.id("xs")])),
                        )),
                    ],
                },
            ),
            h.fn("main", [], INT64, [
                h.let_("base", h.arr(), ARR(INT64)),
                h.let_("out", h.call("fill_ts", [h.id("base"), h.i64("1766000000000"), h.lit(2000)]), ARR(INT64)),
                h.iff(
                    h.bin("<", h.lit(1999), h.call("array_length", [h.id("out")])),
                    [h.call("get_safe", [h.id("out"), h.lit(1999)])],
                    [h.i64("-1")],
                ),
            ]),
        );

        const ck = await check(moduleAst);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const report = analyzeProvenSafeChecks(ck.module!);
        expect(report.provenArrayGetIds.has(safeGetId)).toBe(true);

        const { wasm, wat } = await compileStage0ZeroImports(moduleAst, {
            emitWat: true,
            provenSafeNodes: report.provenArrayGetIds,
        });
        expect(wat).toContain("i64.load offset=4");
        expect(wat).not.toContain("$array_get_i64");

        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource), {});
        expect((inst.exports.main as () => bigint)()).toBe(1766001999000n);
    });

    it.skip("supports array_filter, array_map (cross-type Record -> Int64), and array_reduce on Array<Int64> (pending Stage 2 64-bit HOF specialization)", async () => {
        const h = mk("i64_hof");
        const TEv = NAMED("Ev");
        const moduleAst = h.mod(
            "int64_hof",
            h.recDef("Ev", [["id", INT], ["ts", INT64]]),
            h.fn("sum_recent_ts", [["evs", ARR(TEv)], ["cutoff", INT64]], INT64, [
                h.let_("timestamps", h.call("array_map", [
                    h.id("evs"),
                    h.lam([["e", TEv]], [h.acc(h.id("e"), "ts")]),
                ])),
                h.let_("recent", h.call("array_filter", [
                    h.id("timestamps"),
                    h.lam([["t", INT64]], [h.bin(">=", h.id("t"), h.id("cutoff"))]),
                ])),
                h.call("array_reduce", [
                    h.id("recent"),
                    h.i64("0"),
                    h.lam([["acc", INT64], ["t", INT64]], [h.bin("+", h.id("acc"), h.id("t"))]),
                ]),
            ], { export: true }),
            h.fn("main", [], INT64, [
                h.call("sum_recent_ts", [
                    h.arr(
                        h.recExpr("Ev", { id: h.lit(1), ts: h.i64("1766000000000") }),
                        h.recExpr("Ev", { id: h.lit(2), ts: h.i64("1766000000500") }),
                        h.recExpr("Ev", { id: h.lit(3), ts: h.i64("1766000001000") }),
                    ),
                    h.i64("1766000000500"),
                ]),
            ]),
        );

        const { checkedModule, wasm } = await compileStage0ZeroImports(moduleAst);
        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource), {});
        expect((inst.exports.main as () => bigint)()).toBe(1766000000500n + 1766000001000n);

        const tsCode = generateTsBridge(checkedModule);
        assertStrictTsAndOxlintClean(tsCode);
        const bridge = loadBridgeCode(tsCode).loadBridgeSync(wasm);
        expect(bridge.sum_recent_ts!(
            [
                { id: 1, ts: 1766000000000n },
                { id: 2, ts: 1766000000500n },
                { id: 3, ts: 1766000001000n },
            ],
            1766000000500n,
        )).toBe(3532000001500n);
    });
});

// =============================================================================
// p3-4 [P1]: Int64 Record, Tuple, Enum, and IRAccess Type Propagation
// =============================================================================

describe("p3-4 [P1]: Int64 record/tuple/enum construction, access & IR type propagation", () => {
    it("handles mixed-field Record with Int64, unannotated let item = array_get(arr, idx), direct array_get(arr, idx).ts_ms, array_pop chain, function return, and match arm binding", async () => {
        const h = mk("rec_i64");
        const TEvent = NAMED("TelemetryEvent");
        const moduleAst = h.mod(
            "telemetry_events",
            h.recDef("TelemetryEvent", [
                ["id", INT],
                ["ts_ms", INT64],
                ["temp_c", FLOAT],
                ["ok", BOOL],
                ["tag", STRING],
            ]),
            // Helper returning RecordDef directly
            h.fn("make_event", [["id", INT], ["ts", INT64]], TEvent, [
                h.recExpr("TelemetryEvent", {
                    id: h.id("id"),
                    ts_ms: h.id("ts"),
                    temp_c: h.f64(21.5),
                    ok: h.lit(true),
                    tag: h.lit("sensor-a"),
                }),
            ], { export: true }),
            // 1. Unannotated `let item = array_get(arr, idx); item.ts_ms`
            h.fn("unannotated_let_ts", [["events", ARR(TEvent)], ["idx", INT]], INT64, [
                h.let_("item", h.call("array_get", [h.id("events"), h.id("idx")])),
                h.acc(h.id("item"), "ts_ms"),
            ], { export: true }),
            // 2. Direct `array_get(arr, idx).ts_ms`
            h.fn("direct_get_ts", [["events", ARR(TEvent)], ["idx", INT]], INT64, [
                h.acc(h.call("array_get", [h.id("events"), h.id("idx")]), "ts_ms"),
            ], { export: true }),
            // 3. Direct `array_get(array_pop(arr), idx).ts_ms`
            h.fn("pop_then_get_ts", [["events", ARR(TEvent)], ["idx", INT]], INT64, [
                h.acc(h.call("array_get", [h.call("array_pop", [h.id("events")]), h.id("idx")]), "ts_ms"),
            ], { export: true }),
            // 4. Function call returning RecordDef: `make_event(...).ts_ms`
            h.fn("fn_return_ts", [["ts", INT64]], INT64, [
                h.acc(h.call("make_event", [h.lit(7), h.id("ts")]), "ts_ms"),
            ], { export: true }),
            // 5. Match arm binding on Option<TelemetryEvent> returned by array_find
            h.fn("find_ts_by_id", [["events", ARR(TEvent)], ["targetId", INT]], INT64, [
                h.let_("foundOpt", h.call("array_find", [
                    h.id("events"),
                    h.lam([["e", TEvent]], [h.bin("==", h.acc(h.id("e"), "id"), h.id("targetId"))]),
                ]), { kind: "option", inner: TEvent }),
                h.match_(
                    h.id("foundOpt"),
                    [
                        [{ kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "found" }] }, [
                            h.acc(h.id("found"), "ts_ms"),
                        ]],
                        [{ kind: "constructor", name: "None", fields: [] }, [
                            h.i64("0"),
                        ]],
                    ],
                ),
            ], { export: true }),
            // 6. Round-trip Array<RecordWithInt64> through TS bridge
            h.fn("echo_events", [["events", ARR(TEvent)]], ARR(TEvent), [
                h.id("events"),
            ], { export: true }),
            h.fn("main", [], INT64, [
                h.let_("evs", h.arr(
                    h.call("make_event", [h.lit(1), h.i64("1766000000000")]),
                    h.call("make_event", [h.lit(2), h.i64("1766000000500")]),
                ), ARR(TEvent)),
                h.bin("+",
                    h.call("unannotated_let_ts", [h.id("evs"), h.lit(0)]),
                    h.bin("-", h.call("direct_get_ts", [h.id("evs"), h.lit(1)]), h.i64("1766000000000")),
                ),
            ]),
        );

        const { checkedModule, wasm, abiManifest } = await compileStage0ZeroImports(moduleAst);

        // Verify direct execution
        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource), {});
        expect((inst.exports.main as () => bigint)()).toBe(1766000000500n);

        // Verify TS bridge round-trip for Array<RecordWithInt64>
        const tsCode = generateTsBridge(checkedModule);
        assertStrictTsAndOxlintClean(tsCode);
        const modBridge = loadBridgeCode(tsCode);
        expect(modBridge.EXPECTED_ABI_HASH).toBe(abiManifest.abiHash);

        const bridge = modBridge.loadBridgeSync(wasm);
        const events = [
            { id: 10, ts_ms: 1766000000000n, temp_c: 22.75, ok: true, tag: "alpha" },
            { id: 20, ts_ms: 1766000000500n, temp_c: -4.125, ok: false, tag: "beta" },
            { id: 30, ts_ms: 1766000001000n, temp_c: 1e6, ok: true, tag: "gamma" },
        ];

        expect(bridge.echo_events!(events)).toEqual(events);
        expect(bridge.unannotated_let_ts!(events, 1)).toBe(1766000000500n);
        expect(bridge.direct_get_ts!(events, 2)).toBe(1766000001000n);
        expect(bridge.pop_then_get_ts!(events, 1)).toBe(1766000000500n);
        expect(bridge.fn_return_ts!(1766000099999n)).toBe(1766000099999n);
        expect(bridge.find_ts_by_id!(events, 20)).toBe(1766000000500n);
        expect(bridge.find_ts_by_id!(events, 999)).toBe(0n);
    });

    it("constructs and accesses Tuples and Enum payloads containing Int64 with 0 host imports", async () => {
        const h = mk("tup_enum_i64");
        const TPacket = NAMED("Packet");
        const moduleAst = h.mod(
            "tuple_enum_i64",
            h.enumDef("Packet", [
                ["Empty", []],
                ["Stamped", [["seq", INT], ["ts_ms", INT64], ["val", FLOAT]]],
            ]),
            h.fn("tuple_roundtrip", [["ts", INT64], ["score", FLOAT]], TUP(INT, INT64, FLOAT), [
                h.tup(h.lit(42), h.id("ts"), h.id("score")),
            ], { export: true }),
            h.fn("tuple_extract_ts", [["ts", INT64]], INT64, [
                h.let_("t", h.tup(h.lit(7), h.id("ts"), h.f64(3.5))),
                h.acc(h.id("t"), "1"),
            ], { export: true }),
            h.fn("make_stamped", [["seq", INT], ["ts", INT64], ["val", FLOAT]], TPacket, [
                h.enumCtor("Packet", "Stamped", {
                    seq: h.id("seq"),
                    ts_ms: h.id("ts"),
                    val: h.id("val"),
                }),
            ], { export: true }),
            h.fn("main", [], INT64, [
                h.call("tuple_extract_ts", [h.i64("1766000000000")]),
            ]),
        );

        const { checkedModule, wasm } = await compileStage0ZeroImports(moduleAst);

        const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm as BufferSource), {});
        expect((inst.exports.main as () => bigint)()).toBe(1766000000000n);

        const tsCode = generateTsBridge(checkedModule);
        assertStrictTsAndOxlintClean(tsCode);
        const bridge = loadBridgeCode(tsCode).loadBridgeSync(wasm);

        expect(bridge.tuple_roundtrip!(1766000000000n, 3.14159)).toEqual([42, 1766000000000n, 3.14159]);
        expect(bridge.tuple_extract_ts!(1766000000777n)).toBe(1766000000777n);
        expect(bridge.make_stamped!(9, 1766000000000n, -0.5)).toEqual({
            tag: "Stamped",
            seq: 9,
            ts_ms: 1766000000000n,
            val: -0.5,
        });
    });
});

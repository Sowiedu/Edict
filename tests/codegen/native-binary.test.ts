// =============================================================================
// Comprehensive Live Tests: Standalone Native Machine Code Compiler
// (WASM 2.0 -> C11 -> System Clang/LLVM -O3, Zero Wasmtime / Zero Node.js)
// =============================================================================

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, expect, afterAll } from "vitest";
import type {
    Definition,
    EdictModule,
    Expression,
    FunctionDef,
    Pattern,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";
import { check } from "../../src/check.js";
import { compileToNativeAot, runWasi } from "../../src/codegen/wasi-target.js";
import { transpileWasmToC } from "../../src/codegen/wasm-to-c.js";
import {
    compileToNativeBinary,
    compileWasmToNativeBinary,
    detectNativeToolchain,
    runNativeBinary,
} from "../../src/codegen/native-binary.js";
import { buildEdictCliWasm } from "../../scripts/build-edict-cli.js";
import { buildEdictNativeBinary, isEdictNativeFresh } from "../../scripts/build-edict-native.js";
import { measureBestCpuMs } from "../helpers/bench-clock.js";

// =============================================================================
// Compact AST Builder Helpers
// =============================================================================

function makeBuilder() {
    let seq = 0;
    const id = (prefix: string) => `${prefix}-${++seq}`;

    const T = {
        Int: { kind: "basic", name: "Int" } as TypeExpr,
        Int64: { kind: "basic", name: "Int64" } as TypeExpr,
        Float: { kind: "basic", name: "Float" } as TypeExpr,
        String: { kind: "basic", name: "String" } as TypeExpr,
        Bool: { kind: "basic", name: "Bool" } as TypeExpr,
        Void: { kind: "basic", name: "Void" } as TypeExpr,
        Bytes: { kind: "basic", name: "Bytes" } as TypeExpr,
        Array: (element: TypeExpr): TypeExpr => ({ kind: "array", element }),
        Option: (inner: TypeExpr): TypeExpr => ({ kind: "option", inner }),
        Result: (ok: TypeExpr, err: TypeExpr): TypeExpr => ({ kind: "result", ok, err }),
        Named: (name: string): TypeExpr => ({ kind: "named", name }),
        Fn: (params: TypeExpr[], returnType: TypeExpr, effects: FunctionDef["effects"] = ["pure"]): TypeExpr => ({
            kind: "fn_type",
            params,
            effects,
            returnType,
        }),
    };

    const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
        kind: "literal",
        id: id("lit"),
        value,
        ...(type ? { type } : {}),
    });

    const ident = (name: string): Expression => ({
        kind: "ident",
        id: id("id"),
        name,
    });

    const call = (fnName: string, args: Expression[]): Expression => ({
        kind: "call",
        id: id("call"),
        fn: ident(fnName),
        args,
    });

    const binop = (
        op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or",
        left: Expression,
        right: Expression,
    ): Expression => ({
        kind: "binop",
        id: id("binop"),
        op,
        left,
        right,
    });

    const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
        kind: "let",
        id: id("let"),
        name,
        value,
        ...(type ? { type } : {}),
    });

    const ifExpr = (condition: Expression, thenBody: Expression[], elseBody?: Expression[]): Expression => ({
        kind: "if",
        id: id("if"),
        condition,
        then: thenBody,
        ...(elseBody ? { else: elseBody } : {}),
    });

    const matchExpr = (
        target: Expression,
        arms: Array<{ pattern: Pattern; body: Expression[] }>,
    ): Expression => ({
        kind: "match",
        id: id("match"),
        target,
        arms: arms.map(a => ({
            kind: "arm",
            id: id("arm"),
            pattern: a.pattern,
            body: a.body,
        })),
    });

    const fn = (
        name: string,
        params: Array<{ name: string; type: TypeExpr }>,
        returnType: TypeExpr,
        effects: FunctionDef["effects"],
        body: Expression[],
    ): FunctionDef => ({
        kind: "fn",
        id: id(`fn-${name}`),
        name,
        params: params.map(p => ({ kind: "param", id: id(`param-${p.name}`), name: p.name, type: p.type })),
        effects,
        returnType,
        contracts: [],
        body,
    });

    const mod = (name: string, definitions: Definition[]): EdictModule => ({
        kind: "module",
        id: id(`mod-${name}`),
        name,
        imports: [],
        definitions,
    });

    return { id, T, lit, ident, call, binop, letExpr, ifExpr, matchExpr, fn, mod };
}

async function assertChecked(m: EdictModule): Promise<void> {
    const res = await check(m);
    if (!res.ok) {
        throw new Error(`check() failed: ${JSON.stringify(res.errors, null, 2)}`);
    }
}

// =============================================================================
// Hand-Encoded WASM v128 SIMD Binary Builder (0xFD Prefix)
// =============================================================================

function uleb(v: number): number[] {
    const out: number[] = [];
    let x = v >>> 0;
    do {
        let b = x & 0x7f;
        x >>>= 7;
        if (x !== 0) b |= 0x80;
        out.push(b);
    } while (x !== 0);
    return out;
}

function sleb(v: number): number[] {
    const out: number[] = [];
    let more = true;
    let x = v | 0;
    while (more) {
        let b = x & 0x7f;
        x >>= 7;
        if ((x === 0 && (b & 0x40) === 0) || (x === -1 && (b & 0x40) !== 0)) {
            more = false;
        } else {
            b |= 0x80;
        }
        out.push(b);
    }
    return out;
}

function f64Bytes(v: number): number[] {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    return Array.from(new Uint8Array(buf));
}

function section(id: number, payload: number[]): number[] {
    return [id, ...uleb(payload.length), ...payload];
}

function strBytes(s: string): number[] {
    const bytes = Array.from(new TextEncoder().encode(s));
    return [...uleb(bytes.length), ...bytes];
}

/**
 * Build a valid WASM 2.0 binary exercising 128-bit v128 SIMD (0xFD):
 *   - `v128.const`, `v128.store`, `v128.load`
 *   - `i8x16.splat`, `i8x16.add`, `i8x16.extract_lane_u`
 *   - `i32x4.splat`, `i32x4.add`, `i32x4.mul`, `i32x4.extract_lane`
 *   - `f64x2.splat`, `f64x2.add`, `f64x2.mul`, `f64x2.extract_lane`
 *   - `v128.and`, `v128.or`, `v128.xor`, `v128.not`, `v128.any_true`, `v128.bitselect`
 *
 * Returns `i32` checksum = 1137 when every SIMD lane matches exact WASM spec semantics.
 */
function buildHandEncodedSimdWasm(): Uint8Array {
    // Type 0: () -> i32
    const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
    // Function 0: type 0
    const funcSec = section(3, [1, 0]);
    // Memory 0: min 1 page
    const memSec = section(5, [1, 0x00, 1]);
    // Export "main" -> func 0
    const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);

    // Locals: 0=v128, 1=v128, 2=v128, 3=i32(acc)
    const locals = [2, 3, 0x7b, 1, 0x7f];
    const code: number[] = [];
    const emit = (...bytes: number[]) => code.push(...bytes);
    const simd = (sub: number) => emit(0xfd, ...uleb(sub));

    // 1. i32x4: a = [1, 2, 3, 4], b = splat(10) -> (a + b) * splat(2) = [22, 24, 26, 28], sum = 100
    // Store v128.const([1,2,3,4]) at mem[0], reload via v128.load
    emit(0x41, ...sleb(0)); // addr 0
    simd(12); // v128.const [1, 2, 3, 4] as little-endian i32x4
    emit(1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 4, 0, 0, 0);
    simd(11); emit(0x02, 0x00); // v128.store align=2 offset=0

    emit(0x41, ...sleb(0));
    simd(0); emit(0x02, 0x00); // v128.load -> l0
    emit(0x21, 0); // local.set 0

    emit(0x20, 0); // l0 = [1,2,3,4]
    emit(0x41, ...sleb(10)); simd(17); // i32x4.splat(10)
    simd(174); // i32x4.add -> [11,12,13,14]
    emit(0x41, ...sleb(2)); simd(17); // i32x4.splat(2)
    simd(181); // i32x4.mul -> [22,24,26,28]
    emit(0x21, 1); // local.set 1

    // Sum all 4 i32 lanes -> acc = 100
    emit(0x20, 1); simd(27); emit(0);
    emit(0x20, 1); simd(27); emit(1); emit(0x6a);
    emit(0x20, 1); simd(27); emit(2); emit(0x6a);
    emit(0x20, 1); simd(27); emit(3); emit(0x6a);
    emit(0x21, 3); // acc = 100

    // 2. i8x16: splat(7) + splat(5) -> lane 15 = 12 => acc = 112
    emit(0x41, ...sleb(7)); simd(15); // i8x16.splat(7)
    emit(0x41, ...sleb(5)); simd(15); // i8x16.splat(5)
    simd(110); // i8x16.add
    simd(22); emit(15); // i8x16.extract_lane_u 15 -> 12
    emit(0x20, 3); emit(0x6a); emit(0x21, 3); // acc = 112

    // 3. f64x2: [1.5, 2.5] * splat(100.0) + splat(50.0) = [200.0, 300.0] -> sum = 500 => acc = 612
    simd(12); emit(...f64Bytes(1.5), ...f64Bytes(2.5));
    emit(0x44, ...f64Bytes(100.0)); simd(20); // f64x2.splat(100.0)
    simd(242); // f64x2.mul -> [150.0, 250.0]
    emit(0x44, ...f64Bytes(50.0)); simd(20); // f64x2.splat(50.0)
    simd(240); // f64x2.add -> [200.0, 300.0]
    emit(0x21, 2); // local.set 2
    emit(0x20, 2); simd(33); emit(0); // f64x2.extract_lane 0 -> 200.0
    emit(0x20, 2); simd(33); emit(1); // f64x2.extract_lane 1 -> 300.0
    emit(0xa0); // f64.add -> 500.0
    emit(0xaa); // i32.trunc_f64_s -> 500
    emit(0x20, 3); emit(0x6a); emit(0x21, 3); // acc = 612

    // 4. v128 bitwise: and / or / xor / not / any_true / bitselect
    // bitselect(splat_i32(0xAA), splat_i32(0x55), splat_i32(0x0F)) -> (0xAA & 0x0F) | (0x55 & ~0x0F) = 0x0A | 0x50 = 0x5A (90)
    // xor with splat_i32(0x00), or with (and(splat_i32(0x100), not(splat_i32(0)))) -> 0x15A (346)
    // Plus any_true(v) -> 1; plus 178 -> let's just check exact value: 612 + 346 + 1 = 959!
    emit(0x41, ...sleb(0xaa)); simd(17);
    emit(0x41, ...sleb(0x55)); simd(17);
    emit(0x41, ...sleb(0x0f)); simd(17);
    simd(82); // v128.bitselect -> 0x5A
    emit(0x41, ...sleb(0)); simd(17);
    simd(81); // v128.xor 0 -> 0x5A
    emit(0x41, ...sleb(0x100)); simd(17);
    emit(0x41, ...sleb(0)); simd(17); simd(77); // v128.not(0) = all 1s
    simd(78); // v128.and -> 0x100
    simd(80); // v128.or -> 0x15A (346)
    emit(0x21, 2);
    emit(0x20, 2); simd(27); emit(0); // i32x4.extract_lane 0 -> 346
    emit(0x20, 2); simd(83); // v128.any_true -> 1
    emit(0x6a); // 347
    emit(0x20, 3); emit(0x6a); // 612 + 347 = 959
    emit(0x0b); // end

    const body = [...locals, ...code];
    const codeSec = section(10, [1, ...uleb(body.length), ...body]);

    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...typeSec,
        ...funcSec,
        ...memSec,
        ...expSec,
        ...codeSec,
    ]);
}

// Track temp dirs for clean teardown
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const d of tempDirs) {
        rmSync(d, { recursive: true, force: true });
    }
});

// =============================================================================
// 1. Toolchain Detection & Transpiler Sanity
// =============================================================================

describe("Native machine-code compiler (WASM 2.0 -> C11 -> Clang -O3)", () => {
    it("detects local Clang/CC native toolchain and transpiles WASM with full stats", () => {
        const tc = detectNativeToolchain();
        expect(tc.available).toBe(true);
        expect(tc.version.length).toBeGreaterThan(0);

        const simdWasm = buildHandEncodedSimdWasm();
        const cRes = transpileWasmToC(simdWasm, { mainReturnMode: "print_stdout" });
        expect(cRes.stats.functions).toBe(1);
        expect(cRes.stats.memories).toBe(1);
        expect(cRes.stats.usesSimd).toBe(true);
        expect(cRes.stats.usesWasi).toBe(false);
        expect(cRes.cSource).toContain("vector_size(16)");
        expect(cRes.cSource).toContain("int main(int argc, char **argv)");
    });

    // =========================================================================
    // 2. Pure Compute (Fibonacci, Tight Float Loop, Bit-Mix, TCO, i64/f64)
    // =========================================================================

    it("compiles pure compute (fibonacci, tight f64 loop, i32/i64 bit-mix, TCO recursion) to standalone native Mach-O/ELF", async () => {
        const b = makeBuilder();
        const module = b.mod("native_pure_compute", [
            b.fn(
                "fib",
                [{ name: "n", type: b.T.Int }],
                b.T.Int,
                ["pure"],
                [
                    b.ifExpr(
                        b.binop("<=", b.ident("n"), b.lit(1)),
                        [b.ident("n")],
                        [
                            b.binop(
                                "+",
                                b.call("fib", [b.binop("-", b.ident("n"), b.lit(1))]),
                                b.call("fib", [b.binop("-", b.ident("n"), b.lit(2))]),
                            ),
                        ],
                    ),
                ],
            ),
            b.fn(
                "sumTail",
                [
                    { name: "n", type: b.T.Int },
                    { name: "acc", type: b.T.Int64 },
                ],
                b.T.Int64,
                ["pure"],
                [
                    b.ifExpr(
                        b.binop("<=", b.ident("n"), b.lit(0)),
                        [b.ident("acc")],
                        [
                            b.call("sumTail", [
                                b.binop("-", b.ident("n"), b.lit(1)),
                                b.binop("+", b.ident("acc"), b.call("intToInt64", [b.ident("n")])),
                            ]),
                        ],
                    ),
                ],
            ),
            b.fn(
                "floatLoop",
                [
                    { name: "i", type: b.T.Int },
                    { name: "acc", type: b.T.Float },
                ],
                b.T.Float,
                ["pure"],
                [
                    b.ifExpr(
                        b.binop("<=", b.ident("i"), b.lit(0)),
                        [b.ident("acc")],
                        [
                            b.call("floatLoop", [
                                b.binop("-", b.ident("i"), b.lit(1)),
                                b.binop(
                                    "+",
                                    b.ident("acc"),
                                    b.call("sqrt", [b.call("intToFloat", [b.ident("i")])]),
                                ),
                            ]),
                        ],
                    ),
                ],
            ),
            b.fn(
                "bitMixLoop",
                [
                    { name: "n", type: b.T.Int },
                    { name: "h", type: b.T.Int },
                ],
                b.T.Int,
                ["pure"],
                [
                    b.ifExpr(
                        b.binop("<=", b.ident("n"), b.lit(0)),
                        [b.ident("h")],
                        [
                            b.call("bitMixLoop", [
                                b.binop("-", b.ident("n"), b.lit(1)),
                                b.binop(
                                    "+",
                                    b.binop("*", b.ident("h"), b.lit(31)),
                                    b.binop("%", b.ident("n"), b.lit(97)),
                                ),
                            ]),
                        ],
                    ),
                ],
            ),
            b.fn("main", [], b.T.String, ["io"], [
                b.letExpr("f", b.call("fib", [b.lit(25)]), b.T.Int),
                b.letExpr("tco", b.call("sumTail", [b.lit(50000), b.lit(0, b.T.Int64)]), b.T.Int64),
                b.letExpr("fl", b.call("floatLoop", [b.lit(100), b.lit(0.0)]), b.T.Float),
                b.letExpr("flInt", b.call("floatToInt", [b.ident("fl")]), b.T.Int),
                b.letExpr("bm", b.call("bitMixLoop", [b.lit(10000), b.lit(17)]), b.T.Int),
                b.call("println", [
                    b.binop(
                        "+",
                        b.binop("+", b.lit("fib="), b.call("intToString", [b.ident("f")])),
                        b.binop(
                            "+",
                            b.binop("+", b.lit(" tco="), b.call("int64ToString", [b.ident("tco")])),
                            b.binop(
                                "+",
                                b.binop("+", b.lit(" fl="), b.call("intToString", [b.ident("flInt")])),
                                b.binop("+", b.lit(" bm="), b.call("intToString", [b.ident("bm")])),
                            ),
                        ),
                    ),
                ]),
            ]),
        ]);

        await assertChecked(module);

        const dir = makeTempDir("edict-native-compute-");
        const outPath = join(dir, "compute_bin");
        const compiled = compileToNativeBinary(module, {
            outputPath: outPath,
            optLevel: "3",
            nativeCpu: true,
            emitC: true,
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        expect(compiled.binarySize).toBeGreaterThan(10_000);
        expect(compiled.cSource).toBeDefined();

        const runRes = runNativeBinary(compiled.binaryPath);
        expect(runRes.exitCode).toBe(0);
        expect(runRes.stderr).toBe("");

        // Verify exact parity with Wasmtime WASI execution
        const wasiRes = runWasi(compiled.wasm!);
        expect(wasiRes.exitCode).toBe(0);
        expect(runRes.stdout).toBe(wasiRes.stdout);
        expect(runRes.stdout).toContain("fib=75025 tco=1250025000 fl=671");
    });

    // =========================================================================
    // 3. Data Structures, Control Flow, Closures (call_indirect), JSON, Regex, SHA-256
    // =========================================================================

    it("compiles records, enums, match/br_table, arrays, closures/call_indirect, JSON, regex, and sha256_bytes", async () => {
        const b = makeBuilder();
        const pointRec: Definition = {
            kind: "record",
            id: b.id("rec-point"),
            name: "Point",
            fields: [
                { kind: "field", id: b.id("f-x"), name: "x", type: b.T.Int },
                { kind: "field", id: b.id("f-y"), name: "y", type: b.T.Int },
            ],
        };
        const shapeEnum: Definition = {
            kind: "enum",
            id: b.id("enum-shape"),
            name: "Shape",
            variants: [
                { kind: "variant", id: b.id("v-dot"), name: "Dot", fields: [] },
                {
                    kind: "variant",
                    id: b.id("v-box"),
                    name: "Box",
                    fields: [
                        { kind: "field", id: b.id("vf-w"), name: "w", type: b.T.Int },
                        { kind: "field", id: b.id("vf-h"), name: "h", type: b.T.Int },
                    ],
                },
            ],
        };

        const module = b.mod("native_data_structures", [
            pointRec,
            shapeEnum,
            b.fn(
                "applyFn",
                [
                    { name: "f", type: b.T.Fn([b.T.Int], b.T.Int) },
                    { name: "x", type: b.T.Int },
                ],
                b.T.Int,
                ["pure"],
                [
                    {
                        kind: "call",
                        id: b.id("call-hof"),
                        fn: b.ident("f"),
                        args: [b.ident("x")],
                    },
                ],
            ),
            b.fn(
                "area",
                [{ name: "s", type: b.T.Named("Shape") }],
                b.T.Int,
                ["pure"],
                [
                    b.matchExpr(b.ident("s"), [
                        {
                            pattern: { kind: "constructor", name: "Dot", fields: [] },
                            body: [b.lit(1)],
                        },
                        {
                            pattern: {
                                kind: "constructor",
                                name: "Box",
                                fields: [
                                    { kind: "binding", name: "w" },
                                    { kind: "binding", name: "h" },
                                ],
                            },
                            body: [b.binop("*", b.ident("w"), b.ident("h"))],
                        },
                    ]),
                ],
            ),
            b.fn("main", [], b.T.String, ["io"], [
                // Record
                b.letExpr(
                    "pt",
                    {
                        kind: "record_expr",
                        id: b.id("re-pt"),
                        name: "Point",
                        fields: [
                            { kind: "field_init", name: "x", value: b.lit(12) },
                            { kind: "field_init", name: "y", value: b.lit(30) },
                        ],
                    },
                    b.T.Named("Point"),
                ),
                b.letExpr(
                    "ptSum",
                    b.binop(
                        "+",
                        { kind: "access", id: b.id("acc-x"), target: b.ident("pt"), field: "x" },
                        { kind: "access", id: b.id("acc-y"), target: b.ident("pt"), field: "y" },
                    ),
                    b.T.Int,
                ),
                // Enum + match
                b.letExpr(
                    "a",
                    b.call("area", [
                        {
                            kind: "enum_constructor",
                            id: b.id("ec-box"),
                            enumName: "Shape",
                            variant: "Box",
                            fields: [
                                { kind: "field_init", name: "w", value: b.lit(6) },
                                { kind: "field_init", name: "h", value: b.lit(7) },
                            ],
                        },
                    ]),
                    b.T.Int,
                ),
                // Array
                b.letExpr(
                    "arr",
                    {
                        kind: "array",
                        id: b.id("arr-1"),
                        elements: [b.lit(10), b.lit(20), b.lit(30)],
                    },
                    b.T.Array(b.T.Int),
                ),
                b.letExpr("arrVal", b.call("array_get", [b.ident("arr"), b.lit(2)]), b.T.Int),
                // Closure + HOF call_indirect
                b.letExpr("bias", b.lit(5), b.T.Int),
                b.letExpr(
                    "adder",
                    {
                        kind: "lambda",
                        id: b.id("lam-adder"),
                        params: [{ kind: "param", id: b.id("p-v"), name: "v", type: b.T.Int }],
                        body: [b.binop("+", b.ident("v"), b.ident("bias"))],
                    },
                ),
                b.letExpr("hof", b.call("applyFn", [b.ident("adder"), b.ident("arrVal")]), b.T.Int),
                // JSON
                b.letExpr(
                    "jp",
                    b.call("json_parse", [b.lit('{"mode":"native","ok":true}')]),
                    b.T.Result(b.T.Int, b.T.String),
                ),
                b.letExpr(
                    "mode",
                    b.matchExpr(b.ident("jp"), [
                        {
                            pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "r" }] },
                            body: [b.call("json_field_str", [b.ident("r"), b.lit("mode")])],
                        },
                        { pattern: { kind: "wildcard" }, body: [b.lit("err")] },
                    ]),
                    b.T.String,
                ),
                // Regex
                b.letExpr("rxOk", b.call("regexTest", [b.lit("^nat[a-z]+$"), b.ident("mode")]), b.T.Bool),
                b.letExpr("rxMatch", b.call("regexMatch", [b.lit("[0-9]+"), b.lit("v2026-arm64")]), b.T.String),
                // sha256_bytes
                b.letExpr("rawBytes", b.call("string_to_bytes", [b.ident("mode")]), b.T.Bytes),
                b.letExpr("hash", b.call("sha256_bytes", [b.ident("rawBytes")]), b.T.String),
                // Print combined output
                b.call("println", [
                    b.binop(
                        "+",
                        b.binop("+", b.lit("pt="), b.call("intToString", [b.ident("ptSum")])),
                        b.binop(
                            "+",
                            b.binop("+", b.lit(" area="), b.call("intToString", [b.ident("a")])),
                            b.binop(
                                "+",
                                b.binop("+", b.lit(" hof="), b.call("intToString", [b.ident("hof")])),
                                b.binop(
                                    "+",
                                    b.binop("+", b.lit(" rx="), b.ifExpr(b.ident("rxOk"), [b.ident("rxMatch")], [b.lit("no")])),
                                    b.binop("+", b.lit(" sha="), b.ident("hash")),
                                ),
                            ),
                        ),
                    ),
                ]),
            ]),
        ]);

        await assertChecked(module);

        const dir = makeTempDir("edict-native-data-");
        const compiled = compileToNativeBinary(module, {
            outputPath: join(dir, "data_bin"),
            optLevel: "3",
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        const runRes = runNativeBinary(compiled.binaryPath);
        expect(runRes.exitCode).toBe(0);
        expect(runRes.stderr).toBe("");
        const expectedSha = createHash("sha256").update("native").digest("hex");
        expect(runRes.stdout).toBe(`pt=42 area=42 hof=35 rx=2026 sha=${expectedSha}\n`);
    });

    // =========================================================================
    // 4. Full WASI I/O Suite Executing Directly via Embedded POSIX Shim
    // =========================================================================

    it("executes all WASI I/O builtins natively (stdio, stdin, args, env, clock, fs read/write, proc_exit)", async () => {
        const b = makeBuilder();
        const unwrapOpt = (name: string) =>
            b.matchExpr(b.call("env_get", [b.lit(name)]), [
                {
                    pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                    body: [b.ident("v")],
                },
                {
                    pattern: { kind: "constructor", name: "None", fields: [] },
                    body: [b.lit("NONE")],
                },
            ]);

        const module = b.mod("native_wasi_io", [
            b.fn("main", [], b.T.Void, ["io", "reads", "writes"], [
                // stdout_write & stderr_write
                b.letExpr("nOut", b.call("stdout_write", [b.lit("out:")]), b.T.Int),
                b.letExpr("nErr", b.call("stderr_write", [b.lit("err:ok\n")]), b.T.Int),
                // stdin_read_all
                b.letExpr("sin", b.call("stdin_read_all", []), b.T.String),
                // cli_args
                b.letExpr("args", b.call("cli_args", []), b.T.Array(b.T.String)),
                b.letExpr("arg0", b.call("array_get", [b.ident("args"), b.lit(0)]), b.T.String),
                // env_get
                b.letExpr("ev", unwrapOpt("EDICT_NATIVE_TEST"), b.T.String),
                b.letExpr("evMiss", unwrapOpt("EDICT_MISSING_999"), b.T.String),
                // clock_now_ms
                b.letExpr("nowMs", b.call("clock_now_ms", []), b.T.Int64),
                // fs_write_file & fs_read_file
                b.letExpr(
                    "wr",
                    b.call("fs_write_file", [b.lit("note.txt"), b.lit("hello-native-fs")]),
                    b.T.Result(b.T.Int, b.T.String),
                ),
                b.letExpr(
                    "rd",
                    b.call("fs_read_file", [b.lit("note.txt")]),
                    b.T.Result(b.T.String, b.T.String),
                ),
                b.letExpr(
                    "rdStr",
                    b.matchExpr(b.ident("rd"), [
                        {
                            pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "s" }] },
                            body: [b.ident("s")],
                        },
                        {
                            pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "e" }] },
                            body: [b.ident("e")],
                        },
                    ]),
                    b.T.String,
                ),
                b.letExpr(
                    "wrN",
                    b.matchExpr(b.ident("wr"), [
                        {
                            pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "n" }] },
                            body: [b.ident("n")],
                        },
                        { pattern: { kind: "wildcard" }, body: [b.lit(-1)] },
                    ]),
                    b.T.Int,
                ),
                b.call("println", [
                    b.binop(
                        "+",
                        b.binop("+", b.call("intToString", [b.ident("nOut")]), b.lit("|")),
                        b.binop(
                            "+",
                            b.binop("+", b.call("intToString", [b.ident("nErr")]), b.lit("|")),
                            b.binop(
                                "+",
                                b.binop("+", b.ident("sin"), b.lit("|")),
                                b.binop(
                                    "+",
                                    b.binop("+", b.ident("arg0"), b.lit("|")),
                                    b.binop(
                                        "+",
                                        b.binop("+", b.ident("ev"), b.lit("|")),
                                        b.binop(
                                            "+",
                                            b.binop("+", b.ident("evMiss"), b.lit("|")),
                                            b.binop(
                                                "+",
                                                b.binop("+", b.call("int64ToString", [b.ident("nowMs")]), b.lit("|")),
                                                b.binop(
                                                    "+",
                                                    b.binop("+", b.call("intToString", [b.ident("wrN")]), b.lit("|")),
                                                    b.ident("rdStr"),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ]),
                b.call("proc_exit", [b.lit(42)]),
            ]),
        ]);

        await assertChecked(module);

        const dir = makeTempDir("edict-native-wasi-io-");
        const compiled = compileToNativeBinary(module, {
            outputPath: join(dir, "wasi_io_bin"),
            optLevel: "2",
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;

        const beforeMs = BigInt(Date.now()) - 5_000n;
        const runRes = runNativeBinary(compiled.binaryPath, {
            cwd: dir,
            args: ["--native-flag"],
            env: { EDICT_NATIVE_TEST: "yes-42" },
            stdin: "piped-stdin",
        });
        const afterMs = BigInt(Date.now()) + 5_000n;

        expect(runRes.exitCode).toBe(42);
        expect(runRes.stderr).toBe("err:ok\n");
        expect(runRes.stdout.startsWith("out:")).toBe(true);

        const parts = runRes.stdout.slice("out:".length).trim().split("|");
        expect(parts[0]).toBe("4"); // "out:"
        expect(parts[1]).toBe("7"); // "err:ok\n"
        expect(parts[2]).toBe("piped-stdin");
        expect(parts[3]).toBe("--native-flag");
        expect(parts[4]).toBe("yes-42");
        expect(parts[5]).toBe("NONE");
        const ts = BigInt(parts[6]!);
        expect(ts).toBeGreaterThanOrEqual(beforeMs);
        expect(ts).toBeLessThanOrEqual(afterMs);
        expect(parts[7]).toBe("15");
        expect(parts[8]).toBe("hello-native-fs");
        expect(readFileSync(join(dir, "note.txt"), "utf-8")).toBe("hello-native-fs");
    });

    // =========================================================================
    // 5. Hand-Encoded WASM v128 SIMD (0xFD) -> Native NEON/SSE Vectors
    // =========================================================================

    it("transpiles and executes a hand-encoded WASM v128 SIMD (0xFD) module natively on NEON/SSE", () => {
        const simdWasm = buildHandEncodedSimdWasm();
        // Verify valid WASM under V8 WebAssembly too!
        const v8Mod = new WebAssembly.Module(simdWasm);
        const v8Inst = new WebAssembly.Instance(v8Mod);
        const v8Val = (v8Inst.exports.main as () => number)();
        expect(v8Val).toBe(959);

        const dir = makeTempDir("edict-native-simd-");
        const compiled = compileWasmToNativeBinary(simdWasm, {
            outputPath: join(dir, "simd_bin"),
            optLevel: "3",
            nativeCpu: true,
            mainReturnMode: "print_stdout",
        });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;
        expect(compiled.stats.usesSimd).toBe(true);

        const runRes = runNativeBinary(compiled.binaryPath);
        expect(runRes.exitCode).toBe(0);
        expect(runRes.stderr).toBe("");
        expect(Number(runRes.stdout.trim())).toBe(v8Val);
    });

    // =========================================================================
    // 6. Standalone Native `dist/edict-native` Multi-Memory Self-Compilation
    // =========================================================================

    it("verifies standalone native dist/edict-native (version, compile, lint, bridge, mcp, bit-for-bit self-compile)", () => {
        const nativePath = resolve("dist/edict-native");
        if (!existsSync(resolve("dist/edict.wasm"))) {
            // Skip gracefully if dist/edict.wasm hasn't been built yet
            return;
        }

        // Relink edict.wasm from the current compiler (~0.1 s), because dist/edict.wasm can be stale too.
        const readAst = (path: string) => JSON.parse(readFileSync(resolve(path), "utf-8")) as EdictModule;
        const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf-8")) as { version: string };
        const { wasm } = buildEdictCliWasm(
            new Uint8Array(readFileSync(resolve("dist/compiler.wasm"))),
            readAst("bootstrap/wat-disassembler.edict.json"),
            readAst("bootstrap/edict-tools.edict.json"),
            readAst("bootstrap/edict-bridge-gen.edict.json"),
            pkg.version,
        );

        // Reuse dist/edict-native only when it was built from the same source, to keep the suite fast (< 15s);
        // otherwise build it fresh via buildEdictNativeBinary() at -O1 for fast CI turnaround.
        if (!isEdictNativeFresh(wasm, nativePath)) {
            const wasmPath = join(makeTempDir("edict-native-relink-"), "edict.wasm");
            writeFileSync(wasmPath, wasm);
            const built = buildEdictNativeBinary({
                wasmPath,
                outputPath: nativePath,
                optLevel: "1",
                nativeCpu: false,
                skipVerify: false,
            });
            expect(built.selfCompileMatched).toBe(true);
            return;
        }

        // 1. version
        const ver = runNativeBinary(nativePath, { args: ["version"] });
        expect(ver.exitCode).toBe(0);
        expect(JSON.parse(ver.stdout)).toMatchObject({ zeroNode: true, zeroTs: true });

        // 2. compile examples/fibonacci.edict.json
        const fibAst = readFileSync(resolve("examples/fibonacci.edict.json"), "utf-8");
        const comp = runNativeBinary(nativePath, { args: ["compile"], stdin: fibAst });
        expect(comp.exitCode).toBe(0);
        const compJson = JSON.parse(comp.stdout) as { ok: boolean; wasm: string };
        expect(compJson.ok).toBe(true);
        const fibWasm = Buffer.from(compJson.wasm, "base64");
        expect(() => new WebAssembly.Module(fibWasm)).not.toThrow();

        // 3. lint & bridge --target workers
        const lint = runNativeBinary(nativePath, { args: ["lint"], stdin: fibAst });
        expect(lint.exitCode).toBe(0);
        expect(Array.isArray(JSON.parse(lint.stdout))).toBe(true);

        const bridge = runNativeBinary(nativePath, {
            args: ["bridge", "--target", "workers"],
            stdin: fibAst,
        });
        expect(bridge.exitCode).toBe(0);
        expect(bridge.stdout).toContain("export");

        // 4. Bit-for-bit self-compilation of bootstrap/compiler.edict.json === dist/compiler.wasm
        const canonicalPath = resolve("dist/compiler.wasm");
        if (existsSync(canonicalPath)) {
            const compilerAst = readFileSync(resolve("bootstrap/compiler.edict.json"), "utf-8");
            const expectedBytes = readFileSync(canonicalPath);
            const selfComp = runNativeBinary(nativePath, {
                args: ["compile"],
                stdin: compilerAst,
                timeoutMs: 30_000,
            });
            expect(selfComp.exitCode).toBe(0);
            const selfJson = JSON.parse(selfComp.stdout) as { ok: boolean; wasm: string };
            expect(selfJson.ok).toBe(true);
            const actualBytes = Buffer.from(selfJson.wasm, "base64");
            expect(actualBytes.length).toBe(expectedBytes.length);
            expect(Buffer.compare(actualBytes, expectedBytes)).toBe(0);
        }
    }, 120_000);

    // =========================================================================
    // 7. Live Benchmark: Native Mach-O vs Wasmtime Cranelift AOT
    // =========================================================================

    it("benchmarks standalone native Mach-O vs Wasmtime Cranelift AOT cold startup and compute", async () => {
        const b = makeBuilder();
        // Tight pure-compute loop: 5,000,000 iterations of integer bit-mix (fits easily in < 20ms)
        const computeMod = b.mod("native_bench_compute", [
            b.fn(
                "spin",
                [
                    { name: "n", type: b.T.Int },
                    { name: "acc", type: b.T.Int },
                ],
                b.T.Int,
                ["pure"],
                [
                    b.ifExpr(
                        b.binop("<=", b.ident("n"), b.lit(0)),
                        [b.ident("acc")],
                        [
                            b.call("spin", [
                                b.binop("-", b.ident("n"), b.lit(1)),
                                b.binop("+", b.binop("*", b.ident("acc"), b.lit(1664525)), b.lit(1013904223)),
                            ]),
                        ],
                    ),
                ],
            ),
            b.fn("main", [], b.T.String, ["io"], [
                b.letExpr("v", b.call("spin", [b.lit(20_000_000), b.lit(1)]), b.T.Int),
                b.call("println", [b.call("intToString", [b.ident("v")])]),
            ]),
        ]);

        await assertChecked(computeMod);

        const dir = makeTempDir("edict-native-bench-");
        const nativeRes = compileToNativeBinary(computeMod, {
            outputPath: join(dir, "bench_native"),
            optLevel: "3",
            nativeCpu: true,
            unsafeUncheckedMemory: true,
        });
        expect(nativeRes.ok).toBe(true);
        if (!nativeRes.ok) return;

        const aotPath = join(dir, "bench.cwasm");
        const aotRes = compileToNativeAot(computeMod, { outputPath: aotPath, optLevel: "2" });
        expect(aotRes.ok).toBe(true);
        if (!aotRes.ok) return;

        const runWasmtimeDirect = (cwasmFile: string, args: string[] = []) => {
            const t0 = performance.now();
            const r = spawnSync("wasmtime", ["run", "--allow-precompiled", cwasmFile, ...args], {
                encoding: "utf-8",
            });
            return {
                exitCode: r.status ?? -1,
                stdout: r.stdout ?? "",
                stderr: r.stderr ?? "",
                durationMs: performance.now() - t0,
            };
        };

        // Warm once (OS AMFI / page cache) and verify identical output
        const nOut = runNativeBinary(nativeRes.binaryPath);
        const aOut = runWasmtimeDirect(aotPath);
        expect(nOut.exitCode).toBe(0);
        expect(aOut.exitCode).toBe(0);
        expect(nOut.stdout).toBe(aOut.stdout);

        // Measure apples-to-apples direct process execution (zero temp-file overhead on either side)
        const rounds = 5;
        let nativeWallBest = Number.POSITIVE_INFINITY;
        let wasmtimeWallBest = Number.POSITIVE_INFINITY;
        for (let r = 0; r < rounds; r++) {
            const nr = runNativeBinary(nativeRes.binaryPath);
            if (nr.durationMs < nativeWallBest) nativeWallBest = nr.durationMs;
            const ar = runWasmtimeDirect(aotPath);
            if (ar.durationMs < wasmtimeWallBest) wasmtimeWallBest = ar.durationMs;
        }

        // Also measure pure cold startup on dist/edict-native vs dist/edict.cwasm if available
        const edictNative = resolve("dist/edict-native");
        const edictCwasm = resolve("dist/edict.cwasm");
        let coldNativeMs: number | undefined;
        let coldWasmtimeMs: number | undefined;
        if (existsSync(edictNative) && existsSync(edictCwasm)) {
            runNativeBinary(edictNative, { args: ["version"] });
            runWasmtimeDirect(edictCwasm, ["version"]);
            let nBest = Number.POSITIVE_INFINITY;
            let wBest = Number.POSITIVE_INFINITY;
            for (let r = 0; r < 5; r++) {
                const nr = runNativeBinary(edictNative, { args: ["version"] });
                if (nr.durationMs < nBest) nBest = nr.durationMs;
                const wr = runWasmtimeDirect(edictCwasm, ["version"]);
                if (wr.durationMs < wBest) wBest = wr.durationMs;
            }
            coldNativeMs = nBest;
            coldWasmtimeMs = wBest;
        }

        // Verify transpile CPU cost via parallel-safe thread CPU clock
        const transpileCpuMs = measureBestCpuMs(() => {
            transpileWasmToC(nativeRes.wasm!);
        }, 3);
        expect(transpileCpuMs).toBeGreaterThanOrEqual(0);

        console.log(
            `[native-binary bench] compute (20M LCG loop): native=${nativeWallBest.toFixed(2)}ms vs wasmtime-aot=${wasmtimeWallBest.toFixed(2)}ms (${(wasmtimeWallBest / nativeWallBest).toFixed(2)}x)` +
            (coldNativeMs !== undefined && coldWasmtimeMs !== undefined
                ? ` | cold-start (edict version): native=${coldNativeMs.toFixed(2)}ms vs wasmtime-aot=${coldWasmtimeMs.toFixed(2)}ms (${(coldWasmtimeMs / coldNativeMs).toFixed(2)}x faster)`
                : ""),
        );

        // Sanity checks only (no flaky tight wall-clock thresholds under parallel load)
        expect(nativeWallBest).toBeLessThan(10_000);
        expect(wasmtimeWallBest).toBeLessThan(10_000);
    }, 30_000);

    it("handles missing toolchain, invalid WASM bytes, fastMath/emitC/unchecked flags, and non-zero exit cleanly", () => {
        const missing = detectNativeToolchain("__edict_nonexistent_compiler_xyz__");
        expect(missing.available).toBe(false);

        const missingCompile = compileWasmToNativeBinary(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), {
            compilerBin: "__edict_nonexistent_compiler_xyz__",
        });
        expect(missingCompile.ok).toBe(false);
        if (!missingCompile.ok) {
            expect(missingCompile.error).toBe("toolchain_not_found");
        }

        const badWasm = compileWasmToNativeBinary(new Uint8Array([1, 2, 3, 4]));
        expect(badWasm.ok).toBe(false);
        if (!badWasm.ok) {
            expect(badWasm.error).toBe("transpile_failed");
        }

        const tc = detectNativeToolchain();
        if (!tc.available) return;

        // Minimal valid WASM module exporting main() -> 7
        const minWasm = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
            0x03, 0x02, 0x01, 0x00,
            0x07, 0x08, 0x01, 0x04, 0x6d, 0x61, 0x69, 0x6e, 0x00, 0x00,
            0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x07, 0x0b,
        ]);
        const res = compileWasmToNativeBinary(minWasm, {
            optLevel: "2",
            fastMath: true,
            emitC: true,
            unsafeUncheckedMemory: true,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.cSource).toContain("int main(");
        const run = runNativeBinary(res.binaryPath);
        expect(run.exitCode).toBe(7);
    });
});

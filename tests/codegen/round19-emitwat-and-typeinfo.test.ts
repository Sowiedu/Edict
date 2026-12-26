// =============================================================================
// Round 19 Tests - emitWat on Stage 2 (p18-9) & TS Backend Auto-typeInfo (p18-10)
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "../../src/codegen/codegen.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";
import { runDirect } from "../../src/codegen/runner.js";
import { check } from "../../src/check.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type { EdictModule, Expression, FunctionDef } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };

let idSeq = 0;
function nid(prefix: string): string {
    return `${prefix}_${++idSeq}`;
}

function lit(value: number | string | boolean, type?: TypeExpr): Expression {
    return { kind: "literal", id: nid("lit"), value, ...(type ? { type } : {}) } as Expression;
}

function ident(name: string): Expression {
    return { kind: "ident", id: nid("id"), name };
}

function binop(op: string, left: Expression, right: Expression): Expression {
    return { kind: "binop", id: nid("bin"), op, left, right } as Expression;
}

function call(name: string, args: Expression[]): Expression {
    return { kind: "call", id: nid("call"), fn: ident(name), args };
}

function letExpr(name: string, value: Expression, type?: TypeExpr): Expression {
    return { kind: "let", id: nid("let"), name, ...(type ? { type } : {}), value };
}

function ifExpr(condition: Expression, thenBody: Expression[], elseBody?: Expression[]): Expression {
    return {
        kind: "if",
        id: nid("if"),
        condition,
        then: thenBody,
        ...(elseBody ? { else: elseBody } : {}),
    };
}

function fnDef(opts: {
    name: string;
    export?: boolean;
    params?: { name: string; type: TypeExpr }[];
    returnType?: TypeExpr;
    body: Expression[];
}): FunctionDef {
    return {
        kind: "fn",
        id: nid("fn"),
        name: opts.name,
        ...(opts.export ? { export: true } : {}),
        params: (opts.params ?? []).map(p => ({ kind: "param", id: nid("p"), name: p.name, type: p.type })),
        effects: ["pure"],
        ...(opts.returnType ? { returnType: opts.returnType } : {}),
        contracts: [],
        body: opts.body,
    };
}

function mkModule(name: string, definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name,
        imports: [],
        definitions,
    };
}

// =============================================================================
// Shared Test Modules
// =============================================================================

function buildSmallModule(): EdictModule {
    return mkModule("small_emitwat", [
        fnDef({
            name: "scale_add",
            export: true,
            params: [
                { name: "x", type: FLOAT },
                { name: "k", type: INT },
            ],
            returnType: FLOAT,
            body: [
                letExpr("scaled", binop("*", ident("x"), call("intToFloat", [ident("k")]))),
                binop("+", ident("scaled"), lit(1.25)),
            ],
        }),
        fnDef({
            name: "main",
            export: true,
            returnType: INT,
            body: [
                letExpr("v", call("scale_add", [lit(2.5), lit(4)])),
                call("floatToInt", [ident("v")]),
            ],
        }),
    ]);
}

function buildLargeMultiFeatureModule(): EdictModule {
    return mkModule("large_multi_feature", [
        // 1. Float math with float_exp and float_pow
        fnDef({
            name: "decay_score",
            export: true,
            params: [
                { name: "base", type: FLOAT },
                { name: "steps", type: FLOAT },
            ],
            returnType: FLOAT,
            body: [
                letExpr("p", call("float_pow", [lit(0.88), ident("steps")])),
                letExpr("e", call("float_exp", [binop("*", ident("p"), lit(0.5))])),
                ifExpr(
                    binop(">", ident("p"), lit(0.5)),
                    [binop("*", ident("base"), ident("e"))],
                    [binop("+", ident("base"), ident("p"))],
                ),
            ],
        }),
        // 2. Bytes access (emits i32.load8_u)
        fnDef({
            name: "byte_checksum",
            export: true,
            params: [{ name: "idx", type: INT }],
            returnType: INT,
            body: [
                letExpr(
                    "buf",
                    call("bytes_from_array", [
                        {
                            kind: "array",
                            id: nid("arr"),
                            elements: [lit(10), lit(20), lit(30), lit(40), lit(50)],
                        },
                    ]),
                ),
                letExpr("b0", call("bytes_byte_at", [ident("buf"), lit(0)])),
                letExpr("bi", call("bytes_byte_at", [ident("buf"), ident("idx")])),
                binop("+", ident("b0"), ident("bi")),
            ],
        }),
        // 3. Array & String operations (emits memory.copy 0xFC 0x0A)
        fnDef({
            name: "array_string_sum",
            export: true,
            params: [{ name: "n", type: INT }],
            returnType: INT,
            body: [
                letExpr(
                    "arr0",
                    {
                        kind: "array",
                        id: nid("arr"),
                        elements: [lit(3), lit(7), lit(11)],
                    },
                ),
                letExpr("arr1", call("array_push", [ident("arr0"), ident("n")])),
                letExpr("s", call("string_concat", [lit("count="), call("intToString", [call("array_length", [ident("arr1")])])])),
                binop("+", call("array_get", [ident("arr1"), lit(3)]), call("string_length", [ident("s")])),
            ],
        }),
        // 4. Regex builtin
        fnDef({
            name: "matches_code",
            export: true,
            params: [{ name: "input", type: STR }],
            returnType: BOOL,
            body: [
                call("regexTest", [lit("^[A-Z]{2}-[0-9]{3}$"), ident("input")]),
            ],
        }),
        // 5. JSON builtin
        fnDef({
            name: "extract_json_value",
            export: true,
            params: [{ name: "raw", type: STR }],
            returnType: INT,
            body: [
                {
                    kind: "match",
                    id: nid("match"),
                    target: call("json_parse", [ident("raw")]),
                    arms: [
                        {
                            kind: "arm",
                            id: nid("arm"),
                            pattern: {
                                kind: "constructor",
                                name: "Ok",
                                fields: [{ kind: "binding", name: "doc" }],
                            },
                            body: [
                                letExpr("valNode", call("json_field", [ident("doc"), lit("count")])),
                                call("json_int", [ident("valNode")]),
                            ],
                        },
                        {
                            kind: "arm",
                            id: nid("arm"),
                            pattern: {
                                kind: "constructor",
                                name: "Err",
                                fields: [{ kind: "wildcard" }],
                            },
                            body: [lit(-1)],
                        },
                    ],
                },
            ],
        }),
        // 6. Entrypoint combining all helpers
        fnDef({
            name: "main",
            export: true,
            returnType: INT,
            body: [
                letExpr("sc", call("decay_score", [lit(100.0), lit(2.0)])),
                letExpr("ck", call("byte_checksum", [lit(2)])),
                letExpr("asum", call("array_string_sum", [lit(19)])),
                letExpr("rx", ifExpr(call("matches_code", [lit("AB-123")]), [lit(1)], [lit(0)])),
                letExpr("jv", call("extract_json_value", [lit('{"count":14}')])),
                binop(
                    "+",
                    call("floatToInt", [ident("sc")]),
                    binop(
                        "+",
                        ident("ck"),
                        binop("+", ident("asum"), binop("+", ident("rx"), ident("jv"))),
                    ),
                ),
            ],
        }),
    ]);
}

function buildUnannotatedFloatLetModule(): EdictModule {
    return mkModule("unannotated_float_lets", [
        fnDef({
            name: "eval_curve",
            export: true,
            params: [{ name: "i", type: FLOAT }],
            returnType: FLOAT,
            body: [
                // Unannotated Float let bindings (would default to i32 without typeInfo!)
                letExpr("x", call("float_pow", [lit(0.88), ident("i")])),
                letExpr("y", call("float_exp", [binop("*", ident("x"), lit(0.25))])),
                letExpr(
                    "clamped",
                    ifExpr(
                        binop(">", ident("x"), lit(0.5)),
                        [
                            ifExpr(
                                binop("<=", ident("y"), lit(1.5)),
                                [binop("*", ident("x"), ident("y"))],
                                [binop("+", ident("x"), lit(1.0))],
                            ),
                        ],
                        [binop("+", ident("x"), lit(0.25))],
                    ),
                ),
                ident("clamped"),
            ],
        }),
        fnDef({
            name: "main",
            export: true,
            returnType: INT,
            body: [
                letExpr("high", call("eval_curve", [lit(2.0)])),
                letExpr("low", call("eval_curve", [lit(8.0)])),
                call("floatToInt", [binop("*", binop("+", ident("high"), ident("low")), lit(1000.0))]),
            ],
        }),
    ]);
}

// =============================================================================
// p18-9: emitWat on Stage 2 never mutates WASM and always emits valid WAT
// =============================================================================

describe("p18-9: Stage 2 emitWat preserves byte-identical WASM and disassembles valid WAT", () => {
    it("compile(mod, { emitWat: true }) stays on Stage 2 with byte-identical WASM on small & large modules", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);

        for (const mod of [buildSmallModule(), buildLargeMultiFeatureModule()]) {
            const withoutWat = compile(mod);
            const withWat = compile(mod, { emitWat: true });

            expect(withoutWat.ok).toBe(true);
            expect(withWat.ok).toBe(true);
            if (!withoutWat.ok || !withWat.ok) continue;

            // Byte-for-byte identical WASM!
            expect(Buffer.compare(withWat.wasm, withoutWat.wasm)).toBe(0);
            expect(WebAssembly.validate(withWat.wasm as BufferSource)).toBe(true);

            // Non-empty valid WAT with real export names and zero unknown opcodes
            expect(typeof withWat.wat).toBe("string");
            expect(withWat.wat!.startsWith("(module")).toBe(true);
            expect(withWat.wat!).toContain('(export "main"');
            expect(withWat.wat!).not.toContain("unknown_opcode");
            expect(withWat.wat!).not.toContain(";; unknown op");
        }
    });

    it("compileWithSelfHosted and checkAndCompileWithSelfHosted support emitWat: true with byte-identical WASM", async () => {
        const largeMod = buildLargeMultiFeatureModule();

        // 1. compileWithSelfHosted
        const s2Plain = compileWithSelfHosted(largeMod);
        const s2Wat = compileWithSelfHosted(largeMod, { emitWat: true });
        expect(s2Plain?.ok).toBe(true);
        expect(s2Wat?.ok).toBe(true);
        if (!s2Plain?.ok || !s2Wat?.ok) return;

        expect(Buffer.compare(s2Wat.wasm, s2Plain.wasm)).toBe(0);
        expect(WebAssembly.validate(s2Wat.wasm as BufferSource)).toBe(true);
        expect(s2Wat.wat).toBeDefined();
        expect(s2Wat.wat!.startsWith("(module")).toBe(true);
        expect(s2Wat.wat!).not.toContain("unknown_opcode");

        // Verify exported names and disassembled instructions across all features
        for (const expName of [
            "decay_score",
            "byte_checksum",
            "array_string_sum",
            "matches_code",
            "extract_json_value",
            "main",
        ]) {
            expect(s2Wat.wat!).toContain(`(export "${expName}"`);
        }
        expect(s2Wat.wat!).toContain("i32.load8_u");
        expect(s2Wat.wat!).toContain("memory.copy");
        expect(s2Wat.wat!).toContain("f64.gt");

        // 2. checkAndCompileWithSelfHosted
        const ccPlain = checkAndCompileWithSelfHosted(largeMod);
        const ccWat = checkAndCompileWithSelfHosted(largeMod, { emitWat: true });
        expect(ccPlain?.ok).toBe(true);
        expect(ccWat?.ok).toBe(true);
        if (!ccPlain?.ok || !ccWat?.ok) return;

        expect(Buffer.compare(ccWat.wasm, ccPlain.wasm)).toBe(0);
        expect(WebAssembly.validate(ccWat.wasm as BufferSource)).toBe(true);
        expect(ccWat.wat).toBeDefined();
        expect(ccWat.wat!.startsWith("(module")).toBe(true);
        expect(ccWat.wat!).toContain('(export "decay_score"');
        expect(ccWat.wat!).not.toContain("unknown_opcode");

        // Runtime execution check
        const expectedFloat = 100.0 * Math.exp(Math.pow(0.88, 2.0) * 0.5);
        const expectedMain = Math.trunc(expectedFloat) + (10 + 30) + (19 + "count=4".length) + 1 + 14;
        const run = await runDirect(s2Wat.wasm, "main");
        expect(run.exitCode, run.error).toBe(0);
        expect(run.returnValue).toBe(expectedMain);
    });

    it("disassembleWasmToWat handles bulk-memory, saturating trunc, floats, and Stage 2 compiler.wasm with zero unknown opcodes", () => {
        // Test saturating trunc + memory.copy + special f64 constants + i64 via wasm-encoder
        const m = new binaryen.Module();
        m.setMemory(1, 2, "memory", []);
        m.addFunction(
            "ops_probe",
            binaryen.createType([binaryen.f64, binaryen.i32]),
            binaryen.i32,
            [],
            m.block(
                null,
                [
                    m.mem.copy(m.i32.const(0), m.i32.const(16), m.local.get(1, binaryen.i32)),
                    m.i32.add(
                        m.i32.trunc_s_sat.f64(m.local.get(0, binaryen.f64)),
                        m.i32.wrap.i64(m.i64.trunc_s_sat.f64(m.f64.const(-0))),
                    ),
                ],
                binaryen.i32,
            ),
        );
        m.addFunctionExport("ops_probe", "ops_probe");
        const bytes = m.emitBinary();
        const snapshot = new Uint8Array(bytes);

        const wat = disassembleWasmToWat(bytes);
        // Input buffer must be completely untouched
        expect(Buffer.compare(bytes, snapshot)).toBe(0);
        expect(wat.startsWith("(module")).toBe(true);
        expect(wat).toContain('(export "ops_probe"');
        expect(wat).toContain("memory.copy");
        expect(wat).toContain("i32.trunc_sat_f64_s");
        expect(wat).toContain("i64.trunc_sat_f64_s");
        expect(wat).toContain("f64.const -0.0");
        expect(wat).not.toContain("unknown_opcode");

        // Stress test: disassemble the entire Stage 2 compiler.wasm binary if present
        const compilerWasmPath = resolve(process.cwd(), "dist/compiler.wasm");
        if (existsSync(compilerWasmPath)) {
            const compilerBytes = new Uint8Array(readFileSync(compilerWasmPath));
            const compilerWat = disassembleWasmToWat(compilerBytes);
            expect(compilerWat.startsWith("(module")).toBe(true);
            expect(compilerWat).toContain('(export "compile_checked"');
            expect(compilerWat).toContain('(export "main"');
            expect(compilerWat).not.toContain("unknown_opcode");
        }
    });
});

// =============================================================================
// p18-10: compile(mod, { backend: "typescript" }) auto-runs typeCheck when typeInfo omitted
// =============================================================================

describe("p18-10: TypeScript backend without typeInfo produces valid WASM for inferred Float lets", () => {
    it("compiles, validates, and runs unannotated Float lets without passing typeInfo (with and without emitWat)", async () => {
        const mod = buildUnannotatedFloatLetModule();

        // Before fix, omitting typeInfo dropped inferred Float let types to i32,
        // emitting invalid WASM (`f64.gt` / `f64.le` expecting f64 but receiving i32).
        const tsNoTypeInfo = compile(mod, { backend: "typescript" });
        expect(tsNoTypeInfo.ok).toBe(true);
        if (!tsNoTypeInfo.ok) return;
        expect(WebAssembly.validate(tsNoTypeInfo.wasm as BufferSource)).toBe(true);

        const tsWithWat = compile(mod, { backend: "typescript", emitWat: true });
        expect(tsWithWat.ok).toBe(true);
        if (!tsWithWat.ok) return;
        expect(WebAssembly.validate(tsWithWat.wasm as BufferSource)).toBe(true);
        expect(tsWithWat.wat).toBeDefined();
        expect(tsWithWat.wat!).toContain("f64.gt");
        expect(tsWithWat.wat!).toContain("f64.le");

        // Also compare with checked + explicit typeInfo AND Stage 2
        const checked = await check(mod);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        const tsExplicit = compile(checked.module!, { backend: "typescript", typeInfo: checked.typeInfo });
        const s2 = compile(mod, { emitWat: true });
        expect(tsExplicit.ok).toBe(true);
        expect(s2.ok).toBe(true);
        if (!tsExplicit.ok || !s2.ok) return;

        // Compute exact expected float values
        const xHigh = Math.pow(0.88, 2.0); // 0.7744 > 0.5
        const yHigh = Math.exp(xHigh * 0.25); // ~1.2136 <= 1.5
        const expectedHigh = xHigh * yHigh;
        const xLow = Math.pow(0.88, 8.0); // ~0.3596 <= 0.5
        const expectedLow = xLow + 0.25;
        const expectedMain = Math.trunc((expectedHigh + expectedLow) * 1000.0);

        const rNoTypeInfo = await runDirect(tsNoTypeInfo.wasm, "main");
        const rWithWat = await runDirect(tsWithWat.wasm, "main");
        const rExplicit = await runDirect(tsExplicit.wasm, "main");
        const rStage2 = await runDirect(s2.wasm, "main");

        expect(rNoTypeInfo.exitCode, rNoTypeInfo.error).toBe(0);
        expect(rWithWat.exitCode, rWithWat.error).toBe(0);
        expect(rExplicit.exitCode, rExplicit.error).toBe(0);
        expect(rStage2.exitCode, rStage2.error).toBe(0);

        expect(rNoTypeInfo.returnValue).toBe(expectedMain);
        expect(rWithWat.returnValue).toBe(expectedMain);
        expect(rExplicit.returnValue).toBe(expectedMain);
        expect(rStage2.returnValue).toBe(expectedMain);
    });
});

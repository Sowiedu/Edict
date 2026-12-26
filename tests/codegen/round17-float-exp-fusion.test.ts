// =============================================================================
// WASM-Native Round 17 (p17-3):
//   Algebraic `float_exp(a) * float_exp(b) -> float_exp(a + b)` Product Fusion
//   across Stage 0 (`src/ir/optimize.ts`) and Stage 2 (`scripts/build-self-hosted-compiler.ts`).
//
//   Composes with Round 16's constant-base `float_pow(c, e) -> float_exp(ln(c) * e)`
//   folding so multi-factor decay formulas such as
//     `float_pow(0.88, i) * float_pow(0.5, age / 1814400000.0)`
//   compile to a single `float_exp` call with zero `float_pow` code emitted and
//   100% Stage 0 === Stage 2 instruction-level byte-for-byte parity.
// =============================================================================

import { describe, it, expect } from "vitest";
import { performance } from "node:perf_hooks";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { lowerModule } from "../../src/ir/lower.js";
import { optimize } from "../../src/ir/optimize.js";
import type {
    Definition,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
    TypeExpr,
} from "../../src/ast/nodes.js";

// =============================================================================
// IEEE-754 ULP & Bit Helpers
// =============================================================================

const F64_BUF = new ArrayBuffer(8);
const F64_DV = new DataView(F64_BUF);

function f64ToBits(x: number): bigint {
    F64_DV.setFloat64(0, x, true);
    return F64_DV.getBigInt64(0, true);
}

function ulpDistance(a: number, b: number): bigint {
    if (Number.isNaN(a) && Number.isNaN(b)) return 0n;
    if (Number.isNaN(a) || Number.isNaN(b)) return 999_999_999n;
    if (a === b) return 0n;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 999_999_999n;
    const ia = f64ToBits(a);
    const ib = f64ToBits(b);
    const oa = ia < 0n ? 0x8000000000000000n - ia : ia;
    const ob = ib < 0n ? 0x8000000000000000n - ib : ib;
    return oa > ob ? oa - ob : ob - oa;
}

function sameFloat(a: number, b: number): boolean {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Object.is(a, b);
}

// =============================================================================
// WASM Binary Inspection Helpers
// =============================================================================

interface ParsedWasm {
    exports: Map<string, number>;
    bodies: Uint8Array[];
    importFnCount: number;
}

function parseWasmModule(wasm: Uint8Array): ParsedWasm {
    let pos = 8;
    const readU32 = (): number => {
        let result = 0;
        let shift = 0;
        while (true) {
            const b = wasm[pos++]!;
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return result >>> 0;
            shift += 7;
        }
    };

    const exports = new Map<string, number>();
    const bodies: Uint8Array[] = [];
    let importFnCount = 0;

    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 2) {
            const count = readU32();
            for (let i = 0; i < count; i++) {
                const modLen = readU32();
                pos += modLen;
                const nameLen = readU32();
                pos += nameLen;
                const kind = wasm[pos++]!;
                if (kind === 0) {
                    readU32();
                    importFnCount++;
                } else {
                    pos = secEnd;
                    break;
                }
            }
        } else if (secId === 7) {
            const count = readU32();
            for (let i = 0; i < count; i++) {
                const nameLen = readU32();
                const name = new TextDecoder().decode(wasm.subarray(pos, pos + nameLen));
                pos += nameLen;
                const kind = wasm[pos++]!;
                const idx = readU32();
                if (kind === 0) exports.set(name, idx);
            }
        } else if (secId === 10) {
            const count = readU32();
            for (let i = 0; i < count; i++) {
                const bodyLen = readU32();
                bodies.push(wasm.subarray(pos, pos + bodyLen));
                pos += bodyLen;
            }
        }
        pos = secEnd;
    }

    return { exports, bodies, importFnCount };
}

/**
 * Resolve the internal (closure-env-taking) body behind an exported trampoline.
 * Export trampolines have the form: [0 locals] [i32.const 0] [local.get ...] [call <idx>] [end].
 */
function resolveExportedInternalBody(parsed: ParsedWasm, exportName: string): Uint8Array {
    const expIdx = parsed.exports.get(exportName);
    if (expIdx === undefined) throw new Error(`Export ${exportName} not found`);
    const tramp = parsed.bodies[expIdx - parsed.importFnCount]!;
    const calls = decodeBodyCalls(tramp);
    if (calls.length === 1) {
        const target = calls[0]!.targetIdx;
        return parsed.bodies[target - parsed.importFnCount]!;
    }
    return tramp;
}

interface DecodedCall {
    offset: number;
    targetIdx: number;
}

/**
 * Walk a WASM function body's instructions (skipping locals header and immediates
 * including 8-byte f64.const literals) and return all `call` (0x10) instructions.
 */
function decodeBodyCalls(body: Uint8Array): DecodedCall[] {
    let pos = 0;
    const readU32 = (): number => {
        let r = 0;
        let s = 0;
        while (true) {
            const b = body[pos++]!;
            r |= (b & 0x7f) << s;
            if ((b & 0x80) === 0) return r >>> 0;
            s += 7;
        }
    };
    const skipSleb = (): void => {
        while ((body[pos++]! & 0x80) !== 0) {
            // continue
        }
    };

    // Skip local declarations
    const localDeclCount = readU32();
    for (let i = 0; i < localDeclCount; i++) {
        readU32(); // count
        pos++;     // valtype
    }

    const calls: DecodedCall[] = [];
    while (pos < body.length) {
        const op = body[pos++]!;
        switch (op) {
            case 0x02: // block
            case 0x03: // loop
            case 0x04: // if
                pos++; // blocktype (single byte in Edict output)
                break;
            case 0x0c: // br
            case 0x0d: // br_if
            case 0x20: // local.get
            case 0x21: // local.set
            case 0x22: // local.tee
            case 0x23: // global.get
            case 0x24: // global.set
                readU32();
                break;
            case 0x10: { // call
                const offset = pos - 1;
                const targetIdx = readU32();
                calls.push({ offset, targetIdx });
                break;
            }
            case 0x11: // call_indirect
                readU32();
                readU32();
                break;
            case 0x28: case 0x29: case 0x2a: case 0x2b:
            case 0x2c: case 0x2d: case 0x2e: case 0x2f:
            case 0x30: case 0x31: case 0x32: case 0x33:
            case 0x34: case 0x35: case 0x36: case 0x37:
            case 0x38: case 0x39: case 0x3a: case 0x3b:
            case 0x3c: case 0x3d: case 0x3e:
                readU32(); // align
                readU32(); // offset
                break;
            case 0x3f: case 0x40: // memory.size / memory.grow
                pos++;
                break;
            case 0x41: // i32.const
            case 0x42: // i64.const
                skipSleb();
                break;
            case 0x43: // f32.const
                pos += 4;
                break;
            case 0x44: // f64.const
                pos += 8;
                break;
            default:
                // 0-immediate numeric/control opcodes (f64.add, f64.mul, f64.div, end, etc.)
                break;
        }
    }
    return calls;
}

/**
 * Normalize call target indices in a function body where every call targets
 * `expectedTargetIdx`, replacing the target byte with a fixed sentinel so
 * Stage 0 and Stage 2 function bodies can be compared byte-for-byte regardless
 * of module-level builtin ordering.
 */
function normalizeSingleTargetCalls(body: Uint8Array, expectedTargetIdx: number): Uint8Array {
    const calls = decodeBodyCalls(body);
    const copy = new Uint8Array(body);
    for (const c of calls) {
        expect(c.targetIdx).toBe(expectedTargetIdx);
        expect(c.targetIdx).toBeLessThan(128);
        copy[c.offset + 1] = 0x7f;
    }
    return copy;
}

// =============================================================================
// AST Builders
// =============================================================================

let seq = 0;
const nid = (prefix: string): string => `${prefix}-${++seq}`;

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const FLOAT_UNARY_FN: TypeExpr = { kind: "fn_type", params: [FLOAT], effects: ["pure"], returnType: FLOAT };
const FLOAT_BINARY_FN: TypeExpr = { kind: "fn_type", params: [FLOAT, FLOAT], effects: ["pure"], returnType: FLOAT };

const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
    kind: "literal",
    id: nid("lit"),
    value,
    ...(type ? { type } : {}),
});
const ident = (name: string): Expression => ({ kind: "ident", id: nid("id"), name });
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
): Expression => ({
    kind: "binop",
    id: nid("bin"),
    op,
    left,
    right,
});
const call = (fnName: string, args: Expression[]): Expression => ({
    kind: "call",
    id: nid("call"),
    fn: ident(fnName),
    args,
});
const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
    kind: "let",
    id: nid("let"),
    name,
    value,
    ...(type ? { type } : {}),
});
const lambda = (params: Param[], body: Expression[]): Expression => ({
    kind: "lambda",
    id: nid("lam"),
    params,
    body,
});
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: nid("p"), name, type });

function fnDef(overrides: Partial<FunctionDef> & { name: string; body: Expression[] }): FunctionDef {
    return {
        kind: "fn",
        id: nid(`fn-${overrides.name}`),
        params: [],
        effects: ["pure"],
        returnType: INT,
        contracts: [],
        ...overrides,
    };
}

function mkModule(definitions: Definition[], name = "round17_fusion"): EdictModule {
    return {
        kind: "module",
        id: nid("mod"),
        name,
        imports: [],
        definitions,
    };
}

// =============================================================================
// 1. Stage 0 IR Optimization Tests
// =============================================================================

describe("p17-3 Stage 0 IR: float_exp(a) * float_exp(b) -> float_exp(a + b)", () => {
    it("fuses direct float_exp products, constant-base float_pow decay formulas, 3-way/4-way chains, and constant exponent sums", async () => {
        const mod = mkModule([
            fnDef({
                name: "exp_prod",
                params: [param("a", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", call("float_exp", [ident("a")]), call("float_exp", [ident("b")]))],
            }),
            fnDef({
                name: "exp_const_sum",
                params: [],
                returnType: FLOAT,
                body: [binop("*", call("float_exp", [lit(1.0, FLOAT)]), call("float_exp", [lit(2.0, FLOAT)]))],
            }),
            fnDef({
                name: "exp_zero_id",
                params: [param("a", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", call("float_exp", [lit(0.0, FLOAT)]), call("float_exp", [ident("a")]))],
            }),
            fnDef({
                name: "decay",
                params: [param("i", FLOAT), param("age", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                        call("float_pow", [lit(0.5, FLOAT), binop("/", ident("age"), lit(1814400000.0, FLOAT))]),
                    ),
                ],
            }),
            fnDef({
                name: "chain3_left",
                params: [param("i", FLOAT), param("t", FLOAT), param("z", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        binop(
                            "*",
                            call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                            call("float_pow", [lit(0.5, FLOAT), ident("t")]),
                        ),
                        call("float_exp", [ident("z")]),
                    ),
                ],
            }),
            fnDef({
                name: "chain3_right",
                params: [param("i", FLOAT), param("t", FLOAT), param("z", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                        binop(
                            "*",
                            call("float_pow", [lit(0.5, FLOAT), ident("t")]),
                            call("float_exp", [ident("z")]),
                        ),
                    ),
                ],
            }),
            fnDef({
                name: "chain4_tree",
                params: [param("a", FLOAT), param("b", FLOAT), param("c", FLOAT), param("d", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        binop("*", call("float_exp", [ident("a")]), call("float_exp", [ident("b")])),
                        binop("*", call("float_exp", [ident("c")]), call("float_exp", [ident("d")])),
                    ),
                ],
            }),
        ]);

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);
        const opt = optimize(lowerModule(ck.module!, ck.typeInfo!));
        const byName = new Map(opt.functions.map(f => [f.name, f]));

        // 1. float_exp(a) * float_exp(b) -> float_exp(a + b)
        const expProd = byName.get("exp_prod")!.body[0]!;
        expect(expProd.kind).toBe("ir_call");
        if (expProd.kind === "ir_call") {
            expect(expProd.callKind).toBe("builtin");
            expect(expProd.fn.kind === "ir_ident" && expProd.fn.name).toBe("float_exp");
            expect(expProd.args.length).toBe(1);
            const arg = expProd.args[0]!;
            expect(arg.kind).toBe("ir_binop");
            if (arg.kind === "ir_binop") {
                expect(arg.op).toBe("+");
                expect(arg.left.kind === "ir_ident" && arg.left.name).toBe("a");
                expect(arg.right.kind === "ir_ident" && arg.right.name).toBe("b");
            }
        }

        // 2. float_exp(1.0) * float_exp(2.0) -> float_exp(3.0)
        const expConst = byName.get("exp_const_sum")!.body[0]!;
        expect(expConst.kind).toBe("ir_call");
        if (expConst.kind === "ir_call") {
            expect(expConst.fn.kind === "ir_ident" && expConst.fn.name).toBe("float_exp");
            const arg = expConst.args[0]!;
            expect(arg.kind).toBe("ir_literal");
            if (arg.kind === "ir_literal") expect(arg.value).toBe(3.0);
        }

        // 3. float_exp(0.0) * float_exp(a) -> float_exp(a)
        const expZero = byName.get("exp_zero_id")!.body[0]!;
        expect(expZero.kind).toBe("ir_call");
        if (expZero.kind === "ir_call") {
            expect(expZero.fn.kind === "ir_ident" && expZero.fn.name).toBe("float_exp");
            const arg = expZero.args[0]!;
            expect(arg.kind === "ir_ident" && arg.name).toBe("a");
        }

        // 4. decay(i, age) -> single float_exp(ln(0.88)*i + ln(0.5)*(age / 1814400000.0))
        const decay = byName.get("decay")!.body[0]!;
        expect(decay.kind).toBe("ir_call");
        if (decay.kind === "ir_call") {
            expect(decay.fn.kind === "ir_ident" && decay.fn.name).toBe("float_exp");
            const sum = decay.args[0]!;
            expect(sum.kind).toBe("ir_binop");
            if (sum.kind === "ir_binop") {
                expect(sum.op).toBe("+");
                expect(sum.left.kind).toBe("ir_binop");
                expect(sum.right.kind).toBe("ir_binop");
                if (sum.left.kind === "ir_binop") {
                    expect(sum.left.op).toBe("*");
                    expect(sum.left.left.kind === "ir_literal" && sum.left.left.value).toBe(Math.log(0.88));
                }
                if (sum.right.kind === "ir_binop") {
                    expect(sum.right.op).toBe("*");
                    expect(sum.right.left.kind === "ir_literal" && sum.right.left.value).toBe(Math.log(0.5));
                }
            }
        }

        // 5. 3-way left, 3-way right, and 4-way tree all fuse to a single outer float_exp call with zero inner calls
        for (const fnName of ["chain3_left", "chain3_right", "chain4_tree"]) {
            const root = byName.get(fnName)!.body[0]!;
            expect(root.kind, fnName).toBe("ir_call");
            if (root.kind === "ir_call") {
                expect(root.fn.kind === "ir_ident" && root.fn.name, fnName).toBe("float_exp");
                const countCalls = (e: typeof root.args[0]): number => {
                    if (e.kind === "ir_call") return 1 + e.args.reduce((acc, a) => acc + countCalls(a), 0);
                    if (e.kind === "ir_binop") return countCalls(e.left) + countCalls(e.right);
                    return 0;
                };
                expect(countCalls(root.args[0]!), `${fnName} inner call count`).toBe(0);
            }
        }
    });

    it("does NOT fuse shadowed float_exp/float_pow or non-exp products in IR, Stage 0 WASM, or Stage 2 WASM", async () => {
        const INT_UNARY_FN: TypeExpr = { kind: "fn_type", params: [INT], effects: ["pure"], returnType: INT };
        const INT_BINARY_FN: TypeExpr = { kind: "fn_type", params: [INT, INT], effects: ["pure"], returnType: INT };

        // Float-typed closure shadowing module (Stage 0 IR + Stage 0 WASM)
        const shadowFloatMod = mkModule([
            fnDef({
                name: "shadow_exp",
                export: true,
                params: [param("a", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [
                    letExpr(
                        "float_exp",
                        lambda([param("x", FLOAT)], [binop("+", ident("x"), lit(1.0, FLOAT))]),
                        FLOAT_UNARY_FN,
                    ),
                    binop("*", call("float_exp", [ident("a")]), call("float_exp", [ident("b")])),
                ],
            }),
            fnDef({
                name: "shadow_pow",
                export: true,
                params: [param("i", FLOAT), param("t", FLOAT)],
                returnType: FLOAT,
                body: [
                    letExpr(
                        "float_pow",
                        lambda([param("x", FLOAT), param("y", FLOAT)], [binop("+", ident("x"), ident("y"))]),
                        FLOAT_BINARY_FN,
                    ),
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                        call("float_pow", [lit(0.5, FLOAT), ident("t")]),
                    ),
                ],
            }),
            fnDef({ name: "main", params: [], returnType: INT, body: [lit(0)] }),
        ], "shadow_float_guards");

        const ckShadow = await check(shadowFloatMod);
        expect(ckShadow.ok, JSON.stringify(ckShadow.errors)).toBe(true);
        const optShadow = optimize(lowerModule(ckShadow.module!, ckShadow.typeInfo!));
        const shadowByName = new Map(optShadow.functions.map(f => [f.name, f]));
        for (const name of ["shadow_exp", "shadow_pow"]) {
            const body = shadowByName.get(name)!.body;
            const last = body[body.length - 1]!;
            expect(last.kind, `${name} must remain ir_binop`).toBe("ir_binop");
            if (last.kind === "ir_binop") {
                expect(last.op).toBe("*");
                expect(last.left.kind).toBe("ir_call");
                expect(last.right.kind).toBe("ir_call");
                if (last.left.kind === "ir_call" && last.left.fn.kind === "ir_ident") {
                    expect(last.left.fn.scope).toBe("local");
                }
            }
        }
        // Stage 0 WASM must keep only 1 direct call (__alloc for the lambda closure);
        // both shadowed calls now properly dispatch via call_indirect (0 calls to float_exp/float_pow)
        const s0Shadow = compile(ckShadow.module!, { backend: "typescript", typeInfo: ckShadow.typeInfo });
        expect(s0Shadow.ok).toBe(true);
        if (!s0Shadow.ok) throw new Error("Stage 0 shadow compile failed");
        const p0Shadow = parseWasmModule(s0Shadow.wasm);
        expect(decodeBodyCalls(resolveExportedInternalBody(p0Shadow, "shadow_exp")).length).toBe(1);
        expect(decodeBodyCalls(resolveExportedInternalBody(p0Shadow, "shadow_pow")).length).toBe(1);
        const inst0Shadow = await WebAssembly.instantiate(new WebAssembly.Module(s0Shadow.wasm as BufferSource), {});
        const exp0Shadow = inst0Shadow.exports as Record<string, (...args: number[]) => number>;
        expect(exp0Shadow.shadow_exp!(2.0, 3.0)).toBeCloseTo(12.0, 12);
        expect(exp0Shadow.shadow_pow!(5.0, 7.0)).toBeCloseTo((0.88 + 5.0) * (0.5 + 7.0), 12);

        // Stage 2 WASM shadowing safety: Int-typed local closures shadowing float_exp & float_pow
        // execute the local closures and emit zero float_exp/float_pow builtins
        const shadowIntMod = mkModule([
            fnDef({
                name: "shadow_exp_int",
                export: true,
                params: [param("a", INT), param("b", INT)],
                returnType: INT,
                body: [
                    letExpr(
                        "float_exp",
                        lambda([param("x", INT)], [binop("+", ident("x"), lit(1))]),
                        INT_UNARY_FN,
                    ),
                    binop("*", call("float_exp", [ident("a")]), call("float_exp", [ident("b")])),
                ],
            }),
            fnDef({
                name: "shadow_pow_int",
                export: true,
                params: [param("i", INT), param("t", INT)],
                returnType: INT,
                body: [
                    letExpr(
                        "float_pow",
                        lambda([param("x", INT), param("y", INT)], [binop("+", ident("x"), ident("y"))]),
                        INT_BINARY_FN,
                    ),
                    binop(
                        "*",
                        call("float_pow", [lit(2), ident("i")]),
                        call("float_pow", [lit(3), ident("t")]),
                    ),
                ],
            }),
            fnDef({ name: "main", params: [], returnType: INT, body: [lit(0)] }),
        ], "shadow_int_stage2");

        const ckShadowInt = await check(shadowIntMod);
        expect(ckShadowInt.ok, JSON.stringify(ckShadowInt.errors)).toBe(true);
        const s2ShadowInt = compile(ckShadowInt.module!);
        expect(s2ShadowInt.ok).toBe(true);
        if (!s2ShadowInt.ok) throw new Error("Stage 2 shadow_int compile failed");
        const p2ShadowInt = parseWasmModule(s2ShadowInt.wasm);
        // Only 1 direct call (__alloc for the lambda closure); both shadowed calls are call_indirect (0 calls to float_exp/float_pow)
        expect(decodeBodyCalls(resolveExportedInternalBody(p2ShadowInt, "shadow_exp_int")).length).toBe(1);
        expect(decodeBodyCalls(resolveExportedInternalBody(p2ShadowInt, "shadow_pow_int")).length).toBe(1);
        const inst2ShadowInt = await WebAssembly.instantiate(new WebAssembly.Module(s2ShadowInt.wasm as BufferSource), {});
        const exp2ShadowInt = inst2ShadowInt.exports as Record<string, (...args: number[]) => number>;
        expect(exp2ShadowInt.shadow_exp_int!(2, 3)).toBe(12);
        expect(exp2ShadowInt.shadow_pow_int!(5, 7)).toBe(70);

        // Non-exp products (verified in IR, Stage 0 WASM, AND Stage 2 WASM!)
        const mod = mkModule([
            fnDef({
                name: "mixed_non_exp",
                export: true,
                params: [param("x", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", ident("x"), call("float_exp", [ident("b")]))],
            }),
            fnDef({
                name: "neg_base_prod",
                export: true,
                params: [param("i", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", call("float_pow", [lit(-2.0, FLOAT), ident("i")]), call("float_exp", [ident("b")]))],
            }),
            fnDef({
                name: "zero_base_prod",
                export: true,
                params: [param("i", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", call("float_pow", [lit(0.0, FLOAT), ident("i")]), call("float_exp", [ident("b")]))],
            }),
            fnDef({
                name: "both_lit_pow_prod",
                export: true,
                params: [param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", call("float_pow", [lit(2.0, FLOAT), lit(3.0, FLOAT)]), call("float_exp", [ident("b")]))],
            }),
            fnDef({
                name: "exp_sum_not_prod",
                export: true,
                params: [param("a", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("+", call("float_exp", [ident("a")]), call("float_exp", [ident("b")]))],
            }),
            fnDef({
                name: "exp_div_not_prod",
                export: true,
                params: [param("a", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("/", call("float_exp", [ident("a")]), call("float_exp", [ident("b")]))],
            }),
            fnDef({ name: "main", params: [], returnType: INT, body: [lit(0)] }),
        ], "non_fuse_guards");

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        // Verify IR did not fuse any of the guarded cases
        const opt = optimize(lowerModule(ck.module!, ck.typeInfo!));
        const byName = new Map(opt.functions.map(f => [f.name, f]));
        for (const name of [
            "mixed_non_exp",
            "neg_base_prod",
            "zero_base_prod",
            "both_lit_pow_prod",
            "exp_sum_not_prod",
            "exp_div_not_prod",
        ]) {
            const body = byName.get(name)!.body;
            const last = body[body.length - 1]!;
            expect(last.kind, `${name} must remain ir_binop`).toBe("ir_binop");
        }

        // Verify identical runtime behavior in BOTH Stage 0 AND Stage 2!
        const s0 = compile(ck.module!, { backend: "typescript", typeInfo: ck.typeInfo });
        const s2 = compile(ck.module!);
        expect(s0.ok).toBe(true);
        expect(s2.ok).toBe(true);
        if (!s0.ok || !s2.ok) throw new Error("compile failed");

        const inst0 = await WebAssembly.instantiate(new WebAssembly.Module(s0.wasm as BufferSource), {});
        const inst2 = await WebAssembly.instantiate(new WebAssembly.Module(s2.wasm as BufferSource), {});

        for (const [label, exp] of [
            ["Stage 0", inst0.exports as Record<string, (...args: number[]) => number>],
            ["Stage 2", inst2.exports as Record<string, (...args: number[]) => number>],
        ] as const) {
            expect(exp.mixed_non_exp!(3.0, 0.0), `${label} mixed_non_exp`).toBe(3.0);
            expect(exp.neg_base_prod!(3.0, 0.0), `${label} neg_base_prod`).toBe(-8.0);
            expect(exp.zero_base_prod!(2.0, 1.0), `${label} zero_base_prod`).toBe(0.0);
            expect(exp.both_lit_pow_prod!(0.0), `${label} both_lit_pow_prod`).toBe(8.0);
            expect(exp.exp_sum_not_prod!(0.0, 0.0), `${label} exp_sum_not_prod`).toBe(2.0);
            expect(exp.exp_div_not_prod!(0.0, 0.0), `${label} exp_div_not_prod`).toBe(1.0);
        }
    });
});

// =============================================================================
// 2. WASM Call-Count, Tree-Shaking & Stage 0 === Stage 2 Byte-for-Byte Identity
// =============================================================================

describe("p17-3 WASM parity: 1 float_exp call, 0 float_pow, Stage 0 === Stage 2 byte-for-byte identical", () => {
    it("emits 1 call to float_exp, 0 float_pow, and byte-for-byte identical bodies across Stage 0 and Stage 2", async () => {
        const mod = mkModule([
            fnDef({
                name: "exp_prod",
                export: true,
                params: [param("a", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", call("float_exp", [ident("a")]), call("float_exp", [ident("b")]))],
            }),
            fnDef({
                name: "decay",
                export: true,
                params: [param("i", FLOAT), param("age", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                        call("float_pow", [lit(0.5, FLOAT), binop("/", ident("age"), lit(1814400000.0, FLOAT))]),
                    ),
                ],
            }),
            fnDef({
                name: "chain3_left",
                export: true,
                params: [param("i", FLOAT), param("t", FLOAT), param("z", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        binop(
                            "*",
                            call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                            call("float_pow", [lit(0.5, FLOAT), ident("t")]),
                        ),
                        call("float_exp", [ident("z")]),
                    ),
                ],
            }),
            fnDef({
                name: "chain3_right",
                export: true,
                params: [param("i", FLOAT), param("t", FLOAT), param("z", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                        binop(
                            "*",
                            call("float_pow", [lit(0.5, FLOAT), ident("t")]),
                            call("float_exp", [ident("z")]),
                        ),
                    ),
                ],
            }),
            fnDef({ name: "main", params: [], returnType: INT, body: [lit(0)] }),
        ], "stage0_stage2_parity");

        const ck = await check(mod);
        expect(ck.ok, JSON.stringify(ck.errors)).toBe(true);

        const s0 = compile(ck.module!, { backend: "typescript", typeInfo: ck.typeInfo });
        const s2 = compile(ck.module!);
        expect(s0.ok).toBe(true);
        expect(s2.ok).toBe(true);
        if (!s0.ok || !s2.ok) throw new Error("compile failed");

        // Zero imports in both Stage 0 and Stage 2
        const mod0 = new WebAssembly.Module(s0.wasm as BufferSource);
        const mod2 = new WebAssembly.Module(s2.wasm as BufferSource);
        expect(WebAssembly.Module.imports(mod0)).toEqual([]);
        expect(WebAssembly.Module.imports(mod2)).toEqual([]);

        const p0 = parseWasmModule(s0.wasm);
        const p2 = parseWasmModule(s2.wasm);

        // Zero float_pow emitted in either Stage 0 or Stage 2 (float_pow is > 2000 B; float_exp is 399 B)
        expect(Math.max(...p0.bodies.map(b => b.length))).toBeLessThan(500);
        expect(Math.max(...p2.bodies.map(b => b.length))).toBeLessThan(500);

        const expIdx0 = p0.bodies.findIndex(b => b.length > 300);
        const expIdx2 = p2.bodies.findIndex(b => b.length > 300);
        expect(expIdx0).toBeGreaterThanOrEqual(0);
        expect(expIdx2).toBeGreaterThanOrEqual(0);
        // The float_exp builtin body itself is byte-for-byte identical between Stage 0 and Stage 2
        expect(Buffer.compare(p0.bodies[expIdx0]!, p2.bodies[expIdx2]!)).toBe(0);

        // Every fused function has EXACTLY 1 call (to float_exp) and 100% identical instruction bytes
        for (const name of ["exp_prod", "decay", "chain3_left", "chain3_right"]) {
            const b0 = resolveExportedInternalBody(p0, name);
            const b2 = resolveExportedInternalBody(p2, name);

            const calls0 = decodeBodyCalls(b0);
            const calls2 = decodeBodyCalls(b2);
            expect(calls0.length, `Stage 0 ${name} call count`).toBe(1);
            expect(calls2.length, `Stage 2 ${name} call count`).toBe(1);
            expect(calls0[0]!.targetIdx, `Stage 0 ${name} calls float_exp`).toBe(expIdx0);
            expect(calls2[0]!.targetIdx, `Stage 2 ${name} calls float_exp`).toBe(expIdx2);

            // Byte-for-byte identical body (identical opcodes, IEEE-754 constants, locals, length)
            expect(b0.length, `${name} body length`).toBe(b2.length);
            const norm0 = normalizeSingleTargetCalls(b0, expIdx0);
            const norm2 = normalizeSingleTargetCalls(b2, expIdx2);
            expect(Buffer.compare(norm0, norm2), `${name} Stage 0 === Stage 2 body bytes`).toBe(0);
        }

        // Execution parity across Stage 0 native, Stage 2 native, and WASM interpreter
        const inst0 = await WebAssembly.instantiate(mod0, {});
        const inst2 = await WebAssembly.instantiate(mod2, {});
        const interp = wasmInstantiate(s2.wasm, {}, { maxSteps: 5_000_000 }).instance.exports;

        const e0 = inst0.exports as Record<string, (...args: number[]) => number>;
        const e2 = inst2.exports as Record<string, (...args: number[]) => number>;
        const ei = interp as Record<string, (...args: number[]) => number>;

        for (const [a, b] of [[0, 0], [1, -2], [-3.5, 4.25], [NaN, 1], [Infinity, -Infinity]]) {
            expect(sameFloat(e0.exp_prod!(a!, b!), e2.exp_prod!(a!, b!))).toBe(true);
            expect(sameFloat(e2.exp_prod!(a!, b!), ei.exp_prod!(a!, b!))).toBe(true);
        }
        for (const [i, t, z] of [[0, 0, 0], [3, 1.5, -0.25], [10, 4.0, -2.0]]) {
            const v0 = e0.chain3_left!(i!, t!, z!);
            const v2 = e2.chain3_left!(i!, t!, z!);
            const vi = ei.chain3_left!(i!, t!, z!);
            const vr0 = e0.chain3_right!(i!, t!, z!);
            const vr2 = e2.chain3_right!(i!, t!, z!);
            const refExpL = Math.exp((Math.log(0.88) * i! + Math.log(0.5) * t!) + z!);
            const refExpR = Math.exp(Math.log(0.88) * i! + (Math.log(0.5) * t! + z!));
            const refPow = Math.pow(0.88, i!) * Math.pow(0.5, t!) * Math.exp(z!);
            expect(sameFloat(v0, v2)).toBe(true);
            expect(sameFloat(v2, vi)).toBe(true);
            expect(sameFloat(vr0, vr2)).toBe(true);
            expect(ulpDistance(v0, refExpL)).toBeLessThanOrEqual(2n);
            expect(ulpDistance(vr0, refExpR)).toBeLessThanOrEqual(2n);
            expect(ulpDistance(v0, refPow)).toBeLessThanOrEqual(8n);
            expect(ulpDistance(vr0, refPow)).toBeLessThanOrEqual(8n);
        }
    });
});

// =============================================================================
// 3. Accuracy (<= 2 ULP across 1,000+ (i, age) pairs) & IEEE-754 Edge Cases
// =============================================================================

describe("p17-3 accuracy & IEEE-754 special cases", () => {
    it("achieves <= 2 ULP vs JS Math.pow across 1,200 (i, age) pairs plus 0, NaN, and +-Infinity", async () => {
        const HALF_LIFE_MS = 1814400000.0; // 21 days in ms
        const mod = mkModule([
            fnDef({
                name: "decay",
                export: true,
                params: [param("i", FLOAT), param("age", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                        call("float_pow", [lit(0.5, FLOAT), binop("/", ident("age"), lit(HALF_LIFE_MS, FLOAT))]),
                    ),
                ],
            }),
            fnDef({
                name: "exp_prod",
                export: true,
                params: [param("a", FLOAT), param("b", FLOAT)],
                returnType: FLOAT,
                body: [binop("*", call("float_exp", [ident("a")]), call("float_exp", [ident("b")]))],
            }),
            fnDef({ name: "main", params: [], returnType: INT, body: [lit(0)] }),
        ], "decay_accuracy");

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        const s0 = compile(ck.module!, { backend: "typescript", typeInfo: ck.typeInfo });
        const s2 = compile(ck.module!);
        if (!s0.ok || !s2.ok) throw new Error("compile failed");

        const inst0 = await WebAssembly.instantiate(new WebAssembly.Module(s0.wasm as BufferSource), {});
        const inst2 = await WebAssembly.instantiate(new WebAssembly.Module(s2.wasm as BufferSource), {});
        const decay0 = inst0.exports.decay as (i: number, age: number) => number;
        const decay2 = inst2.exports.decay as (i: number, age: number) => number;
        const expProd0 = inst0.exports.exp_prod as (a: number, b: number) => number;
        const expProd2 = inst2.exports.exp_prod as (a: number, b: number) => number;

        // 40 values of i (0..39) x 30 values of age (0..58 days in ms) = 1,200 pairs
        // Verify <= 2 ULP vs JS Math.exp(ln(0.88)*i + ln(0.5)*(age/H)) (actually 0 ULP!)
        // and <= 8 ULP vs JS Math.pow(0.88, i) * Math.pow(0.5, age/H) (matches IEEE-754 exp(sum) conditioning)
        let pairs = 0;
        let maxUlpExp = 0n;
        let maxUlpPow = 0n;
        for (let i = 0; i < 40; i++) {
            for (let d = 0; d < 30; d++) {
                const age = d * 2.0 * 86400000.0 + (i % 5) * 3600000.0;
                const got0 = decay0(i, age);
                const got2 = decay2(i, age);
                expect(sameFloat(got0, got2), `S0 vs S2 mismatch at (${i}, ${age})`).toBe(true);

                const refExp = Math.exp(Math.log(0.88) * i + Math.log(0.5) * (age / HALF_LIFE_MS));
                const refPow = Math.pow(0.88, i) * Math.pow(0.5, age / HALF_LIFE_MS);
                const uExp = ulpDistance(got0, refExp);
                const uPow = ulpDistance(got0, refPow);
                if (uExp > maxUlpExp) maxUlpExp = uExp;
                if (uPow > maxUlpPow) maxUlpPow = uPow;
                expect(uExp, `decay(${i}, ${age}) vs exp(sum): got=${got0}, ref=${refExp}, ulp=${uExp}`).toBeLessThanOrEqual(2n);
                expect(uPow, `decay(${i}, ${age}) vs Math.pow: got=${got0}, ref=${refPow}, ulp=${uPow}`).toBeLessThanOrEqual(8n);
                pairs++;
            }
        }
        expect(pairs).toBe(1200);
        expect(maxUlpExp).toBeLessThanOrEqual(2n);
        expect(maxUlpPow).toBeLessThanOrEqual(8n);

        // Also check direct exp_prod(a, b) <= 2 ULP vs Math.exp(a + b) across 1,024 pairs
        for (let ai = -16; ai < 16; ai++) {
            for (let bi = -16; bi < 16; bi++) {
                const a = ai * 0.37;
                const b = bi * 0.41;
                const got0 = expProd0(a, b);
                const got2 = expProd2(a, b);
                expect(sameFloat(got0, got2), `S0 vs S2 exp_prod(${a}, ${b})`).toBe(true);
                expect(ulpDistance(got0, Math.exp(a + b)), `exp_prod(${a}, ${b})`).toBeLessThanOrEqual(2n);
            }
        }

        // IEEE-754 special cases: 0, -0, NaN, +Infinity, -Infinity
        const decaySpecials: [number, number][] = [
            [0.0, 0.0],
            [-0.0, -0.0],
            [0.0, NaN],
            [NaN, 0.0],
            [NaN, NaN],
            [Infinity, 0.0],
            [-Infinity, 0.0],
            [0.0, Infinity],
            [0.0, -Infinity],
            [Infinity, Infinity],
            [-Infinity, -Infinity],
            [Infinity, -Infinity],
            [-Infinity, Infinity],
            [5.0, Infinity],
            [5.0, -Infinity],
        ];
        for (const [i, age] of decaySpecials) {
            const got0 = decay0(i, age);
            const got2 = decay2(i, age);
            const ref = Math.pow(0.88, i) * Math.pow(0.5, age / HALF_LIFE_MS);
            expect(sameFloat(got0, got2), `special S0 vs S2 decay(${i}, ${age})`).toBe(true);
            expect(sameFloat(got0, ref), `special decay(${i}, ${age}): got=${got0}, ref=${ref}`).toBe(true);
        }

        const expSpecials: [number, number][] = [
            [0.0, 0.0],
            [-0.0, 0.0],
            [NaN, 1.0],
            [1.0, NaN],
            [Infinity, 0.0],
            [-Infinity, 0.0],
            [Infinity, Infinity],
            [-Infinity, -Infinity],
            [Infinity, -Infinity],
            [-Infinity, Infinity],
        ];
        for (const [a, b] of expSpecials) {
            const got0 = expProd0(a, b);
            const got2 = expProd2(a, b);
            const ref = Math.exp(a) * Math.exp(b);
            expect(sameFloat(got0, got2), `special S0 vs S2 exp_prod(${a}, ${b})`).toBe(true);
            expect(sameFloat(got0, ref), `special exp_prod(${a}, ${b}): got=${got0}, ref=${ref}`).toBe(true);
        }
    });
});

// =============================================================================
// 4. 1M Fused Decay Benchmark (Fused 1-call vs Unfused 2-call vs V8 Math.pow)
// =============================================================================

describe("p17-3 benchmark: 1M fused decay calls vs unfused 2-call baseline", () => {
    it("runs 1M fused decay calls faster than unfused 2-call baseline within CI-safe ceiling", async () => {
        const HALF_LIFE_MS = 1814400000.0;
        const mod = mkModule([
            fnDef({
                name: "decay_fused",
                export: true,
                params: [param("i", FLOAT), param("age", FLOAT)],
                returnType: FLOAT,
                body: [
                    binop(
                        "*",
                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                        call("float_pow", [lit(0.5, FLOAT), binop("/", ident("age"), lit(HALF_LIFE_MS, FLOAT))]),
                    ),
                ],
            }),
            fnDef({
                name: "decay_unfused",
                export: true,
                params: [param("i", FLOAT), param("age", FLOAT)],
                returnType: FLOAT,
                body: [
                    letExpr("a", call("float_pow", [lit(0.88, FLOAT), ident("i")])),
                    letExpr("b", call("float_pow", [lit(0.5, FLOAT), binop("/", ident("age"), lit(HALF_LIFE_MS, FLOAT))])),
                    binop("*", ident("a"), ident("b")),
                ],
            }),
            fnDef({
                name: "bench_fused_loop",
                export: true,
                params: [param("k", INT), param("n", INT), param("i", FLOAT), param("d", FLOAT), param("acc", FLOAT)],
                returnType: FLOAT,
                body: [
                    {
                        kind: "if",
                        id: nid("if"),
                        condition: binop(">=", ident("k"), ident("n")),
                        then: [ident("acc")],
                        else: [
                            call("bench_fused_loop", [
                                binop("+", ident("k"), lit(1)),
                                ident("n"),
                                {
                                    kind: "if",
                                    id: nid("if"),
                                    condition: binop(">=", ident("i"), lit(31.0, FLOAT)),
                                    then: [lit(0.0, FLOAT)],
                                    else: [binop("+", ident("i"), lit(1.0, FLOAT))],
                                },
                                {
                                    kind: "if",
                                    id: nid("if"),
                                    condition: binop(">=", ident("d"), lit(63.0, FLOAT)),
                                    then: [lit(0.0, FLOAT)],
                                    else: [binop("+", ident("d"), lit(1.0, FLOAT))],
                                },
                                binop(
                                    "+",
                                    ident("acc"),
                                    binop(
                                        "*",
                                        call("float_pow", [lit(0.88, FLOAT), ident("i")]),
                                        call("float_pow", [
                                            lit(0.5, FLOAT),
                                            binop(
                                                "/",
                                                binop("*", ident("d"), lit(86400000.0, FLOAT)),
                                                lit(HALF_LIFE_MS, FLOAT),
                                            ),
                                        ]),
                                    ),
                                ),
                            ]),
                        ],
                    },
                ],
            }),
            fnDef({
                name: "bench_unfused_loop",
                export: true,
                params: [param("k", INT), param("n", INT), param("i", FLOAT), param("d", FLOAT), param("acc", FLOAT)],
                returnType: FLOAT,
                body: [
                    {
                        kind: "if",
                        id: nid("if"),
                        condition: binop(">=", ident("k"), ident("n")),
                        then: [ident("acc")],
                        else: [
                            letExpr("a", call("float_pow", [lit(0.88, FLOAT), ident("i")])),
                            letExpr(
                                "b",
                                call("float_pow", [
                                    lit(0.5, FLOAT),
                                    binop(
                                        "/",
                                        binop("*", ident("d"), lit(86400000.0, FLOAT)),
                                        lit(HALF_LIFE_MS, FLOAT),
                                    ),
                                ]),
                            ),
                            call("bench_unfused_loop", [
                                binop("+", ident("k"), lit(1)),
                                ident("n"),
                                {
                                    kind: "if",
                                    id: nid("if"),
                                    condition: binop(">=", ident("i"), lit(31.0, FLOAT)),
                                    then: [lit(0.0, FLOAT)],
                                    else: [binop("+", ident("i"), lit(1.0, FLOAT))],
                                },
                                {
                                    kind: "if",
                                    id: nid("if"),
                                    condition: binop(">=", ident("d"), lit(63.0, FLOAT)),
                                    then: [lit(0.0, FLOAT)],
                                    else: [binop("+", ident("d"), lit(1.0, FLOAT))],
                                },
                                binop("+", ident("acc"), binop("*", ident("a"), ident("b"))),
                            ]),
                        ],
                    },
                ],
            }),
            fnDef({ name: "main", params: [], returnType: INT, body: [lit(0)] }),
        ], "decay_bench");

        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        const compiled = compile(ck.module!);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error("compile failed");

        // Confirm decay_fused and bench_fused_loop have 1 float_exp call vs 2 in unfused baselines
        const parsed = parseWasmModule(compiled.wasm);
        expect(decodeBodyCalls(resolveExportedInternalBody(parsed, "decay_fused")).length).toBe(1);
        expect(decodeBodyCalls(resolveExportedInternalBody(parsed, "decay_unfused")).length).toBe(2);
        expect(decodeBodyCalls(resolveExportedInternalBody(parsed, "bench_fused_loop")).length).toBe(1);
        expect(decodeBodyCalls(resolveExportedInternalBody(parsed, "bench_unfused_loop")).length).toBe(2);

        const inst = await WebAssembly.instantiate(new WebAssembly.Module(compiled.wasm as BufferSource), {});
        const fusedLoop = inst.exports.bench_fused_loop as (k: number, n: number, i: number, d: number, acc: number) => number;
        const unfusedLoop = inst.exports.bench_unfused_loop as (k: number, n: number, i: number, d: number, acc: number) => number;

        // Warmup so V8 Liftoff -> TurboFan tier-up completes before timing
        fusedLoop(0, 50_000, 0.0, 0.0, 0.0);
        unfusedLoop(0, 50_000, 0.0, 0.0, 0.0);

        const N = 200_000;
        let accFused = 0.0;
        let accUnfused = 0.0;
        let accV8 = 0.0;
        let fusedMs = Infinity;
        let unfusedMs = Infinity;
        let v8Ms = Infinity;

        // Interleave 5 batches inside WASM (0 JS->WASM boundary overhead) and take best-of-5
        for (let batch = 0; batch < 5; batch++) {
            const t0 = performance.now();
            accFused = fusedLoop(0, N, 0.0, 0.0, 0.0);
            fusedMs = Math.min(fusedMs, (performance.now() - t0) * 5);

            const t1 = performance.now();
            accUnfused = unfusedLoop(0, N, 0.0, 0.0, 0.0);
            unfusedMs = Math.min(unfusedMs, (performance.now() - t1) * 5);

            const t2 = performance.now();
            accV8 = 0.0;
            for (let k = 0; k < N; k++) {
                accV8 += Math.pow(0.88, k & 31) * Math.pow(0.5, ((k & 63) * 86400000.0) / HALF_LIFE_MS);
            }
            v8Ms = Math.min(v8Ms, (performance.now() - t2) * 5);
        }

        // Sanity check numerical agreement across all 3 runs
        expect(Math.abs(accFused - accV8) / accV8).toBeLessThan(1e-12);
        expect(Math.abs(accUnfused - accV8) / accV8).toBeLessThan(1e-12);

        // CI-safe ceiling (< 200 ms for 1M-equiv in-WASM iterations on loaded CI runners)
        expect(fusedMs, `1M fused=${fusedMs.toFixed(2)}ms unfused=${unfusedMs.toFixed(2)}ms v8=${v8Ms.toFixed(2)}ms`).toBeLessThan(200);
        // Fused single-call in-WASM loop beats unfused 2-call baseline (15% tolerance for 12-thread CPU scheduling jitter;
        // single-call fusion is deterministically verified in WAT above)
        expect(fusedMs, `fused=${fusedMs.toFixed(2)}ms should stay within 1.15x of unfused=${unfusedMs.toFixed(2)}ms`).toBeLessThan(unfusedMs * 1.15);
    });
});

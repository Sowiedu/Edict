// =============================================================================
// Round 4b Tests - Lexicographical String Comparisons (Stage 0 & Stage 2)
// and TsBridgeOptions.interfaceName Alias
// =============================================================================

import { describe, it, expect } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { compileWithSelfHosted } from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import type {
    EdictModule,
    Expression,
    FunctionDef,
    BinaryOperator,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const INT: TypeExpr = { kind: "basic", name: "Int" };
const BOOL: TypeExpr = { kind: "basic", name: "Bool" };
const STR: TypeExpr = { kind: "basic", name: "String" };
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

function mkAst() {
    let seq = 0;
    const uid = () => `r4b-${++seq}`;
    const lit = (value: number | string | boolean, type?: TypeExpr): Expression =>
        type ? { kind: "literal", id: uid(), value, type } : { kind: "literal", id: uid(), value };
    const id = (name: string): Expression => ({ kind: "ident", id: uid(), name });
    const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({
        kind: "binop",
        id: uid(),
        op,
        left,
        right,
    });
    const call = (fnName: string, ...args: Expression[]): Expression => ({
        kind: "call",
        id: uid(),
        fn: id(fnName),
        args,
    });
    const let_ = (name: string, value: Expression, type?: TypeExpr): Expression =>
        type
            ? { kind: "let", id: uid(), name, type, value }
            : { kind: "let", id: uid(), name, value };
    const if_ = (condition: Expression, thenBody: Expression[], elseBody: Expression[]): Expression => ({
        kind: "if",
        id: uid(),
        condition,
        then: thenBody,
        else: elseBody,
    });
    const arr = (...elements: Expression[]): Expression => ({
        kind: "array",
        id: uid(),
        elements,
    });
    const lam = (params: [string, TypeExpr][], body: Expression[]): Expression => ({
        kind: "lambda",
        id: uid(),
        params: params.map(([name, type]) => ({ kind: "param", id: uid(), name, type })),
        body,
    });
    const fn = (
        name: string,
        params: [string, TypeExpr][],
        returnType: TypeExpr,
        body: Expression[],
        exported?: boolean,
    ): FunctionDef => ({
        kind: "fn",
        id: uid(),
        name,
        params: params.map(([pName, type]) => ({ kind: "param", id: uid(), name: pName, type })),
        effects: ["pure"],
        returnType,
        contracts: [],
        body,
        ...(exported ? { export: true } : {}),
    });
    const mod = (definitions: FunctionDef[], name = "round4b_test"): EdictModule => ({
        kind: "module",
        id: uid(),
        name,
        imports: [],
        definitions,
    });
    return { lit, id, bin, call, let_, if_, arr, lam, fn, mod };
}

type BackendMode = "stage0" | "stage2";

async function compileModuleForBackend(
    ast: EdictModule,
    backend: BackendMode,
): Promise<Uint8Array> {
    const checked = await check(ast);
    if (!checked.ok) {
        throw new Error(`check() failed: ${JSON.stringify(checked.errors)}`);
    }
    if (backend === "stage0") {
        const res = compile(checked.module!, {
            typeInfo: checked.typeInfo,
            backend: "typescript",
        });
        if (!res.ok) {
            throw new Error(`Stage 0 compile failed: ${JSON.stringify(res.errors)}`);
        }
        return res.wasm;
    }
    const sh = compileWithSelfHosted(checked.module!);
    if (!sh) {
        throw new Error("Stage 2 self-hosted compiler (dist/compiler.wasm) is not available");
    }
    if (!sh.ok) {
        throw new Error(`Stage 2 compile failed: ${JSON.stringify(sh.errors)}`);
    }
    return sh.wasm;
}

function readWasmString(memory: WebAssembly.Memory, ptr: number): string {
    const dv = new DataView(memory.buffer);
    const len = dv.getInt32(ptr, true);
    const bytes = new Uint8Array(memory.buffer, ptr + 4, len);
    return new TextDecoder().decode(bytes);
}

function readWasmStringArray(memory: WebAssembly.Memory, arrPtr: number): string[] {
    const dv = new DataView(memory.buffer);
    const len = dv.getInt32(arrPtr, true);
    const out: string[] = [];
    for (let i = 0; i < len; i++) {
        const strPtr = dv.getInt32(arrPtr + 4 + i * 4, true);
        out.push(readWasmString(memory, strPtr));
    }
    return out;
}

// =============================================================================
// 1. Lexicographical String <, <=, >, >= in Stage 0 & Stage 2
// =============================================================================

describe.each<BackendMode>(["stage0", "stage2"])(
    "String relational comparisons (<, <=, >, >=) [%s]",
    (backend) => {
        it("compares heap-allocated strings by content even when earlier strings have higher heap pointers", async () => {
            const h = mkAst();
            // Allocate "ab" FIRST (lower heap pointer) and "" / "aa" AFTER (higher heap pointers).
            // Raw pointer comparison would invert every single one of these!
            const mod = h.mod([
                h.fn("main", [], INT, [
                    // Unannotated `let`s also verify Stage 2 scanner detects String operands
                    // without requiring explicit type annotations on locals.
                    h.let_("late", h.call("string_concat", h.lit("a"), h.lit("b"))),
                    h.let_("empty", h.call("substring", h.id("late"), h.lit(0), h.lit(0))),
                    h.let_("early", h.call("string_concat", h.lit("a"), h.lit("a"))),
                    h.let_("sameAsLate", h.call("string_concat", h.lit("a"), h.lit("b"))),

                    // Encode 12 boolean assertions into a bitmask so all are verified in one run
                    h.let_("b0", h.if_(h.bin("<", h.id("empty"), h.id("late")), [h.lit(1)], [h.lit(0)]), INT),
                    h.let_("b1", h.if_(h.bin("<=", h.id("empty"), h.id("late")), [h.lit(2)], [h.lit(0)]), INT),
                    h.let_("b2", h.if_(h.bin(">", h.id("late"), h.id("empty")), [h.lit(4)], [h.lit(0)]), INT),
                    h.let_("b3", h.if_(h.bin(">=", h.id("empty"), h.id("late")), [h.lit(0)], [h.lit(8)]), INT),

                    h.let_("b4", h.if_(h.bin("<", h.id("early"), h.id("late")), [h.lit(16)], [h.lit(0)]), INT),
                    h.let_("b5", h.if_(h.bin("<", h.id("late"), h.id("early")), [h.lit(0)], [h.lit(32)]), INT),
                    h.let_("b6", h.if_(h.bin(">", h.id("late"), h.id("early")), [h.lit(64)], [h.lit(0)]), INT),
                    h.let_("b7", h.if_(h.bin(">=", h.id("early"), h.id("late")), [h.lit(0)], [h.lit(128)]), INT),

                    // Equal-content strings at distinct heap addresses
                    h.let_("b8", h.if_(h.bin("<=", h.id("late"), h.id("sameAsLate")), [h.lit(256)], [h.lit(0)]), INT),
                    h.let_("b9", h.if_(h.bin(">=", h.id("late"), h.id("sameAsLate")), [h.lit(512)], [h.lit(0)]), INT),
                    h.let_("b10", h.if_(h.bin("<", h.id("late"), h.id("sameAsLate")), [h.lit(0)], [h.lit(1024)]), INT),
                    h.let_("b11", h.if_(h.bin(">", h.id("late"), h.id("sameAsLate")), [h.lit(0)], [h.lit(2048)]), INT),

                    h.bin("+", h.id("b0"),
                        h.bin("+", h.id("b1"),
                            h.bin("+", h.id("b2"),
                                h.bin("+", h.id("b3"),
                                    h.bin("+", h.id("b4"),
                                        h.bin("+", h.id("b5"),
                                            h.bin("+", h.id("b6"),
                                                h.bin("+", h.id("b7"),
                                                    h.bin("+", h.id("b8"),
                                                        h.bin("+", h.id("b9"),
                                                            h.bin("+", h.id("b10"), h.id("b11")))))))))))),
                ]),
            ]);

            const wasm = await compileModuleForBackend(mod, backend);
            expect(WebAssembly.Module.imports(new WebAssembly.Module(wasm))).toEqual([]);
            const res = await runDirect(wasm);
            expect(res.exitCode).toBe(0);
            expect(res.returnValue).toBe((1 << 12) - 1);
        });

        it("evaluates lexicographical ordering across prefix, case, equality, and UTF-8 bytes", async () => {
            const h = mkAst();
            const cases: [BinaryOperator, string, string, boolean][] = [
                ["<", "a", "b", true],
                ["<", "b", "a", false],
                ["<", "ab", "ac", true],
                [">", "ac", "ab", true],
                ["<", "a", "aa", true],
                [">", "aa", "a", true],
                ["<=", "aa", "a", false],
                ["<", "Z", "a", true],
                [">", "a", "Z", true],
                ["<=", "abc", "abc", true],
                [">=", "abc", "abc", true],
                ["<", "abc", "abc", false],
                [">", "abc", "abc", false],
                ["<", "", "a", true],
                [">", "a", "", true],
                ["<=", "", "", true],
                [">=", "", "", true],
                // Unsigned UTF-8 byte order (0x7A 'z' < 0xC3 0xA4 'ä' < 0xC3 0xB6 'ö')
                ["<", "z", "ä", true],
                ["<", "ä", "ö", true],
                [">", "ö", "z", true],
            ];

            const fns: FunctionDef[] = [
                h.fn("cmp_lt", [["a", STR], ["b", STR]], BOOL, [h.bin("<", h.id("a"), h.id("b"))], true),
                h.fn("cmp_le", [["a", STR], ["b", STR]], BOOL, [h.bin("<=", h.id("a"), h.id("b"))], true),
                h.fn("cmp_gt", [["a", STR], ["b", STR]], BOOL, [h.bin(">", h.id("a"), h.id("b"))], true),
                h.fn("cmp_ge", [["a", STR], ["b", STR]], BOOL, [h.bin(">=", h.id("a"), h.id("b"))], true),
                h.fn(
                    "main",
                    [],
                    INT,
                    cases.map(([op, lhs, rhs, expected], idx) => {
                        const fnName = op === "<" ? "cmp_lt" : op === "<=" ? "cmp_le" : op === ">" ? "cmp_gt" : "cmp_ge";
                        const actual = h.call(fnName, h.lit(lhs), h.lit(rhs));
                        return h.let_(
                            `c${idx}`,
                            h.if_(h.bin("==", actual, h.lit(expected)), [h.lit(1)], [h.lit(0)]),
                            INT,
                        );
                    }).concat([
                        cases.reduce<Expression>(
                            (acc, _, idx) => (idx === 0 ? h.id("c0") : h.bin("+", acc, h.id(`c${idx}`))),
                            h.lit(0),
                        ),
                    ]),
                ),
            ];

            const wasm = await compileModuleForBackend(h.mod(fns), backend);
            expect(WebAssembly.Module.imports(new WebAssembly.Module(wasm))).toEqual([]);
            const res = await runDirect(wasm);
            expect(res.exitCode).toBe(0);
            expect(res.returnValue).toBe(cases.length);
        });

        it("sorts Array<String> lexicographically via array_sortBy with 0 host imports", async () => {
            const h = mkAst();
            // Build strings in reverse-lexicographical heap allocation order so
            // pointer order disagrees with lexicographical order on every element.
            const makeInput = () =>
                h.arr(
                    h.call("string_concat", h.lit("ch"), h.lit("erry")),
                    h.call("string_concat", h.lit("ba"), h.lit("nana")),
                    h.call("string_concat", h.lit("ap"), h.lit("ricot")),
                    h.call("string_concat", h.lit("ap"), h.lit("ple")),
                    h.call("string_concat", h.lit("Ze"), h.lit("bra")),
                    h.call("substring", h.lit("nonempty"), h.lit(0), h.lit(0)),
                );

            const mod = h.mod([
                h.fn("sort_asc", [], ARR(STR), [
                    h.let_("items", makeInput(), ARR(STR)),
                    h.call(
                        "array_sortBy",
                        h.id("items"),
                        h.lam([["a", STR], ["b", STR]], [
                            h.if_(
                                h.bin("<", h.id("a"), h.id("b")),
                                [h.lit(-1)],
                                [h.if_(h.bin(">", h.id("a"), h.id("b")), [h.lit(1)], [h.lit(0)])],
                            ),
                        ]),
                    ),
                ], true),
                h.fn("sort_desc", [], ARR(STR), [
                    h.let_("items", makeInput(), ARR(STR)),
                    h.call(
                        "array_sortBy",
                        h.id("items"),
                        h.lam([["a", STR], ["b", STR]], [
                            h.if_(
                                h.bin(">", h.id("a"), h.id("b")),
                                [h.lit(-1)],
                                [h.if_(h.bin("<", h.id("a"), h.id("b")), [h.lit(1)], [h.lit(0)])],
                            ),
                        ]),
                    ),
                ], true),
                h.fn("main", [], INT, [h.lit(0)]),
            ]);

            const wasm = await compileModuleForBackend(mod, backend);
            const wasmMod = new WebAssembly.Module(wasm);
            expect(WebAssembly.Module.imports(wasmMod)).toEqual([]);

            const instance = new WebAssembly.Instance(wasmMod, {});
            const memory = instance.exports.memory as WebAssembly.Memory;
            const sortAsc = instance.exports.sort_asc as () => number;
            const sortDesc = instance.exports.sort_desc as () => number;

            const ascPtr = sortAsc();
            expect(readWasmStringArray(memory, ascPtr)).toEqual([
                "",
                "Zebra",
                "apple",
                "apricot",
                "banana",
                "cherry",
            ]);

            const descPtr = sortDesc();
            expect(readWasmStringArray(memory, descPtr)).toEqual([
                "cherry",
                "banana",
                "apricot",
                "apple",
                "Zebra",
                "",
            ]);
        });
    },
);

describe("Stage 0 tree-shaking of __string_cmp", () => {
    it("does not emit __string_cmp when module has no String relational comparisons", async () => {
        const h = mkAst();
        const mod = h.mod([
            h.fn("main", [], BOOL, [h.bin("<", h.lit(1), h.lit(2))]),
        ]);
        const checked = await check(mod);
        expect(checked.ok).toBe(true);
        const res = compile(checked.module!, {
            typeInfo: checked.typeInfo,
            backend: "typescript",
            emitWat: true,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.wat).not.toContain("__string_cmp");
        }
    });
});

// =============================================================================
// 2. TsBridgeOptions.interfaceName Alias (p4-10)
// =============================================================================

function assertStrictTypeChecks(tsCode: string): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-ts-bridge-r4b-"));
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
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("TsBridgeOptions.interfaceName alias", () => {
    const h = mkAst();
    const sampleMod = h.mod([
        h.fn("add", [["a", INT], ["b", INT]], INT, [h.bin("+", h.id("a"), h.id("b"))], true),
        h.fn("main", [], INT, [h.call("add", h.lit(20), h.lit(22))]),
    ], "custom_api_mod");

    it("emits export interface CustomApi when interfaceName is passed", async () => {
        const tsCode = generateTsBridge(sampleMod, { interfaceName: "CustomApi" });
        expect(tsCode).toContain("export interface CustomApi {");
        expect(tsCode).toContain("): CustomApi {");
        expect(tsCode).toContain("): Promise<CustomApi> {");
        expect(tsCode).not.toContain("export interface EdictBridge");
        assertStrictTypeChecks(tsCode);

        // Verify runtime execution of the generated bridge
        const wasm = await compileModuleForBackend(sampleMod, "stage0");
        const { code } = esbuild.transformSync(tsCode, {
            loader: "ts",
            format: "cjs",
            target: "es2022",
        });
        const cjsMod = { exports: {} as Record<string, unknown> };
        new Function("exports", "module", code)(cjsMod.exports, cjsMod);
        const loadBridgeSync = cjsMod.exports.loadBridgeSync as (
            bytes: Uint8Array,
        ) => { add: (a: number, b: number) => number; main: () => number };
        const bridge = loadBridgeSync(wasm);
        expect(bridge.add(10, 32)).toBe(42);
        expect(bridge.main()).toBe(42);
    });

    it("keeps bridgeInterfaceName taking precedence over interfaceName", () => {
        const tsCode = generateTsBridge(sampleMod, {
            bridgeInterfaceName: "ExplicitBridge",
            interfaceName: "IgnoredAlias",
        });
        expect(tsCode).toContain("export interface ExplicitBridge {");
        expect(tsCode).not.toContain("IgnoredAlias");
    });

    it("keeps bridgeInterfaceName alone and default EdictBridge unchanged", () => {
        const explicitCode = generateTsBridge(sampleMod, { bridgeInterfaceName: "LegacyBridge" });
        expect(explicitCode).toContain("export interface LegacyBridge {");

        const defaultCode = generateTsBridge(sampleMod);
        expect(defaultCode).toContain("export interface EdictBridge {");
    });
});

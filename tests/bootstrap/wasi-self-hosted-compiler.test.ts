// =============================================================================
// Stage 2 p21-1 / p21-3a / p21-3b Parity + Zero-Node WASI Self-Hosted Compiler
// =============================================================================
// Covers:
//   1. p21-1: Short-circuit boolean `and` / `or` via WASM `if (result i32)`
//      (0-byte alloc on matched `or`, div-by-0 guards, side-effect skip, V8 + interpreter parity)
//   2. p21-3a: Inline `string_byte_length(s)` -> direct `i32.load` (0 calls, tree-shaken, UTF-8 parity)
//   3. p21-3b: Pure scalar leaf-inliner 32-node cap (`is_alnum_byte` 17 nodes, `is_name_byte` 26+ nodes
//      inlined to 0 calls in hot TCO byte-scanner loop; non-scalar >15 and scalar >32 NOT inlined)
//   4. Milestone 2a: Zero-Node standalone WASI (`dist/edict-wasi.wasm`) + Cranelift AOT
//      (`dist/edict-wasi.cwasm`) executing live under `wasmtime run` on full AST, compact+regex AST,
//      error paths, and self-compiling `bootstrap/compiler.edict.json` bit-for-bit!

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
    BinaryOperator,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import {
    checkAndCompileWithSelfHosted,
    compileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { analyzeProvenSafeChecks, collectProvenSafeNodes } from "../../src/contracts/proven-safe.js";
import {
    buildWasiCompilerArtifacts,
    type BuildWasiCompilerResult,
} from "../../scripts/build-wasi-compiler.js";

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };

let seq = 0;
const uid = (p: string): string => `m21_${p}_${++seq}`;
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

function splitWatFunctions(wat: string): string[] {
    return wat
        .split(/\n(?=\s*\(func )/)
        .filter(b => b.trimStart().startsWith("(func "));
}

function findWatFunction(wat: string, predicate: (fnBlock: string) => boolean): string {
    const found = splitWatFunctions(wat).find(predicate);
    if (!found) {
        throw new Error(`Matching function not found in WAT:\n${wat}`);
    }
    return found;
}

function extractExportedWatFunction(wat: string, exportName: string): string {
    const expMatch = wat.match(new RegExp(`\\(export "${exportName}" \\(func (\\$[\\w]+|\\d+)\\)\\)`));
    if (!expMatch) {
        throw new Error(`Export "${exportName}" not found in WAT:\n${wat}`);
    }
    const expRef = expMatch[1]!.startsWith("$") ? expMatch[1]! : `$${expMatch[1]!}`;
    const expFn = findWatFunction(wat, b => b.trimStart().startsWith(`(func ${expRef} `));
    const trampCall = expFn.match(/i32\.const 0[\s\S]*?\bcall (\$[\w]+|\d+)\b/);
    if (trampCall) {
        const targetRef = trampCall[1]!.startsWith("$") ? trampCall[1]! : `$${trampCall[1]!}`;
        return findWatFunction(wat, b => b.trimStart().startsWith(`(func ${targetRef} `));
    }
    return expFn;
}

function extractInnermostLoopWat(fnWat: string): string {
    const lines = fnWat.split("\n");
    let loopLine = -1;
    for (let i = 0; i < lines.length; i++) {
        if (/^\s*loop\b/.test(lines[i]!)) loopLine = i;
    }
    if (loopLine < 0) throw new Error(`No loop instruction found in WAT:\n${fnWat}`);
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

function listCalls(watSnippet: string): string[] {
    return watSnippet.match(/\bcall\s+\$?[\w]+\b/g) ?? [];
}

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

function hasCommand(cmd: string): boolean {
    const r = spawnSync(cmd, ["--version"], { stdio: "ignore" });
    return r.status === 0;
}

// =============================================================================
// 1. Stage 2 p21-1: Short-circuit boolean `and` / `or`
// =============================================================================

describe("Stage 2 p21-1: Short-circuit boolean and/or via WASM if (result i32)", () => {
    it("allocates 0 bytes on matched `or` branch, guards div-by-0 on `and`/`or`, and matches V8 + interpreter", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);

        // Matched `or` branch must skip RHS string allocation (`s + "_fallback"` -> 0 bytes allocated!)
        const checkTagFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "checkTag",
            export: true,
            params: [param("s", TStr)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [
                bin("or",
                    bin("==", id("s"), lit("alpha")),
                    bin("or",
                        bin("==", id("s"), lit("beta")),
                        bin("==", call("string_concat", [id("s"), lit("_suffix")]), lit("gamma_suffix")),
                    ),
                ),
            ],
        };

        // Div-by-0 guard with `and`: d != 0 and 100 / d > 5 (must NOT trap when d == 0!)
        const safeDivAndFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "safeDivAnd",
            export: true,
            params: [param("d", TInt)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [
                bin("and",
                    bin("!=", id("d"), lit(0)),
                    bin(">", bin("/", lit(100), id("d")), lit(5)),
                ),
            ],
        };

        // Div-by-0 guard with `or`: d == 0 or 100 / d > 5 (must NOT trap when d == 0!)
        const safeDivOrFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "safeDivOr",
            export: true,
            params: [param("d", TInt)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [
                bin("or",
                    bin("==", id("d"), lit(0)),
                    bin(">", bin("/", lit(100), id("d")), lit(5)),
                ),
            ],
        };

        const mod = makeMod("m21_short_circuit", [checkTagFn, safeDivAndFn, safeDivOrFn]);
        const s2 = checkAndCompileWithSelfHosted(mod, { emitWat: true });
        expect(s2?.ok, !s2?.ok ? JSON.stringify(s2?.errors) : "").toBe(true);
        if (!s2?.ok) return;

        // WAT must emit structured `if (result i32)` for short-circuiting
        const andWat = extractExportedWatFunction(s2.wat!, "safeDivAnd");
        const orWat = extractExportedWatFunction(s2.wat!, "safeDivOr");
        expect(andWat).toContain("if (result i32)");
        expect(orWat).toContain("if (result i32)");

        // Execute on both V8 native WASM and pure-JS wasm-interpreter
        for (const useInterp of [false, true]) {
            const inst = useInterp
                ? wasmInstantiate(s2.wasm).instance
                : new WebAssembly.Instance(new WebAssembly.Module(s2.wasm));
            const mem = inst.exports.memory as WebAssembly.Memory;
            const alloc = inst.exports.__alloc as (n: number) => number;
            const getHeap = inst.exports.__get_heap_ptr as () => number;
            const setHeap = inst.exports.__set_heap_ptr as (p: number) => void;
            const checkTag = inst.exports.checkTag as (s: number) => number;
            const safeDivAnd = inst.exports.safeDivAnd as (d: number) => number;
            const safeDivOr = inst.exports.safeDivOr as (d: number) => number;

            const sAlpha = writeWasmString(mem, alloc, "alpha");
            const sBeta = writeWasmString(mem, alloc, "beta");
            const sGamma = writeWasmString(mem, alloc, "gamma");
            const sOther = writeWasmString(mem, alloc, "delta");
            const baseHeap = getHeap();

            // Short-circuit `or`: matching first or second branch allocates ZERO bytes!
            expect(checkTag(sAlpha)).toBe(1);
            expect(getHeap() - baseHeap).toBe(0);
            expect(checkTag(sBeta)).toBe(1);
            expect(getHeap() - baseHeap).toBe(0);

            // Reaching third branch evaluates RHS concat and returns true/false accurately
            expect(checkTag(sGamma)).toBe(1);
            expect(getHeap() - baseHeap).toBeGreaterThan(0);
            setHeap(baseHeap);
            expect(checkTag(sOther)).toBe(0);
            setHeap(baseHeap);

            // Div-by-0 guards: d=0 does NOT trap!
            expect(safeDivAnd(0)).toBe(0);
            expect(safeDivAnd(10)).toBe(1); // 100/10 = 10 > 5
            expect(safeDivAnd(50)).toBe(0); // 100/50 = 2 <= 5
            expect(safeDivOr(0)).toBe(1);
            expect(safeDivOr(10)).toBe(1);
            expect(safeDivOr(50)).toBe(0);
        }
    });

    it("skips impure RHS side effects when short-circuited", async () => {
        const pingFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "ping",
            params: [param("tag", TStr), param("ret", TBool)],
            effects: ["io"],
            returnType: TBool,
            contracts: [],
            body: [call("print", [id("tag")]), id("ret")],
        };
        const mainFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "main",
            params: [],
            effects: ["io"],
            returnType: TInt,
            contracts: [],
            body: [
                let_("a", TBool, bin("and", lit(false), call("ping", [lit("SKIP_AND"), lit(true)]))),
                let_("b", TBool, bin("or", lit(true), call("ping", [lit("SKIP_OR"), lit(false)]))),
                let_("c", TBool, bin("and", lit(true), call("ping", [lit("RUN_AND"), lit(true)]))),
                let_("d", TBool, bin("or", lit(false), call("ping", [lit("RUN_OR"), lit(true)]))),
                if_(bin("and", bin("and", bin("==", id("a"), lit(false)), id("b")), bin("and", id("c"), id("d"))), [lit(1)], [lit(0)]),
            ],
        };
        const mod = makeMod("m21_sc_effects", [pingFn, mainFn]);
        const s2 = checkAndCompileWithSelfHosted(mod);
        expect(s2?.ok, !s2?.ok ? JSON.stringify(s2?.errors) : "").toBe(true);
        if (!s2?.ok) return;

        const r = await runDirect(s2.wasm, "main");
        expect(r.exitCode).toBe(0);
        expect(r.returnValue).toBe(1);
        expect(r.output).toBe("RUN_ANDRUN_OR");
    });
});

// =============================================================================
// 2. Stage 2 p21-3a: Inline `string_byte_length(s)` -> single `i32.load`
// =============================================================================

describe("Stage 2 p21-3a: Inline string_byte_length(s) -> i32.load", () => {
    it("inlines string_byte_length(s) with 0 calls in WAT, tree-shakes helper, and preserves exact UTF-8 byte counts", () => {
        const byteLenFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "byteLen",
            export: true,
            params: [param("s", TStr)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [call("string_byte_length", [id("s")])],
        };

        const mod = makeMod("m21_inline_str_byte_len", [byteLenFn]);
        const s2 = checkAndCompileWithSelfHosted(mod, { emitWat: true });
        expect(s2?.ok, !s2?.ok ? JSON.stringify(s2?.errors) : "").toBe(true);
        if (!s2?.ok) return;

        const fnWat = extractExportedWatFunction(s2.wat!, "byteLen");
        expect(listCalls(fnWat)).toEqual([]);
        expect(fnWat).toContain("i32.load");

        // Confirm tree-shaken: no standalone `string_byte_length` helper function emitted
        const allFns = splitWatFunctions(s2.wat!);
        const i32LoadOnlyHelpers = allFns.filter(
            f => f.includes("(param i32) (result i32)") && f.includes("i32.load") && !f.includes("(param i32 i32)"),
        );
        // Only the export trampoline or zero helpers (trampoline calls byteLen with env=0, does not i32.load)
        expect(i32LoadOnlyHelpers.length).toBe(0);

        const cases: Array<[string, number]> = [
            ["", 0],
            ["hello", 5],
            ["café", 5],       // 'é' = 2 UTF-8 bytes
            ["四", 3],         // CJK = 3 UTF-8 bytes
            ["🚀", 4],         // emoji = 4 UTF-8 bytes
            ["aé四🚀", 10],    // 1 + 2 + 3 + 4 = 10 bytes
        ];

        for (const useInterp of [false, true]) {
            const inst = useInterp
                ? wasmInstantiate(s2.wasm).instance
                : new WebAssembly.Instance(new WebAssembly.Module(s2.wasm));
            const mem = inst.exports.memory as WebAssembly.Memory;
            const alloc = inst.exports.__alloc as (n: number) => number;
            const byteLen = inst.exports.byteLen as (p: number) => number;

            for (const [text, expectedBytes] of cases) {
                const ptr = writeWasmString(mem, alloc, text);
                expect(byteLen(ptr)).toBe(expectedBytes);
            }
        }
    });
});

// =============================================================================
// 3. Stage 2 p21-3b: Pure scalar leaf-inliner AST node cap 15 -> 32
// =============================================================================

describe("Stage 2 p21-3b: Pure scalar leaf-inliner cap raised 15 -> 32", () => {
    it("inlines 26-node pure scalar is_name_byte(b) to 0 calls inside hot TCO byte-scanner loop", async () => {
        // 26-node pure scalar byte classifier:
        // (b >= 97 and b <= 122) or (b >= 65 and b <= 90) or (b >= 48 and b <= 57) or b == 95
        // Node count: 3 * 7 + 2 + 3 + 1 = 27 nodes (<= 32 scalar cap, > 15 general cap!)
        const isNameByteFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "is_name_byte",
            export: true,
            params: [param("b", TInt)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [
                bin("or",
                    bin("or",
                        bin("and", bin(">=", id("b"), lit(97)), bin("<=", id("b"), lit(122))),
                        bin("and", bin(">=", id("b"), lit(65)), bin("<=", id("b"), lit(90))),
                    ),
                    bin("or",
                        bin("and", bin(">=", id("b"), lit(48)), bin("<=", id("b"), lit(57))),
                        bin("==", id("b"), lit(95)),
                    ),
                ),
            ],
        };

        // Oversized pure scalar helper (35 AST nodes > 32 cap) must NOT be inlined
        const hugeScalarFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "huge_scalar",
            params: [param("x", TInt)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                bin("+",
                    bin("+",
                        bin("+", bin("+", bin("+", id("x"), lit(1)), bin("+", id("x"), lit(2))), bin("+", bin("+", id("x"), lit(3)), bin("+", id("x"), lit(4)))),
                        bin("+", bin("+", bin("+", id("x"), lit(5)), bin("+", id("x"), lit(6))), bin("+", bin("+", id("x"), lit(7)), bin("+", id("x"), lit(8)))),
                    ),
                    bin("+", id("x"), lit(9)),
                ),
            ],
        };

        // Non-scalar helper with 17 AST nodes (> 15 general cap) must NOT be inlined
        const bigStrHelperFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "big_str_helper",
            params: [param("s", TStr), param("x", TInt)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                bin("+",
                    call("string_byte_length", [id("s")]),
                    bin("+",
                        bin("+", bin("+", id("x"), lit(1)), bin("+", id("x"), lit(2))),
                        bin("+", bin("+", id("x"), lit(3)), bin("+", id("x"), lit(4))),
                    ),
                ),
            ],
        };

        const scanNameLenFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "scanNameLen",
            export: true,
            params: [param("buf", TBytes), param("i", TInt), param("n", TInt), param("acc", TInt)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [
                { kind: "pre", id: uid("pre"), condition: bin(">=", id("i"), lit(0)) },
                { kind: "pre", id: uid("pre"), condition: bin("<=", id("n"), call("bytes_length", [id("buf")])) },
            ],
            body: [
                if_(
                    bin(">=", id("i"), id("n")),
                    [id("acc")],
                    [
                        let_("b", TInt, call("bytes_byte_at", [id("buf"), id("i")])),
                        let_("nextAcc", TInt, if_(call("is_name_byte", [id("b")]), [bin("+", id("acc"), lit(1))], [id("acc")])),
                        call("scanNameLen", [id("buf"), bin("+", id("i"), lit(1)), id("n"), id("nextAcc")]),
                    ],
                ),
            ],
        };

        const checkGuardsFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "checkGuards",
            export: true,
            params: [param("s", TStr), param("x", TInt)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                bin("+", call("huge_scalar", [id("x")]), call("big_str_helper", [id("s"), id("x")])),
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
                let_("buf", TBytes, call("string_to_bytes", [lit("Hello_World_42!@#")])),
                let_("cnt", TInt, call("scanNameLen", [id("buf"), lit(0), call("bytes_length", [id("buf")]), lit(0)])),
                let_("g", TInt, call("checkGuards", [lit("ab"), lit(1)])),
                bin("+", id("cnt"), id("g")),
            ],
        };

        const mod = makeMod("m21_scalar_leaf_32", [
            isNameByteFn,
            hugeScalarFn,
            bigStrHelperFn,
            scanNameLenFn,
            checkGuardsFn,
            mainFn,
        ]);

        const ck = await check(mod);
        expect(ck.ok, !ck.ok ? JSON.stringify(ck.errors) : "").toBe(true);
        if (!ck.ok) return;
        const proven = collectProvenSafeNodes(analyzeProvenSafeChecks(ck.module));

        const s0 = compile(ck.module, { typeInfo: ck.typeInfo, backend: "typescript", provenSafeNodes: proven });
        expect(s0.ok).toBe(true);
        if (!s0.ok) return;

        const s2 = compileWithSelfHosted(ck.module, { emitWat: true, provenSafeNodes: proven });
        expect(s2?.ok, !s2?.ok ? JSON.stringify(s2?.errors) : "").toBe(true);
        if (!s2?.ok) return;

        // 27-node pure scalar `is_name_byte` inlined -> ZERO calls in hot TCO loop!
        const scanWat = extractExportedWatFunction(s2.wat!, "scanNameLen");
        const hotLoopWat = extractInnermostLoopWat(scanWat);
        expect(listCalls(hotLoopWat)).toEqual([]);

        // >32-node scalar (`huge_scalar`) and >15-node non-scalar (`big_str_helper`) remain direct calls (2 calls)!
        const guardsWat = extractExportedWatFunction(s2.wat!, "checkGuards");
        expect(listCalls(guardsWat).length).toBe(2);

        // Exact parity across Stage 0 (V8), Stage 2 (V8), and Stage 2 (wasm-interpreter)
        const r0 = await runDirect(s0.wasm, "main");
        const r2 = await runDirect(s2.wasm, "main");
        const ri = (wasmInstantiate(s2.wasm).instance.exports.main as () => number)();
        // cnt = 14 ("Hello_World_42"), huge_scalar(1) = 9 + 45 = 54, big_str_helper("ab", 1) = 2 + 4 + 10 = 16 => 84
        expect(r2.returnValue).toBe(84);
        expect(r2.returnValue).toBe(r0.returnValue);
        expect(ri).toBe(84);
    });
});

// =============================================================================
// 4. Milestone 2a: Zero-Node Standalone WASI & Cranelift AOT Self-Hosted Compiler
// =============================================================================

describe("Milestone 2a: Standalone Zero-Node WASI & Cranelift AOT Self-Hosted Compiler", () => {
    const canRunWasmtime = hasCommand("wasmtime") && hasCommand("wasm-tools");
    let tempDir = "";
    let artifacts: BuildWasiCompilerResult | null = null;

    beforeAll(() => {
        if (!canRunWasmtime) return;
        tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-compiler-test-"));
        artifacts = buildWasiCompilerArtifacts({
            compilerWasmPath: resolve("dist/compiler.wasm"),
            wasmOutPath: join(tempDir, "edict-wasi.wasm"),
            cwasmOutPath: join(tempDir, "edict-wasi.cwasm"),
        });
    });

    afterAll(() => {
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it.skipIf(!canRunWasmtime)("imports ONLY wasi_snapshot_preview1 (zero JS/host imports) and passes wasm-tools validate", () => {
        expect(artifacts).not.toBeNull();
        const mod = new WebAssembly.Module(artifacts!.wasmBytes);
        const imports = WebAssembly.Module.imports(mod);
        expect(imports.length).toBeGreaterThan(0);
        for (const imp of imports) {
            expect(imp.module).toBe("wasi_snapshot_preview1");
        }
        expect(artifacts!.wasiImports).toEqual([
            "args_get",
            "args_sizes_get",
            "fd_read",
            "fd_write",
            "proc_exit",
        ]);
        const exports = WebAssembly.Module.exports(mod).map(e => e.name);
        expect(exports).toContain("_start");
        expect(exports).toContain("memory");
        expect(artifacts!.cwasmBytes.length).toBeGreaterThan(0);
    });

    it.skipIf(!canRunWasmtime)("compiles full Edict AST (examples/fibonacci.edict.json) under wasmtime WASI & AOT with zero Node -> fib(10) === 55", () => {
        const fibJson = readFileSync(resolve("examples/fibonacci.edict.json"), "utf-8");

        // 1. WASI JSON mode (`wasmtime run edict-wasi.wasm --checked`)
        const rJson = spawnSync("wasmtime", ["run", artifacts!.wasmPath, "--checked"], {
            input: fibJson,
            encoding: "utf-8",
            maxBuffer: 16 * 1024 * 1024,
        });
        expect(rJson.status, rJson.stderr).toBe(0);
        const parsed = JSON.parse(rJson.stdout) as { ok: boolean; wasm: string };
        expect(parsed.ok).toBe(true);
        const wasmFromJson = new Uint8Array(Buffer.from(parsed.wasm, "base64"));

        // 2. Cranelift AOT `--raw-wasm` mode (`wasmtime run --allow-precompiled edict-wasi.cwasm --checked --raw-wasm`)
        const rAot = spawnSync(
            "wasmtime",
            ["run", "--allow-precompiled", artifacts!.cwasmPath, "--checked", "--raw-wasm"],
            {
                input: fibJson,
                maxBuffer: 16 * 1024 * 1024,
            },
        );
        expect(rAot.status, rAot.stderr.toString("utf-8")).toBe(0);
        const wasmFromAot = new Uint8Array(rAot.stdout);

        // WASI JSON-decoded bytes === AOT raw bytes bit-for-bit!
        expect(Buffer.compare(wasmFromJson, wasmFromAot)).toBe(0);

        // Execute compiled WASM in both V8 and wasm-interpreter -> fib(10) === 55!
        const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasmFromAot));
        expect((v8Inst.exports.main as () => number)()).toBe(55);
        const interpInst = wasmInstantiate(wasmFromAot).instance;
        expect((interpInst.exports.main as () => number)()).toBe(55);

        // Also check default full-check mode (no --checked) on contract-free examples/arithmetic.edict.json
        const arithJson = readFileSync(resolve("examples/arithmetic.edict.json"), "utf-8");
        const rArith = spawnSync(
            "wasmtime",
            ["run", "--allow-precompiled", artifacts!.cwasmPath, "--raw-wasm"],
            {
                input: arithJson,
                maxBuffer: 16 * 1024 * 1024,
            },
        );
        expect(rArith.status, rArith.stderr.toString("utf-8")).toBe(0);
        const arithInst = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(rArith.stdout)));
        expect((arithInst.exports.main as () => number)()).toBe(7);
    });

    it.skipIf(!canRunWasmtime)("compiles compact AST with static literal regex under wasmtime WASI & AOT with zero Node", () => {
        // Compact AST using canonical short keys (`k`, `n`, `ds`, `ps`, `t`, `fx`, `rt`, `b`, `fn`, `as`, `v`, `cd`, `od`, `ex`)
        // AND static literal regex (`regexTest("^[a-z]+-[0-9]+$", s)`) compiled natively inside WASM!
        const compactRegexAst = {
            k: "mod",
            n: "compact_regex_wasi",
            im: [],
            ds: [
                {
                    k: "fn",
                    n: "matchesCode",
                    ex: true,
                    ps: [{ n: "s", t: { k: "b", n: "String" } }],
                    fx: ["pure"],
                    rt: { k: "b", n: "Bool" },
                    b: [
                        {
                            k: "c",
                            fn: { k: "id", n: "regexTest" },
                            as: [
                                { k: "lit", v: "^[a-z]+-[0-9]+$" },
                                { k: "id", n: "s" },
                            ],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "main",
                    ps: [],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    b: [
                        {
                            k: "if",
                            cd: {
                                k: "bin",
                                op: "and",
                                l: { k: "c", fn: { k: "id", n: "matchesCode" }, as: [{ k: "lit", v: "item-42" }] },
                                r: {
                                    k: "un",
                                    op: "not",
                                    od: { k: "c", fn: { k: "id", n: "matchesCode" }, as: [{ k: "lit", v: "BAD_99" }] },
                                },
                            },
                            th: [{ k: "lit", v: 1 }],
                            el: [{ k: "lit", v: 0 }],
                        },
                    ],
                },
            ],
        };
        const compactJson = JSON.stringify(compactRegexAst);

        // Run through BOTH WASI .wasm (JSON mode) and AOT .cwasm (--raw-wasm mode) with full Stage 2 checks!
        const rWasi = spawnSync("wasmtime", ["run", artifacts!.wasmPath], {
            input: compactJson,
            encoding: "utf-8",
            maxBuffer: 16 * 1024 * 1024,
        });
        expect(rWasi.status, rWasi.stderr).toBe(0);
        const outJson = JSON.parse(rWasi.stdout) as { ok: boolean; wasm: string };
        expect(outJson.ok).toBe(true);
        const wasmWasi = new Uint8Array(Buffer.from(outJson.wasm, "base64"));

        const rAot = spawnSync(
            "wasmtime",
            ["run", "--allow-precompiled", artifacts!.cwasmPath, "--raw-wasm"],
            {
                input: compactJson,
                maxBuffer: 16 * 1024 * 1024,
            },
        );
        expect(rAot.status, rAot.stderr.toString("utf-8")).toBe(0);
        const wasmAot = new Uint8Array(rAot.stdout);
        expect(Buffer.compare(wasmWasi, wasmAot)).toBe(0);

        // Compiled module has 0 host imports (pure-WASM precompiled static NFA!) and returns exact results
        const mod = new WebAssembly.Module(wasmAot);
        expect(WebAssembly.Module.imports(mod)).toEqual([]);

        for (const useInterp of [false, true]) {
            const inst = useInterp
                ? wasmInstantiate(wasmAot).instance
                : new WebAssembly.Instance(mod);
            const mem = inst.exports.memory as WebAssembly.Memory;
            const alloc = inst.exports.__alloc as (n: number) => number;
            const matchesCode = inst.exports.matchesCode as (p: number) => number;
            expect((inst.exports.main as () => number)()).toBe(1);
            expect(matchesCode(writeWasmString(mem, alloc, "abc-123"))).toBe(1);
            expect(matchesCode(writeWasmString(mem, alloc, "abc-"))).toBe(0);
            expect(matchesCode(writeWasmString(mem, alloc, "ABC-123"))).toBe(0);
        }
    });

    it.skipIf(!canRunWasmtime)("exits 1 and writes structured error JSON to stderr on compile error", () => {
        const badAst = JSON.stringify({
            kind: "module",
            id: "mod-bad-001",
            name: "bad_mod",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-bad",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "ident", id: "id-undef-001", name: "does_not_exist" }],
                },
            ],
        });

        const r = spawnSync("wasmtime", ["run", "--allow-precompiled", artifacts!.cwasmPath], {
            input: badAst,
            encoding: "utf-8",
            maxBuffer: 16 * 1024 * 1024,
        });
        expect(r.status).toBe(1);
        expect(r.stdout).toBe("");
        const errJson = JSON.parse(r.stderr);
        expect(errJson.error).toBe("undefined_reference");
    });

    it.skipIf(!canRunWasmtime)("self-compiles bootstrap/compiler.edict.json under wasmtime AOT to exact bit-for-bit dist/compiler.wasm", () => {
        const compilerSrc = readFileSync(resolve("bootstrap/compiler.edict.json"));
        const expected = readFileSync(resolve("dist/compiler.wasm"));

        const t0 = performance.now();
        const r = spawnSync(
            "wasmtime",
            ["run", "--allow-precompiled", artifacts!.cwasmPath, "--raw-wasm"],
            {
                input: compilerSrc,
                maxBuffer: 64 * 1024 * 1024,
            },
        );
        const dtMs = performance.now() - t0;
        expect(r.status, r.stderr.toString("utf-8")).toBe(0);
        expect(r.stdout.length).toBe(expected.length);
        expect(Buffer.compare(r.stdout, expected)).toBe(0);
        console.log(
            `[WASI AOT self-host] compiled bootstrap/compiler.edict.json -> ${r.stdout.length}B (bit-for-bit identical to dist/compiler.wasm) in ${dtMs.toFixed(1)}ms`,
        );
    });
});

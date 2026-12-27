// =============================================================================
// Round 22: Stage 2 Parity for N-ary string_concat / '+' Chain Fusion
//           and Tiny Pure Leaf-Helper Inlining
// =============================================================================

import { describe, it, expect } from "vitest";
import { startCpuTimer, elapsedCpuMs } from "../helpers/bench-clock.js";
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
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };

let seq = 0;
const uid = (p: string): string => `r22_${p}_${++seq}`;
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

/** Extract all `(func ...)` blocks from disassembled WAT. */
function splitWatFunctions(wat: string): string[] {
    return wat
        .split(/\n(?=\s*\(func )/)
        .filter(b => b.trimStart().startsWith("(func "));
}

/** Find a defined function block in disassembled WAT matching a predicate. */
function findWatFunction(wat: string, predicate: (fnBlock: string) => boolean): string {
    const found = splitWatFunctions(wat).find(predicate);
    if (!found) {
        throw new Error(`Matching function not found in WAT:\n${wat}`);
    }
    return found;
}

/** Extract the `(func $name ...)` block for an exported function (following Stage 2 trampoline if present). */
function extractExportedWatFunction(wat: string, exportName: string): string {
    const expMatch = wat.match(new RegExp(`\\(export "${exportName}" \\(func (\\$[\\w]+|\\d+)\\)\\)`));
    if (!expMatch) {
        throw new Error(`Export "${exportName}" not found in WAT:\n${wat}`);
    }
    const expRef = expMatch[1]!.startsWith("$") ? expMatch[1]! : `$${expMatch[1]!}`;
    const expFn = findWatFunction(wat, b => b.trimStart().startsWith(`(func ${expRef} `));
    // Stage 2 wraps user exports in a thin __env=0 trampoline calling the real user function
    const trampCall = expFn.match(/i32\.const 0[\s\S]*?\bcall (\$[\w]+|\d+)\b/);
    if (trampCall) {
        const targetRef = trampCall[1]!.startsWith("$") ? trampCall[1]! : `$${trampCall[1]!}`;
        return findWatFunction(wat, b => b.trimStart().startsWith(`(func ${targetRef} `));
    }
    return expFn;
}

/** Extract the function reference token (e.g. `$__alloc`) for an exported function. */
function getExportedFuncRef(wat: string, exportName: string): string {
    const m = wat.match(new RegExp(`\\(export "${exportName}" \\(func (\\$[\\w]+|\\d+)\\)\\)`));
    if (!m) throw new Error(`Export "${exportName}" not found in WAT`);
    return m[1]!.startsWith("$") ? m[1]! : `$${m[1]!}`;
}

/** Extract the innermost `loop ... end` block from a disassembled function WAT. */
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

/** Count all `call <target>` instructions inside a WAT snippet. */
function listCalls(watSnippet: string): string[] {
    const matches = watSnippet.match(/\bcall\s+\$?[\w]+\b/g);
    return matches ?? [];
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

async function compileBothStages(mod: EdictModule, opts?: { proven?: boolean }) {
    const ck = await check(mod);
    expect(ck.ok, !ck.ok ? JSON.stringify(ck.errors) : "").toBe(true);
    if (!ck.ok) throw new Error("check failed");

    const provenNodes = opts?.proven
        ? collectProvenSafeNodes(analyzeProvenSafeChecks(ck.module))
        : undefined;

    const s0 = compile(ck.module, {
        typeInfo: ck.typeInfo,
        emitWat: true,
        ...(provenNodes ? { provenSafeNodes: provenNodes } : {}),
    });
    expect(s0.ok, !s0.ok ? JSON.stringify(s0.errors) : "").toBe(true);
    if (!s0.ok) throw new Error("Stage 0 compile failed");

    const s2Full = checkAndCompileWithSelfHosted(mod, { emitWat: true });
    expect(s2Full).not.toBeNull();
    expect(s2Full!.ok, !s2Full?.ok ? JSON.stringify(s2Full?.errors) : "").toBe(true);
    if (!s2Full!.ok) throw new Error("Stage 2 checkAndCompile failed");

    const s2Direct = compileWithSelfHosted(ck.module, {
        emitWat: true,
        ...(provenNodes ? { provenSafeNodes: provenNodes } : {}),
    });
    expect(s2Direct).not.toBeNull();
    expect(s2Direct!.ok, !s2Direct?.ok ? JSON.stringify(s2Direct?.errors) : "").toBe(true);
    if (!s2Direct!.ok) throw new Error("Stage 2 compileWithSelfHosted failed");

    return {
        s0: { wasm: s0.wasm, wat: s0.wat ?? "" },
        s2: { wasm: s2Full!.wasm, wat: s2Full!.wat ?? "" },
        s2Direct: { wasm: s2Direct!.wasm, wat: s2Direct!.wat ?? "" },
    };
}

// =============================================================================
// 1. Stage 2 N-ary string_concat / '+' Chain Fusion
// =============================================================================

describe("Round 22 Stage 2: N-ary string_concat / '+' chain fusion", () => {
    it("fuses 6-part formatting, mixed +/-/string_concat, constant folding, and empty strings with 1 __alloc, 0 string_concat calls, and memory.copy", async () => {
        expect(isSelfHostedCompilerAvailable()).toBe(true);

        // 6-part formatting chain: a + " (" + b + ") - " + c + "!"
        const format6Fn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "format6",
            export: true,
            params: [param("a", TStr), param("b", TStr), param("c", TStr)],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [
                bin("+",
                    bin("+",
                        bin("+",
                            bin("+",
                                bin("+", id("a"), lit(" (")),
                                id("b"),
                            ),
                            lit(") - "),
                        ),
                        id("c"),
                    ),
                    lit("!"),
                ),
            ],
        };

        // Right-nested + mixed string_concat + adjacent constant folding + empty string dropping
        const formatMixedFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "formatMixed",
            export: true,
            params: [param("a", TStr), param("b", TStr), param("c", TStr)],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [
                call("string_concat", [
                    bin("+", id("a"), lit("")),
                    call("string_concat", [
                        bin("+", lit("["), lit("UTF8:")),
                        bin("+", id("b"), call("string_concat", [lit("—"), bin("+", id("c"), lit("]"))])),
                    ]),
                ]),
            ],
        };

        // Collapses to 0 parts -> "" (0 alloc, 0 string_concat)
        const emptyChainFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "emptyChain",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [bin("+", bin("+", lit(""), lit("")), call("string_concat", [lit(""), lit("")]))],
        };

        // Collapses to 1 constant folded literal -> "hello world!" (0 alloc, 0 string_concat)
        const constChainFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "constChain",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [bin("+", call("string_concat", [lit("hello"), lit(" ")]), bin("+", lit("world"), lit("!")))],
        };

        // Collapses to 1 dynamic part -> s directly (0 alloc, 0 string_concat)
        const singleDynFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "singleDyn",
            export: true,
            params: [param("s", TStr)],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [bin("+", lit(""), call("string_concat", [id("s"), lit("")]))],
        };

        const mod = makeMod("r22_concat_fusion", [
            format6Fn,
            formatMixedFn,
            emptyChainFn,
            constChainFn,
            singleDynFn,
        ]);

        const { s0, s2, s2Direct } = await compileBothStages(mod);
        expect(Buffer.compare(s2.wasm, s2Direct.wasm)).toBe(0);

        // Inspect Stage 2 disassembled WAT
        const allocRef = getExportedFuncRef(s2.wat, "__alloc");
        const format6Wat = extractExportedWatFunction(s2.wat, "format6");
        const formatMixedWat = extractExportedWatFunction(s2.wat, "formatMixed");
        const emptyWat = extractExportedWatFunction(s2.wat, "emptyChain");
        const constWat = extractExportedWatFunction(s2.wat, "constChain");
        const singleDynWat = extractExportedWatFunction(s2.wat, "singleDyn");

        // format6 and formatMixed: exactly 1 call (to __alloc), 0 string_concat calls, memory.copy emitted!
        expect(listCalls(format6Wat)).toEqual([`call ${allocRef}`]);
        expect(format6Wat).toContain("memory.copy");
        expect(listCalls(formatMixedWat)).toEqual([`call ${allocRef}`]);
        expect(formatMixedWat).toContain("memory.copy");

        // Collapsed 0-part and 1-part chains: ZERO calls (0 __alloc, 0 string_concat)!
        expect(listCalls(emptyWat)).toEqual([]);
        expect(listCalls(constWat)).toEqual([]);
        expect(listCalls(singleDynWat)).toEqual([]);

        // Verify parity across Stage 0 (V8), Stage 2 (V8), and Stage 2 (wasm-interpreter)
        const runSuite = (wasm: Uint8Array, useInterp: boolean) => {
            const inst = useInterp
                ? wasmInstantiate(wasm).instance
                : new WebAssembly.Instance(new WebAssembly.Module(wasm));
            const mem = inst.exports.memory as WebAssembly.Memory;
            const alloc = inst.exports.__alloc as (n: number) => number;
            const w = (s: string) => writeWasmString(mem, alloc, s);
            const r = (p: number) => readWasmString(mem, p);

            const f6 = inst.exports.format6 as (a: number, b: number, c: number) => number;
            const fm = inst.exports.formatMixed as (a: number, b: number, c: number) => number;
            const ec = inst.exports.emptyChain as () => number;
            const cc = inst.exports.constChain as () => number;
            const sd = inst.exports.singleDyn as (s: number) => number;

            return {
                ascii: r(f6(w("alpha"), w("bravo"), w("charlie"))),
                empties: r(f6(w(""), w(""), w(""))),
                utf8: r(f6(w("café"), w("四"), w("🚀"))),
                mixed: r(fm(w("α"), w("βγ"), w("🎯"))),
                mixedEmpty: r(fm(w(""), w(""), w(""))),
                emptyChain: r(ec()),
                constChain: r(cc()),
                singleDyn: r(sd(w("unchanged-🚀"))),
            };
        };

        const outS0 = runSuite(s0.wasm, false);
        const outS2 = runSuite(s2.wasm, false);
        const outInterp = runSuite(s2.wasm, true);

        expect(outS2).toEqual({
            ascii: "alpha (bravo) - charlie!",
            empties: " () - !",
            utf8: "café (四) - 🚀!",
            mixed: "α[UTF8:βγ—🎯]",
            mixedEmpty: "[UTF8:—]",
            emptyChain: "",
            constChain: "hello world!",
            singleDyn: "unchanged-🚀",
        });
        expect(outS2).toEqual(outS0);
        expect(outInterp).toEqual(outS0);
    });

    it("preserves exact left-to-right side-effect evaluation order on nested concat trees", async () => {
        const mod = makeMod("r22_concat_eval_order", [
            {
                kind: "fn",
                id: uid("fn"),
                name: "emit",
                params: [param("s", TStr)],
                effects: ["io"],
                returnType: TStr,
                contracts: [],
                body: [call("print", [id("s")]), id("s")],
            },
            {
                kind: "fn",
                id: uid("fn"),
                name: "main",
                params: [],
                effects: ["io"],
                returnType: TInt,
                contracts: [],
                body: [
                    let_("out", TStr, call("string_concat", [
                        call("emit", [lit("A")]),
                        call("string_concat", [
                            call("emit", [lit("B")]),
                            bin("+", call("emit", [lit("C")]), call("emit", [lit("D")])),
                        ]),
                    ])),
                    call("print", [lit("|")]),
                    call("print", [id("out")]),
                    lit(0),
                ],
            },
        ]);

        const { s0, s2 } = await compileBothStages(mod);
        const allocRef = getExportedFuncRef(s2.wat, "__alloc");
        const mainWat = extractExportedWatFunction(s2.wat, "main");
        // Single fused allocation + memory.copy for the 4-part concat
        expect(listCalls(mainWat).filter(c => c === `call ${allocRef}`).length).toBe(1);
        expect(mainWat).toContain("memory.copy");

        const r0 = await runDirect(s0.wasm, "main");
        const r2 = await runDirect(s2.wasm, "main");
        expect(r0.exitCode).toBe(0);
        expect(r2.exitCode).toBe(0);
        expect(r2.output).toBe("ABCD|ABCD");
        expect(r2.output).toBe(r0.output);
    });

    it("does NOT fuse when string_concat is shadowed by a user function or local variable", async () => {
        // Case 1: Top-level user function `string_concat` returning its first arg
        const modUser = makeMod("r22_shadowed_string_concat", [
            {
                kind: "fn",
                id: uid("fn"),
                name: "string_concat",
                params: [param("a", TStr), param("b", TStr)],
                effects: ["pure"],
                returnType: TStr,
                contracts: [],
                body: [id("a")],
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
                    let_("r1", TStr, call("string_concat", [
                        call("string_concat", [lit("first"), lit("second")]),
                        lit("third"),
                    ])),
                    let_("r2", TStr, bin("+", bin("+", lit("x"), lit("y")), lit("z"))),
                    bin("+", bin("*", call("string_length", [id("r1")]), lit(100)), call("string_length", [id("r2")])),
                ],
            },
        ]);

        const s2User = checkAndCompileWithSelfHosted(modUser, { emitWat: true });
        expect(s2User?.ok, !s2User?.ok ? JSON.stringify(s2User?.errors) : "").toBe(true);
        if (!s2User?.ok) return;
        const mainUserWat = extractExportedWatFunction(s2User.wat!, "main");
        expect(mainUserWat).not.toContain("memory.copy");

        const r2User = await runDirect(s2User.wasm, "main");
        const riUser = (wasmInstantiate(s2User.wasm).instance.exports.main as () => number)();
        // r1 = "first" (len 5), r2 = "xyz" (len 3) -> 503
        expect(r2User.returnValue).toBe(503);
        expect(riUser).toBe(503);

        // Case 2: Local lambda shadowing `string_concat` (full Stage 0 + Stage 2 + interpreter parity)
        const modLocal = makeMod("r22_local_shadowed_string_concat", [
            {
                kind: "fn",
                id: uid("fn"),
                name: "main",
                params: [],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    let_("string_concat", { kind: "fn_type", params: [TStr, TStr], effects: ["pure"], returnType: TStr }, {
                        kind: "lambda",
                        id: uid("lam"),
                        params: [param("a", TStr), param("b", TStr)],
                        body: [id("b")],
                    }),
                    let_("r", TStr, call("string_concat", [
                        call("string_concat", [lit("first"), lit("second")]),
                        lit("third!"),
                    ])),
                    call("string_length", [id("r")]),
                ],
            },
        ]);
        const s2Loc = checkAndCompileWithSelfHosted(modLocal, { emitWat: true });
        expect(s2Loc?.ok, !s2Loc?.ok ? JSON.stringify(s2Loc?.errors) : "").toBe(true);
        if (!s2Loc?.ok) return;
        const mainLocWat = extractExportedWatFunction(s2Loc.wat!, "main");
        expect(mainLocWat).not.toContain("memory.copy");
        expect(mainLocWat).toContain("call_indirect");
        const r2Loc = await runDirect(s2Loc.wasm, "main");
        const riLoc = (wasmInstantiate(s2Loc.wasm).instance.exports.main as () => number)();
        // Returns "third!" -> len 6 (calling local lambda, never fused as builtin)
        expect(r2Loc.returnValue).toBe(6);
        expect(riLoc).toBe(6);
    });

    it("preserves outer TCO COW __string_concat_cow while fusing inner 3-part rhs", async () => {
        const mod = makeMod("r22_tco_cow_concat", [
            {
                kind: "fn",
                id: uid("fn"),
                name: "buildCsv",
                export: true,
                params: [param("acc", TStr), param("item", TStr), param("n", TInt)],
                effects: ["pure"],
                returnType: TStr,
                contracts: [],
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

        const { s0, s2 } = await compileBothStages(mod);
        const allocRef = getExportedFuncRef(s2.wat, "__alloc");
        const csvWat = extractExportedWatFunction(s2.wat, "buildCsv");

        // Inner 3-part `[` + item + `]` is fused inline (1 __alloc + memory.copy),
        // and outer accumulator calls __string_concat_cow (1 other call, 3-arg signature `(param i32 i32 i32)`).
        expect(csvWat).toContain("memory.copy");
        const calls = listCalls(csvWat);
        expect(calls.length).toBe(2);
        expect(calls.filter(c => c === `call ${allocRef}`).length).toBe(1);
        const cowCall = calls.find(c => c !== `call ${allocRef}`)!;
        const cowRef = cowCall.slice("call ".length);
        const cowDef = findWatFunction(s2.wat, b => b.trimStart().startsWith(`(func ${cowRef} `));
        expect(cowDef).toContain("(param i32 i32 i32) (result i32)");
        // Standard 2-arg string_concat helper was tree-shaken!
        const twoArgStrHelpers = splitWatFunctions(s2.wat).filter(
            b => b.includes("(param i32 i32) (result i32)") && b.includes("memory.copy"),
        );
        expect(twoArgStrHelpers.length).toBe(0);

        const runCsv = (wasm: Uint8Array, useInterp: boolean) => {
            const inst = useInterp
                ? wasmInstantiate(wasm).instance
                : new WebAssembly.Instance(new WebAssembly.Module(wasm));
            const mem = inst.exports.memory as WebAssembly.Memory;
            const alloc = inst.exports.__alloc as (n: number) => number;
            const buildCsv = inst.exports.buildCsv as (acc: number, item: number, n: number) => number;
            const initPtr = writeWasmString(mem, alloc, "head:");
            const itemPtr = writeWasmString(mem, alloc, "ok");
            const outPtr = buildCsv(initPtr, itemPtr, 4);
            // Both result and caller's original `initPtr` remain intact (COW safety)
            return {
                out: readWasmString(mem, outPtr),
                orig: readWasmString(mem, initPtr),
            };
        };

        const outS0 = runCsv(s0.wasm, false);
        const outS2 = runCsv(s2.wasm, false);
        const outInterp = runCsv(s2.wasm, true);
        expect(outS2).toEqual({ out: "head:[ok][ok][ok][ok]", orig: "head:" });
        expect(outS2).toEqual(outS0);
        expect(outInterp).toEqual(outS0);
    });
});

// =============================================================================
// 2. Stage 2 Tiny Pure Leaf-Helper Inlining
// =============================================================================

describe("Round 22 Stage 2: Tiny pure leaf-helper inlining", () => {
    it("inlines byte classifier (15 AST nodes) with ZERO call instructions in caller's hot TCO loop", async () => {
        const isAlnumFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "is_ascii_alnum",
            export: true, // Also verify exported leaf helpers stay exported!
            params: [param("b", TInt)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [
                bin("or",
                    bin("and", bin(">=", id("b"), lit(48)), bin("<=", id("b"), lit(57))),
                    bin("and", bin(">=", id("b"), lit(97)), bin("<=", id("b"), lit(122))),
                ),
            ],
        };

        const countAlnumFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "countAlnum",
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
                        let_("nextAcc", TInt, if_(call("is_ascii_alnum", [id("b")]), [bin("+", id("acc"), lit(1))], [id("acc")])),
                        call("countAlnum", [id("buf"), bin("+", id("i"), lit(1)), id("n"), id("nextAcc")]),
                    ],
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
                let_("buf", TBytes, call("string_to_bytes", [lit("abc-123_xyz!")])),
                call("countAlnum", [id("buf"), lit(0), call("bytes_length", [id("buf")]), lit(0)]),
            ],
        };

        const mod = makeMod("r22_leaf_byte_scanner", [isAlnumFn, countAlnumFn, mainFn]);
        const { s0, s2 } = await compileBothStages(mod, { proven: true });

        // Hot TCO loop in Stage 2 has ZERO call instructions!
        const loopFnWat = extractExportedWatFunction(s2.wat, "countAlnum");
        const hotLoopWat = extractInnermostLoopWat(loopFnWat);
        expect(listCalls(hotLoopWat)).toEqual([]);

        // Exported leaf helper is STILL exported and directly callable!
        const inst = new WebAssembly.Instance(new WebAssembly.Module(s2.wasm));
        const isAlnumExport = inst.exports.is_ascii_alnum as (b: number) => number;
        expect(isAlnumExport(48)).toBe(1); // '0'
        expect(isAlnumExport(97)).toBe(1); // 'a'
        expect(isAlnumExport(45)).toBe(0); // '-'

        // Full parity across Stage 0, Stage 2, and wasm-interpreter
        const r0 = await runDirect(s0.wasm, "main");
        const r2 = await runDirect(s2.wasm, "main");
        const ri = (wasmInstantiate(s2.wasm).instance.exports.main as () => number)();
        expect(r2.returnValue).toBe(9);
        expect(r2.returnValue).toBe(r0.returnValue);
        expect(ri).toBe(9);
    });

    it("handles shadowed param names, multiple/nested inlined calls, single-eval impure args, and builtins inside leaf helpers", async () => {
        // Leaf helper with internal let shadowing its own local name
        const mixFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "mix",
            params: [param("x", TInt), param("y", TInt)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                let_("tmp", TInt, bin("+", id("x"), id("y"))),
                let_("tmp", TInt, bin("*", id("tmp"), lit(2))),
                bin("+", id("tmp"), id("x")),
            ],
        };

        // Leaf helper using a pure WASM-native builtin (string_byte_at) — Pass 1 must still register it!
        const firstByteFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "first_byte",
            params: [param("s", TStr)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [call("string_byte_at", [id("s"), lit(0)])],
        };

        // Leaf helper referencing its param twice (tests single evaluation of impure arg)
        const isDigitFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "is_digit",
            params: [param("b", TInt)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [bin("and", bin(">=", id("b"), lit(48)), bin("<=", id("b"), lit(57)))],
        };

        const traceByteFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "traceByte",
            params: [param("v", TInt)],
            effects: ["io"],
            returnType: TInt,
            contracts: [],
            body: [call("print", [lit("X")]), id("v")],
        };

        const callerFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "caller",
            export: true,
            params: [param("x", TInt), param("y", TInt)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                let_("tmp", TInt, lit(1000)),
                // Swapped param names (y, x) + nested call + caller local `tmp` preserved!
                let_("r1", TInt, call("mix", [id("x"), id("y")])),
                let_("r2", TInt, call("mix", [call("mix", [id("y"), id("x")]), bin("+", id("x"), lit(1))])),
                bin("+", id("tmp"), bin("+", id("r1"), id("r2"))),
            ],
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
                let_("c", TInt, call("caller", [lit(3), lit(5)])),
                let_("fb", TInt, call("first_byte", [lit("A")])),
                let_("dig", TInt, if_(call("is_digit", [call("traceByte", [lit(53)])]), [lit(1)], [lit(0)])),
                bin("+", id("c"), bin("+", id("fb"), id("dig"))),
            ],
        };

        const mod = makeMod("r22_leaf_scoping_and_eval", [
            mixFn,
            firstByteFn,
            isDigitFn,
            traceByteFn,
            callerFn,
            mainFn,
        ]);

        const { s0, s2 } = await compileBothStages(mod);

        // caller inlines all 3 calls to mix -> ZERO call instructions in caller!
        const callerWat = extractExportedWatFunction(s2.wat, "caller");
        expect(listCalls(callerWat)).toEqual([]);

        // Full parity: caller(3,5) = 1090, first_byte("A") = 65, is_digit(53) = 1 => 1156, output = "X" (printed ONCE!)
        const r0 = await runDirect(s0.wasm, "main");
        const r2 = await runDirect(s2.wasm, "main");
        expect(r2.exitCode).toBe(0);
        expect(r2.returnValue).toBe(1156);
        expect(r2.returnValue).toBe(r0.returnValue);
        expect(r2.output).toBe("X");
        expect(r2.output).toBe(r0.output);

        // wasm-interpreter parity on pure caller(3, 5)
        const interpCaller = wasmInstantiate(s2.wasm, { host: { print: () => 0 } }).instance.exports.caller as (a: number, b: number) => number;
        expect(interpCaller(3, 5)).toBe(1090);
    });

    it("does NOT inline recursive, non-leaf, impure, oversized (>32 scalar nodes), or first-class closure helpers", async () => {
        const recFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "countdown",
            params: [param("n", TInt)], effects: ["pure"], returnType: TInt, contracts: [],
            body: [if_(bin("<=", id("n"), lit(0)), [lit(0)], [call("countdown", [bin("-", id("n"), lit(1))])])],
        };
        const impureFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "logDouble",
            params: [param("x", TInt)], effects: ["io"], returnType: TInt, contracts: [],
            body: [call("print", [lit(".")]), bin("*", id("x"), lit(2))],
        };
        // 37 AST nodes (> 32 pure scalar limit): (x+1)+...+(x+9)+x = 10x + 45
        const bigFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "bigPure",
            params: [param("x", TInt)], effects: ["pure"], returnType: TInt, contracts: [],
            body: [
                bin("+",
                    bin("+",
                        bin("+", bin("+", bin("+", id("x"), lit(1)), bin("+", id("x"), lit(2))),
                            bin("+", bin("+", id("x"), lit(3)), bin("+", id("x"), lit(4)))),
                        bin("+", bin("+", bin("+", id("x"), lit(5)), bin("+", id("x"), lit(6))),
                            bin("+", bin("+", id("x"), lit(7)), bin("+", id("x"), lit(8))))),
                    bin("+", bin("+", id("x"), lit(9)), id("x")),
                ),
            ],
        };
        // First-class closure target
        const cbTargetFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "doubleVal",
            params: [param("x", TInt)], effects: ["pure"], returnType: TInt, contracts: [],
            body: [bin("*", id("x"), lit(2))],
        };
        const applyFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "applyInt",
            params: [
                param("f", { kind: "fn_type", params: [TInt], effects: ["pure"], returnType: TInt }),
                param("v", TInt),
            ],
            effects: ["pure"], returnType: TInt, contracts: [],
            body: [{ kind: "call", id: uid("call"), fn: id("f"), args: [id("v")] }],
        };
        // Tiny eligible leaf helper
        const tinyFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "inc",
            params: [param("x", TInt)], effects: ["pure"], returnType: TInt, contracts: [],
            body: [bin("+", id("x"), lit(1))],
        };
        // Non-leaf helper calling another user fn (`inc`) — NOT a leaf, must NOT be inlined!
        const nonLeafFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "incTwice",
            params: [param("x", TInt)], effects: ["pure"], returnType: TInt, contracts: [],
            body: [call("inc", [call("inc", [id("x")])])],
        };
        const mainFn: FunctionDef = {
            kind: "fn", id: uid("fn"), name: "main",
            params: [], effects: ["io"], returnType: TInt, contracts: [],
            body: [
                let_("a", TInt, call("countdown", [lit(3)])),
                let_("b", TInt, call("logDouble", [lit(4)])),
                let_("c", TInt, call("bigPure", [lit(2)])),
                let_("d", TInt, call("inc", [id("c")])),
                let_("e", TInt, call("doubleVal", [lit(5)])),
                let_("f", TInt, call("applyInt", [id("doubleVal"), lit(3)])),
                let_("g", TInt, call("incTwice", [lit(10)])),
                bin("+", bin("+", bin("+", id("a"), id("b")), bin("+", id("d"), id("g"))), bin("+", id("e"), id("f"))),
            ],
        };

        const mod = makeMod("r22_leaf_guards", [
            recFn, impureFn, bigFn, cbTargetFn, applyFn, tinyFn, nonLeafFn, mainFn,
        ]);
        const { s0, s2 } = await compileBothStages(mod);

        const mainWat = extractExportedWatFunction(s2.wat, "main");
        const allocRef = getExportedFuncRef(s2.wat, "__alloc");
        const nonAllocCalls = listCalls(mainWat).filter(c => c !== `call ${allocRef}`);
        // Expected direct calls in main: countdown, logDouble, bigPure, doubleVal, applyInt, incTwice (6 calls).
        // `inc` MUST be inlined (so NOT 7 calls)!
        expect(nonAllocCalls.length).toBe(6);

        const r0 = await runDirect(s0.wasm, "main");
        const r2 = await runDirect(s2.wasm, "main");
        // a=0, b=8, c=65, d=66, e=10, f=6, g=12 => 102
        expect(r2.returnValue).toBe(102);
        expect(r2.returnValue).toBe(r0.returnValue);
        expect(r2.output).toBe(".");
    });
});

// =============================================================================
// 3. Stage 2 vs Stage 0 Benchmark on 6-Part String Formatting
// =============================================================================

describe("Round 22 Stage 2: 6-part string formatting benchmark", () => {
    it("Stage 2 fused 6-part formatting matches Stage 0 allocation count and beats unfused binary concats", async () => {
        const fusedFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "fused6",
            export: true,
            params: [param("a", TStr), param("b", TStr), param("c", TStr)],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [
                bin("+",
                    bin("+",
                        bin("+",
                            bin("+",
                                bin("+", id("a"), lit(" (")),
                                id("b"),
                            ),
                            lit(") - "),
                        ),
                        id("c"),
                    ),
                    lit("!"),
                ),
            ],
        };

        const unfusedFn: FunctionDef = {
            kind: "fn",
            id: uid("fn"),
            name: "unfused6",
            export: true,
            params: [param("a", TStr), param("b", TStr), param("c", TStr)],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [
                let_("t0", TStr, call("string_concat", [id("a"), lit(" (")])),
                let_("t1", TStr, call("string_concat", [id("t0"), id("b")])),
                let_("t2", TStr, call("string_concat", [id("t1"), lit(") - ")])),
                let_("t3", TStr, call("string_concat", [id("t2"), id("c")])),
                call("string_concat", [id("t3"), lit("!")]),
            ],
        };

        const mod = makeMod("r22_bench_format6", [fusedFn, unfusedFn]);
        const { s0, s2 } = await compileBothStages(mod);

        const instS0 = new WebAssembly.Instance(new WebAssembly.Module(s0.wasm));
        const instS2 = new WebAssembly.Instance(new WebAssembly.Module(s2.wasm));

        const setup = (inst: WebAssembly.Instance) => {
            const mem = inst.exports.memory as WebAssembly.Memory;
            const alloc = inst.exports.__alloc as (n: number) => number;
            const getHeap = inst.exports.__get_heap_ptr as () => number;
            const setHeap = inst.exports.__set_heap_ptr as (p: number) => void;
            const fused6 = inst.exports.fused6 as (a: number, b: number, c: number) => number;
            const unfused6 = inst.exports.unfused6 as (a: number, b: number, c: number) => number;
            const a = writeWasmString(mem, alloc, "alpha-payload");
            const b = writeWasmString(mem, alloc, "bravo-42");
            const c = writeWasmString(mem, alloc, "charlie-status");
            const baseHeap = getHeap();
            return { mem, getHeap, setHeap, fused6, unfused6, a, b, c, baseHeap };
        };

        const h0 = setup(instS0);
        const h2 = setup(instS2);

        const p0 = h0.fused6(h0.a, h0.b, h0.c);
        const bytesS0 = h0.getHeap() - h0.baseHeap;
        const strS0 = readWasmString(h0.mem, p0);
        h0.setHeap(h0.baseHeap);

        const p2 = h2.fused6(h2.a, h2.b, h2.c);
        const bytesS2 = h2.getHeap() - h2.baseHeap;
        const strS2 = readWasmString(h2.mem, p2);
        h2.setHeap(h2.baseHeap);

        const pu = h2.unfused6(h2.a, h2.b, h2.c);
        const bytesUnfused = h2.getHeap() - h2.baseHeap;
        const strUnfused = readWasmString(h2.mem, pu);
        h2.setHeap(h2.baseHeap);

        expect(strS2).toBe("alpha-payload (bravo-42) - charlie-status!");
        expect(strS2).toBe(strS0);
        expect(strUnfused).toBe(strS0);
        // Exact single-allocation byte parity between Stage 2 and Stage 0, and >3x less heap than unfused!
        expect(bytesS2).toBe(bytesS0);
        expect(bytesS2).toBeLessThan(bytesUnfused / 3);

        // Warmup + best-of-5 timing (50,000 iterations per batch)
        const BATCH = 50_000;
        for (let i = 0; i < 2000; i++) {
            h0.fused6(h0.a, h0.b, h0.c); h0.setHeap(h0.baseHeap);
            h2.fused6(h2.a, h2.b, h2.c); h2.setHeap(h2.baseHeap);
            h2.unfused6(h2.a, h2.b, h2.c); h2.setHeap(h2.baseHeap);
        }

        let s0Ms = Number.POSITIVE_INFINITY;
        let s2Ms = Number.POSITIVE_INFINITY;
        let unfusedMs = Number.POSITIVE_INFINITY;
        for (let r = 0; r < 5; r++) {
            const t0 = startCpuTimer();
            for (let i = 0; i < BATCH; i++) {
                h0.fused6(h0.a, h0.b, h0.c);
                h0.setHeap(h0.baseHeap);
            }
            s0Ms = Math.min(s0Ms, elapsedCpuMs(t0));

            const t1 = startCpuTimer();
            for (let i = 0; i < BATCH; i++) {
                h2.fused6(h2.a, h2.b, h2.c);
                h2.setHeap(h2.baseHeap);
            }
            s2Ms = Math.min(s2Ms, elapsedCpuMs(t1));

            const t2 = startCpuTimer();
            for (let i = 0; i < BATCH; i++) {
                h2.unfused6(h2.a, h2.b, h2.c);
                h2.setHeap(h2.baseHeap);
            }
            unfusedMs = Math.min(unfusedMs, elapsedCpuMs(t2));
        }

        const ratioVsS0 = s2Ms / Math.max(s0Ms, 0.001);
        const speedupVsUnfused = unfusedMs / Math.max(s2Ms, 0.001);
        console.log(
            `[Round 22 Stage 2 benchmark] 6-part format (${BATCH} iters): `
            + `Stage2=${s2Ms.toFixed(2)}ms (${bytesS2}B/call) vs `
            + `Stage0=${s0Ms.toFixed(2)}ms (${bytesS0}B/call) [ratio=${ratioVsS0.toFixed(2)}x] vs `
            + `unfused=${unfusedMs.toFixed(2)}ms (${bytesUnfused}B/call) [speedup=${speedupVsUnfused.toFixed(2)}x]`,
        );

        expect(s2Ms).toBeLessThan(unfusedMs);
        // Generous CI threshold under 12-worker parallel CPU contention (unloaded actual is ~1.0x)
        expect(ratioVsS0).toBeLessThan(2.0);
    });
});

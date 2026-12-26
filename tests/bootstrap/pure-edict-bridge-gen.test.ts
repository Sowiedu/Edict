// =============================================================================
// Pure-Edict Bridge Generator Tests & Benchmarks
// (bootstrap/edict-bridge-gen.edict.json)
// =============================================================================
// Verifies:
//   1. Full Stage 0 check() + Stage 0 compile() + Stage 2 compileWithSelfHosted()
//      & checkAndCompileWithSelfHosted() with ZERO WASM imports
//   2. Bit-for-bit parity with standalone WASI/Cranelift AOT compiler
//      (dist/edict-wasi.cwasm via wasmtime, built on demand when absent)
//   3. Structured JSON error responses for invalid JSON, non-module JSON, and
//      invalid target strings
//   4. Live E2E execution across 6 real Edict modules (scalar/fibonacci,
//      String concat/uppercase, Record+Enum+Alias, Array<Int/Float/String>,
//      Option/Result/Tuple, Bytes) for BOTH target="default" and target="workers":
//      - ABI hash parity with buildAbiManifest()
//      - Strict TypeScript typechecking via tsc (--strict --noUnusedLocals
//        --noUnusedParameters --noUncheckedIndexedAccess)
//      - Transpilation & live execution against Stage-2-compiled WASM binaries
//      - Exact return value verification + zero heap leaks across 200+ calls
//   5. Strict target="workers" verification: ZERO Node Buffer references and
//      ZERO new WebAssembly.Module / WebAssembly.compile / Uint8Array loaders
//   6. Performance benchmark: pure-Edict WASM emit_bridge vs TS generateTsBridge

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as esbuild from "esbuild";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { buildAbiManifest, generateTsBridge } from "../../src/codegen/ts-bridge.js";
import { buildEdictBridgeGenModule } from "../../scripts/build-edict-bridge-gen.js";
import { buildWasiCompilerArtifacts } from "../../scripts/build-wasi-compiler.js";
import type { EdictModule, Expression, FunctionDef, Param } from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";

const BRIDGE_GEN_AST_PATH = resolve(process.cwd(), "bootstrap/edict-bridge-gen.edict.json");

// =============================================================================
// Helpers: Calling Pure-Edict WASM emit_bridge(moduleJson, target)
// =============================================================================

function writeWasmString(
    instance: WebAssembly.Instance,
    str: string,
): number {
    const alloc = instance.exports.__alloc as (size: number) => number;
    const encoded = new TextEncoder().encode(str);
    const ptr = alloc(4 + encoded.length);
    const memory = instance.exports.memory as WebAssembly.Memory;
    new DataView(memory.buffer).setInt32(ptr, encoded.length, true);
    new Uint8Array(memory.buffer, ptr + 4, encoded.length).set(encoded);
    return ptr;
}

function readWasmString(memory: WebAssembly.Memory, ptr: number): string {
    const view = new DataView(memory.buffer);
    const len = view.getInt32(ptr, true);
    return new TextDecoder("utf-8").decode(new Uint8Array(memory.buffer, ptr + 4, len));
}

function callEmitBridge(
    instance: WebAssembly.Instance,
    moduleJson: string,
    target: string,
): string {
    const heapReset = instance.exports.__heap_reset as (() => void) | undefined;
    try {
        const modPtr = writeWasmString(instance, moduleJson);
        const tgtPtr = writeWasmString(instance, target);
        const emitFn = instance.exports.emit_bridge as (m: number, t: number) => number;
        const outPtr = emitFn(modPtr, tgtPtr);
        const memory = instance.exports.memory as WebAssembly.Memory;
        return readWasmString(memory, outPtr);
    } finally {
        if (heapReset) heapReset();
    }
}

// =============================================================================
// Helpers: Strict TypeScript Typechecking & Live Transpiled Execution
// =============================================================================

interface GeneratedBridgeExports {
    EXPECTED_ABI_HASH: number;
    EXPECTED_EXPORTS: readonly string[];
    createBridge: (
        instance: WebAssembly.Instance,
        options?: { autoResetHeap?: boolean },
    ) => Record<string, (...args: unknown[]) => unknown>;
    loadBridge: (
        wasm: WebAssembly.Module | Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Promise<Record<string, (...args: unknown[]) => unknown>>;
    loadBridgeSync: (
        wasm: WebAssembly.Module | Uint8Array,
        imports?: WebAssembly.Imports,
        options?: { autoResetHeap?: boolean },
    ) => Record<string, (...args: unknown[]) => unknown>;
}

function transpileAndLoadBridge(tsCode: string): GeneratedBridgeExports {
    const { code } = esbuild.transformSync(tsCode, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
    });
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "module", code);
    fn(mod.exports, mod);
    return mod.exports as unknown as GeneratedBridgeExports;
}

/**
 * Typecheck all generated TypeScript files together in a single strict `tsc`
 * invocation so strict compiler validation is both thorough and fast.
 */
function assertAllStrictTypeCheck(files: Array<{ name: string; code: string }>): void {
    const dir = mkdtempSync(join(tmpdir(), "edict-pure-bridge-tsc-"));
    const tscBin = resolve(process.cwd(), "node_modules", ".bin", "tsc");
    const paths: string[] = [];
    try {
        for (const f of files) {
            const fp = join(dir, f.name);
            writeFileSync(fp, f.code, "utf8");
            paths.push(fp);
        }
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
                ...paths,
            ],
            { cwd: dir, encoding: "utf8", stdio: "pipe" },
        );
    } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
            `Generated TS bridges failed strict tsc:\n${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function assertStrictWorkersCompliance(tsCode: string, label: string): void {
    // Zero external imports
    expect(tsCode, `${label}: zero imports`).not.toMatch(/^\s*import\s+/m);
    // Zero Node Buffer or BufferSource references
    expect(tsCode, `${label}: zero Node Buffer`).not.toMatch(/\bBuffer\b/);
    expect(tsCode, `${label}: zero BufferSource`).not.toContain("BufferSource");
    // Zero runtime WebAssembly compilation
    expect(tsCode, `${label}: zero new WebAssembly.Module`).not.toContain("new WebAssembly.Module");
    expect(tsCode, `${label}: zero WebAssembly.compile`).not.toContain("WebAssembly.compile");
    // loadBridge & loadBridgeSync accept ONLY WebAssembly.Module (no Uint8Array)
    const loadBridgeSig = tsCode.match(/export async function loadBridge\(([\s\S]*?)\):/);
    expect(loadBridgeSig, `${label}: has loadBridge`).not.toBeNull();
    expect(loadBridgeSig![1], `${label}: loadBridge takes wasmModule: WebAssembly.Module`).toContain(
        "wasmModule: WebAssembly.Module",
    );
    expect(loadBridgeSig![1], `${label}: loadBridge rejects Uint8Array`).not.toContain("Uint8Array");

    const loadBridgeSyncSig = tsCode.match(/export function loadBridgeSync\(([\s\S]*?)\):/);
    expect(loadBridgeSyncSig, `${label}: has loadBridgeSync`).not.toBeNull();
    expect(loadBridgeSyncSig![1], `${label}: loadBridgeSync takes wasmModule: WebAssembly.Module`).toContain(
        "wasmModule: WebAssembly.Module",
    );
    expect(loadBridgeSyncSig![1], `${label}: loadBridgeSync rejects Uint8Array`).not.toContain("Uint8Array");
}

function hasCommand(cmd: string): boolean {
    const r = spawnSync(cmd, ["--version"], { stdio: "ignore" });
    return r.status === 0;
}

// =============================================================================
// Fixture Edict Modules for Live E2E Bridge Execution
// =============================================================================

let fixSeq = 0;
const fid = (p: string): string => `fx_${p}_${++fixSeq}`;
const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TInt64: TypeExpr = { kind: "basic", name: "Int64" };
const TFloat: TypeExpr = { kind: "basic", name: "Float" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };
const TBytes: TypeExpr = { kind: "basic", name: "Bytes" };

const flit = (value: number | string | boolean, type?: TypeExpr): Expression =>
    type ? { kind: "literal", id: fid("lit"), value, type } : { kind: "literal", id: fid("lit"), value };
const fident = (name: string): Expression => ({ kind: "ident", id: fid("id"), name });
const fbin = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or",
    left: Expression,
    right: Expression,
): Expression => ({ kind: "binop", id: fid("bin"), op, left, right });
const fcall = (fnName: string, ...args: Expression[]): Expression => ({
    kind: "call",
    id: fid("call"),
    fn: fident(fnName),
    args,
});
const fparam = (name: string, type: TypeExpr): Param => ({ kind: "param", id: fid("p"), name, type });

function buildScalarMathModule(): EdictModule {
    const fns: FunctionDef[] = [
        {
            kind: "fn",
            id: fid("fn"),
            name: "fib",
            export: true,
            params: [fparam("n", TInt)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [
                {
                    kind: "if",
                    id: fid("if"),
                    condition: fbin("<=", fident("n"), flit(1)),
                    then: [fident("n")],
                    else: [
                        fbin(
                            "+",
                            fcall("fib", fbin("-", fident("n"), flit(1))),
                            fcall("fib", fbin("-", fident("n"), flit(2))),
                        ),
                    ],
                },
            ],
        },
        {
            kind: "fn",
            id: fid("fn"),
            name: "scale",
            export: true,
            params: [fparam("x", TFloat), fparam("factor", TFloat)],
            effects: ["pure"],
            returnType: TFloat,
            contracts: [],
            body: [fbin("*", fident("x"), fident("factor"))],
        },
        {
            kind: "fn",
            id: fid("fn"),
            name: "isPositive",
            export: true,
            params: [fparam("x", TInt)],
            effects: ["pure"],
            returnType: TBool,
            contracts: [],
            body: [fbin(">", fident("x"), flit(0))],
        },
        {
            kind: "fn",
            id: fid("fn"),
            name: "add64",
            export: true,
            params: [fparam("a", TInt64), fparam("b", TInt64)],
            effects: ["pure"],
            returnType: TInt64,
            contracts: [],
            body: [fbin("+", fident("a"), fident("b"))],
        },
        {
            kind: "fn",
            id: fid("fn"),
            name: "main",
            params: [],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [fcall("fib", flit(10))],
        },
    ];
    return { kind: "module", id: fid("mod"), name: "scalar_math", imports: [], definitions: fns };
}

function buildStringModule(): EdictModule {
    const fns: FunctionDef[] = [
        {
            kind: "fn",
            id: fid("fn"),
            name: "greet",
            export: true,
            params: [fparam("first", TStr), fparam("last", TStr)],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [
                fbin("+", fbin("+", fbin("+", flit("Hello, "), fident("first")), flit(" ")), fbin("+", fident("last"), flit("!"))),
            ],
        },
        {
            kind: "fn",
            id: fid("fn"),
            name: "shout",
            export: true,
            params: [fparam("s", TStr)],
            effects: ["pure"],
            returnType: TStr,
            contracts: [],
            body: [fcall("toUpperCase", fident("s"))],
        },
        {
            kind: "fn",
            id: fid("fn"),
            name: "byteLen",
            export: true,
            params: [fparam("s", TStr)],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [fcall("string_byte_length", fident("s"))],
        },
        {
            kind: "fn",
            id: fid("fn"),
            name: "main",
            params: [],
            effects: ["pure"],
            returnType: TInt,
            contracts: [],
            body: [fcall("string_length", fcall("shout", flit("edict")))],
        },
    ];
    return { kind: "module", id: fid("mod"), name: "string_ops", imports: [], definitions: fns };
}

function buildRecordEnumModule(): EdictModule {
    return {
        kind: "module",
        id: fid("mod"),
        name: "record_enum_ops",
        imports: [],
        definitions: [
            {
                kind: "type",
                id: fid("type"),
                name: "UserId",
                definition: TInt,
            },
            {
                kind: "record",
                id: fid("rec"),
                name: "Point",
                fields: [
                    { kind: "field", id: fid("f"), name: "x", type: TInt },
                    { kind: "field", id: fid("f"), name: "y", type: TInt },
                ],
            },
            {
                kind: "record",
                id: fid("rec"),
                name: "Profile",
                fields: [
                    { kind: "field", id: fid("f"), name: "id", type: { kind: "named", name: "UserId" } },
                    { kind: "field", id: fid("f"), name: "label", type: TStr },
                    { kind: "field", id: fid("f"), name: "score", type: TFloat },
                ],
            },
            {
                kind: "enum",
                id: fid("en"),
                name: "Shape",
                variants: [
                    { kind: "variant", id: fid("v"), name: "Empty", fields: [] },
                    {
                        kind: "variant",
                        id: fid("v"),
                        name: "Rect",
                        fields: [
                            { kind: "field", id: fid("f"), name: "w", type: TInt },
                            { kind: "field", id: fid("f"), name: "h", type: TInt },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "translate",
                export: true,
                params: [fparam("p", { kind: "named", name: "Point" }), fparam("dx", TInt), fparam("dy", TInt)],
                effects: ["pure"],
                returnType: { kind: "named", name: "Point" },
                contracts: [],
                body: [
                    {
                        kind: "record_expr",
                        id: fid("re"),
                        name: "Point",
                        fields: [
                            { kind: "field_init", name: "x", value: fbin("+", { kind: "access", id: fid("ac"), target: fident("p"), field: "x" }, fident("dx")) },
                            { kind: "field_init", name: "y", value: fbin("+", { kind: "access", id: fid("ac"), target: fident("p"), field: "y" }, fident("dy")) },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "boostProfile",
                export: true,
                params: [fparam("prof", { kind: "named", name: "Profile" }), fparam("bonus", TFloat)],
                effects: ["pure"],
                returnType: { kind: "named", name: "Profile" },
                contracts: [],
                body: [
                    {
                        kind: "record_expr",
                        id: fid("re"),
                        name: "Profile",
                        fields: [
                            { kind: "field_init", name: "id", value: { kind: "access", id: fid("ac"), target: fident("prof"), field: "id" } },
                            { kind: "field_init", name: "label", value: fcall("toUpperCase", { kind: "access", id: fid("ac"), target: fident("prof"), field: "label" }) },
                            { kind: "field_init", name: "score", value: fbin("+", { kind: "access", id: fid("ac"), target: fident("prof"), field: "score" }, fident("bonus")) },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "shapeArea",
                export: true,
                params: [fparam("s", { kind: "named", name: "Shape" })],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    {
                        kind: "match",
                        id: fid("m"),
                        target: fident("s"),
                        arms: [
                            { kind: "arm", id: fid("a"), pattern: { kind: "constructor", name: "Empty", fields: [] }, body: [flit(0)] },
                            {
                                kind: "arm",
                                id: fid("a"),
                                pattern: {
                                    kind: "constructor",
                                    name: "Rect",
                                    fields: [
                                        { kind: "binding", name: "w" },
                                        { kind: "binding", name: "h" },
                                    ],
                                },
                                body: [fbin("*", fident("w"), fident("h"))],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "makeRect",
                export: true,
                params: [fparam("w", TInt), fparam("h", TInt)],
                effects: ["pure"],
                returnType: { kind: "named", name: "Shape" },
                contracts: [],
                body: [
                    {
                        kind: "enum_constructor",
                        id: fid("ec"),
                        enumName: "Shape",
                        variant: "Rect",
                        fields: [
                            { kind: "field_init", name: "w", value: fident("w") },
                            { kind: "field_init", name: "h", value: fident("h") },
                        ],
                    },
                ],
            },
        ],
    };
}

function buildArrayModule(): EdictModule {
    const TArrInt: TypeExpr = { kind: "array", element: TInt };
    const TArrFloat: TypeExpr = { kind: "array", element: TFloat };
    const TArrStr: TypeExpr = { kind: "array", element: TStr };
    return {
        kind: "module",
        id: fid("mod"),
        name: "array_ops",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: fid("fn"),
                name: "sumLoop",
                params: [fparam("xs", TArrInt), fparam("i", TInt), fparam("len", TInt), fparam("acc", TInt)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: fid("if"),
                        condition: fbin(">=", fident("i"), fident("len")),
                        then: [fident("acc")],
                        else: [
                            fcall(
                                "sumLoop",
                                fident("xs"),
                                fbin("+", fident("i"), flit(1)),
                                fident("len"),
                                fbin("+", fident("acc"), fcall("array_get", fident("xs"), fident("i"))),
                            ),
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "sumInts",
                export: true,
                params: [fparam("xs", TArrInt)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [fcall("sumLoop", fident("xs"), flit(0), fcall("array_length", fident("xs")), flit(0))],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "dblLoop",
                params: [fparam("xs", TArrInt), fparam("i", TInt), fparam("len", TInt), fparam("out", TArrInt)],
                effects: ["pure"],
                returnType: TArrInt,
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: fid("if"),
                        condition: fbin(">=", fident("i"), fident("len")),
                        then: [fident("out")],
                        else: [
                            fcall(
                                "dblLoop",
                                fident("xs"),
                                fbin("+", fident("i"), flit(1)),
                                fident("len"),
                                fcall("array_push", fident("out"), fbin("*", fcall("array_get", fident("xs"), fident("i")), flit(2))),
                            ),
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "doubleInts",
                export: true,
                params: [fparam("xs", TArrInt)],
                effects: ["pure"],
                returnType: TArrInt,
                contracts: [],
                body: [
                    { kind: "let", id: fid("let"), name: "empty", type: TArrInt, value: { kind: "array", id: fid("arr"), elements: [] } },
                    fcall("dblLoop", fident("xs"), flit(0), fcall("array_length", fident("xs")), fident("empty")),
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "firstFloat",
                export: true,
                params: [fparam("xs", TArrFloat)],
                effects: ["pure"],
                returnType: TFloat,
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: fid("if"),
                        condition: fbin(">", fcall("array_length", fident("xs")), flit(0)),
                        then: [fcall("array_get", fident("xs"), flit(0))],
                        else: [flit(0.0, TFloat)],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "firstTag",
                export: true,
                params: [fparam("tags", TArrStr), fparam("default", TStr)],
                effects: ["pure"],
                returnType: TStr,
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: fid("if"),
                        condition: fbin(">", fcall("array_length", fident("tags")), flit(0)),
                        then: [fcall("toUpperCase", fcall("array_get", fident("tags"), flit(0)))],
                        else: [fident("default")],
                    },
                ],
            },
        ],
    };
}

function buildOptionResultTupleModule(): EdictModule {
    const TOptInt: TypeExpr = { kind: "option", inner: TInt };
    const TResIntStr: TypeExpr = { kind: "result", ok: TInt, err: TStr };
    const TTupIS: TypeExpr = { kind: "tuple", elements: [TInt, TStr] };
    const TTupSI: TypeExpr = { kind: "tuple", elements: [TStr, TInt] };
    return {
        kind: "module",
        id: fid("mod"),
        name: "option_result_tuple_ops",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: fid("fn"),
                name: "safeDiv",
                export: true,
                params: [fparam("a", TInt), fparam("b", TInt)],
                effects: ["pure"],
                returnType: TOptInt,
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: fid("if"),
                        condition: fbin("==", fident("b"), flit(0)),
                        then: [{ kind: "enum_constructor", id: fid("ec"), enumName: "Option", variant: "None", fields: [] }],
                        else: [
                            {
                                kind: "enum_constructor",
                                id: fid("ec"),
                                enumName: "Option",
                                variant: "Some",
                                fields: [{ kind: "field_init", name: "value", value: fbin("/", fident("a"), fident("b")) }],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "unwrapOr",
                export: true,
                params: [fparam("opt", TOptInt), fparam("fallback", TInt)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [
                    {
                        kind: "match",
                        id: fid("m"),
                        target: fident("opt"),
                        arms: [
                            { kind: "arm", id: fid("a"), pattern: { kind: "constructor", name: "None", fields: [] }, body: [fident("fallback")] },
                            {
                                kind: "arm",
                                id: fid("a"),
                                pattern: { kind: "constructor", name: "Some", fields: [{ kind: "binding", name: "v" }] },
                                body: [fident("v")],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "checkedDiv",
                export: true,
                params: [fparam("a", TInt), fparam("b", TInt)],
                effects: ["pure"],
                returnType: TResIntStr,
                contracts: [],
                body: [
                    {
                        kind: "if",
                        id: fid("if"),
                        condition: fbin("==", fident("b"), flit(0)),
                        then: [
                            {
                                kind: "enum_constructor",
                                id: fid("ec"),
                                enumName: "Result",
                                variant: "Err",
                                fields: [{ kind: "field_init", name: "error", value: flit("division by zero") }],
                            },
                        ],
                        else: [
                            {
                                kind: "enum_constructor",
                                id: fid("ec"),
                                enumName: "Result",
                                variant: "Ok",
                                fields: [{ kind: "field_init", name: "value", value: fbin("/", fident("a"), fident("b")) }],
                            },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "swapPair",
                export: true,
                params: [fparam("pair", TTupIS)],
                effects: ["pure"],
                returnType: TTupSI,
                contracts: [],
                body: [
                    {
                        kind: "tuple_expr",
                        id: fid("tup"),
                        elements: [
                            { kind: "access", id: fid("ac"), target: fident("pair"), field: "1" },
                            { kind: "access", id: fid("ac"), target: fident("pair"), field: "0" },
                        ],
                    },
                ],
            },
        ],
    };
}

function buildBytesModule(): EdictModule {
    return {
        kind: "module",
        id: fid("mod"),
        name: "bytes_ops",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: fid("fn"),
                name: "byteLength",
                export: true,
                params: [fparam("data", TBytes)],
                effects: ["pure"],
                returnType: TInt,
                contracts: [],
                body: [fcall("bytes_length", fident("data"))],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "concatBytes",
                export: true,
                params: [fparam("a", TBytes), fparam("b", TBytes)],
                effects: ["pure"],
                returnType: TBytes,
                contracts: [],
                body: [fcall("bytes_append", fident("a"), fident("b"))],
            },
            {
                kind: "fn",
                id: fid("fn"),
                name: "toHex",
                export: true,
                params: [fparam("data", TBytes)],
                effects: ["pure"],
                returnType: TStr,
                contracts: [],
                body: [fcall("bytes_to_hex", fident("data"))],
            },
        ],
    };
}

async function compileFixtureWasm(mod: EdictModule): Promise<Uint8Array> {
    const checked = await check(mod);
    expect(checked.ok, `check(${mod.name}): ${JSON.stringify(checked.errors)}`).toBe(true);
    const res = compileWithSelfHosted(mod);
    expect(res?.ok, `Stage 2 compile(${mod.name}): ${JSON.stringify(res)}`).toBe(true);
    if (!res || !res.ok) throw new Error(`Failed to compile ${mod.name}`);
    return res.wasm;
}

// =============================================================================
// Test Suite
// =============================================================================

describe.skipIf(!isSelfHostedCompilerAvailable())(
    "Pure-Edict Bridge Generator (bootstrap/edict-bridge-gen.edict.json)",
    () => {
        let stage2WasmBytes: Uint8Array;
        let bridgeGenInstance: WebAssembly.Instance;
        let wasiTempDir = "";

        beforeAll(() => {
            const ast = JSON.parse(readFileSync(BRIDGE_GEN_AST_PATH, "utf8")) as EdictModule;
            const s2 = compileWithSelfHosted(ast);
            expect(s2?.ok, JSON.stringify(s2)).toBe(true);
            if (!s2 || !s2.ok) throw new Error("Stage 2 compile failed");
            stage2WasmBytes = s2.wasm;
            const mod = new WebAssembly.Module(stage2WasmBytes as BufferSource);
            bridgeGenInstance = new WebAssembly.Instance(mod, {});
        });

        afterAll(() => {
            if (wasiTempDir) {
                rmSync(wasiTempDir, { recursive: true, force: true });
            }
        });

        it("matches builder output, passes check(), compiles with Stage 0 & Stage 2, and has ZERO WASM imports", async () => {
            const diskJson = readFileSync(BRIDGE_GEN_AST_PATH, "utf8");
            const ast = JSON.parse(diskJson) as EdictModule;

            // Builder determinism: in-memory builder === bootstrap/edict-bridge-gen.edict.json
            expect(JSON.stringify(buildEdictBridgeGenModule())).toBe(diskJson);

            // 1. Stage 0 check()
            const checked = await check(ast);
            expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);

            // 2. Stage 0 compile()
            const s0 = compile(checked.module!, { backend: "typescript", typeInfo: checked.typeInfo });
            expect(s0.ok, JSON.stringify(s0.ok ? [] : s0.errors)).toBe(true);
            if (!s0.ok) return;
            expect(WebAssembly.validate(s0.wasm as BufferSource)).toBe(true);
            const s0Mod = new WebAssembly.Module(s0.wasm as BufferSource);
            expect(WebAssembly.Module.imports(s0Mod)).toEqual([]);

            // 3. Stage 2 compileWithSelfHosted()
            const s2 = compileWithSelfHosted(ast);
            expect(s2?.ok, JSON.stringify(s2)).toBe(true);
            if (!s2 || !s2.ok) return;
            expect(WebAssembly.validate(s2.wasm as BufferSource)).toBe(true);
            const s2Mod = new WebAssembly.Module(s2.wasm as BufferSource);
            expect(WebAssembly.Module.imports(s2Mod)).toEqual([]);

            // 4. Stage 2 checkAndCompileWithSelfHosted()
            const cc = checkAndCompileWithSelfHosted(ast);
            expect(cc?.ok, JSON.stringify(cc)).toBe(true);
            if (!cc || !cc.ok) return;
            expect(WebAssembly.validate(cc.wasm as BufferSource)).toBe(true);
            const ccMod = new WebAssembly.Module(cc.wasm as BufferSource);
            expect(WebAssembly.Module.imports(ccMod)).toEqual([]);

            // Verify emit_bridge is exported and Stage 0 / Stage 2 / Stage 2 checked produce identical output
            const s2Exports = WebAssembly.Module.exports(s2Mod).map((e) => e.name);
            expect(s2Exports).toContain("emit_bridge");
            const probeJson = readFileSync(resolve(process.cwd(), "examples/fibonacci.edict.json"), "utf8");
            const s0Inst = new WebAssembly.Instance(s0Mod, {});
            const s2Inst = new WebAssembly.Instance(s2Mod, {});
            const ccInst = new WebAssembly.Instance(ccMod, {});
            for (const target of ["default", "workers"]) {
                const out0 = callEmitBridge(s0Inst, probeJson, target);
                const out2 = callEmitBridge(s2Inst, probeJson, target);
                const outCC = callEmitBridge(ccInst, probeJson, target);
                expect(out2).toBe(out0);
                expect(outCC).toBe(out0);
            }

            console.log(
                `[edict-bridge-gen] Stage 0: ${s0.wasm.byteLength} B | Stage 2: ${s2.wasm.byteLength} B (${(s2.wasm.byteLength / 1024).toFixed(1)} KB) | Stage 2 checked: ${cc.wasm.byteLength} B | imports: 0`,
            );
        });

        it.skipIf(!hasCommand("wasmtime"))(
            "compiles via WASI Cranelift AOT (dist/edict-wasi.cwasm) with exact bit-for-bit parity to Stage 2",
            () => {
                let cwasmPath = resolve(process.cwd(), "dist/edict-wasi.cwasm");
                if (!existsSync(cwasmPath)) {
                    if (!hasCommand("wasm-tools")) return;
                    wasiTempDir = mkdtempSync(join(tmpdir(), "edict-bridge-gen-wasi-"));
                    const artifacts = buildWasiCompilerArtifacts({
                        compilerWasmPath: resolve(process.cwd(), "dist/compiler.wasm"),
                        wasmOutPath: join(wasiTempDir, "edict-wasi.wasm"),
                        cwasmOutPath: join(wasiTempDir, "edict-wasi.cwasm"),
                    });
                    cwasmPath = artifacts.cwasmPath;
                }

                const astBytes = readFileSync(BRIDGE_GEN_AST_PATH);
                const r = spawnSync(
                    "wasmtime",
                    ["run", "--allow-precompiled", cwasmPath, "--raw-wasm"],
                    { input: astBytes, maxBuffer: 32 * 1024 * 1024 },
                );
                expect(r.status, r.stderr.toString("utf8")).toBe(0);
                const aotWasm = new Uint8Array(r.stdout);
                expect(aotWasm.byteLength).toBe(stage2WasmBytes.byteLength);
                expect(Buffer.compare(aotWasm, stage2WasmBytes)).toBe(0);
            },
        );

        it("returns clean structured JSON error objects for invalid JSON, non-module JSON, and invalid targets", () => {
            const badJson = JSON.parse(callEmitBridge(bridgeGenInstance, "{not valid json", "default")) as {
                error: string;
                detail: string;
            };
            expect(badJson.error).toBe("invalid_json");
            expect(typeof badJson.detail).toBe("string");

            const nonModuleObj = JSON.parse(callEmitBridge(bridgeGenInstance, '{"kind":"fn","name":"x"}', "default")) as {
                error: string;
                detail: string;
            };
            expect(nonModuleObj.error).toBe("invalid_module");

            const nonModuleArr = JSON.parse(callEmitBridge(bridgeGenInstance, "[1, 2, 3]", "")) as {
                error: string;
                detail: string;
            };
            expect(nonModuleArr.error).toBe("invalid_module");

            const badTarget = JSON.parse(
                callEmitBridge(bridgeGenInstance, '{"kind":"module","name":"m","imports":[],"definitions":[]}', "unknown_target"),
            ) as { error: string; detail: string };
            expect(badTarget.error).toBe("invalid_target");

            // Empty target "" defaults to "default"
            const emptyModJson = JSON.stringify({ kind: "module", id: "m0", name: "empty_mod", imports: [], definitions: [] });
            const outEmpty = callEmitBridge(bridgeGenInstance, emptyModJson, "");
            const outDefault = callEmitBridge(bridgeGenInstance, emptyModJson, "default");
            expect(outEmpty).toBe(outDefault);
        });

        it("emits strict-TS bridges for 6 real Edict modules (default & workers), passes tsc, runs live against WASM, and leaks zero heap", async () => {
            const scalarMod = buildScalarMathModule();
            const stringMod = buildStringModule();
            const recEnumMod = buildRecordEnumModule();
            const arrayMod = buildArrayModule();
            const optResTupMod = buildOptionResultTupleModule();
            const bytesMod = buildBytesModule();

            const fixtures = [
                { key: "scalar", mod: scalarMod },
                { key: "string", mod: stringMod },
                { key: "rec_enum", mod: recEnumMod },
                { key: "array", mod: arrayMod },
                { key: "opt_res_tup", mod: optResTupMod },
                { key: "bytes", mod: bytesMod },
            ];

            const compiledWasms = new Map<string, Uint8Array>();
            const defaultBridges = new Map<string, string>();
            const workersBridges = new Map<string, string>();
            const filesToTypecheck: Array<{ name: string; code: string }> = [];

            for (const f of fixtures) {
                const wasm = await compileFixtureWasm(f.mod);
                compiledWasms.set(f.key, wasm);

                const astJson = JSON.stringify(f.mod);
                const tsDefault = callEmitBridge(bridgeGenInstance, astJson, "default");
                const tsWorkers = callEmitBridge(bridgeGenInstance, astJson, "workers");

                // ABI hash parity with TS buildAbiManifest()
                const expectedHash = buildAbiManifest(f.mod).abiHash;
                expect(tsDefault).toContain(`export const EXPECTED_ABI_HASH: number = ${expectedHash};`);
                expect(tsWorkers).toContain(`export const EXPECTED_ABI_HASH: number = ${expectedHash};`);

                // Zero external imports & strict Workers target checks
                expect(tsDefault).not.toMatch(/^\s*import\s+/m);
                expect(tsDefault).toContain("wasm: WebAssembly.Module | Uint8Array");
                assertStrictWorkersCompliance(tsWorkers, f.key);

                defaultBridges.set(f.key, tsDefault);
                workersBridges.set(f.key, tsWorkers);

                filesToTypecheck.push({ name: `${f.key}_default.ts`, code: tsDefault });
                filesToTypecheck.push({ name: `${f.key}_workers.ts`, code: tsWorkers });
            }

            // Also test empty module under strict tsc
            const emptyModJson = JSON.stringify({ kind: "module", id: "m_empty", name: "empty_mod", imports: [], definitions: [] });
            filesToTypecheck.push({ name: "empty_default.ts", code: callEmitBridge(bridgeGenInstance, emptyModJson, "default") });
            filesToTypecheck.push({ name: "empty_workers.ts", code: callEmitBridge(bridgeGenInstance, emptyModJson, "workers") });

            // Strict TypeScript compiler validation across ALL emitted bridges
            assertAllStrictTypeCheck(filesToTypecheck);

            // Live E2E execution for BOTH target="default" AND target="workers"
            for (const mode of ["default", "workers"] as const) {
                const bridgeMap = mode === "default" ? defaultBridges : workersBridges;

                // 1. Scalar Math & Fibonacci
                {
                    const wasm = compiledWasms.get("scalar")!;
                    const wasmMod = new WebAssembly.Module(wasm as BufferSource);
                    const loaded = transpileAndLoadBridge(bridgeMap.get("scalar")!);
                    const bridge = mode === "default"
                        ? await loaded.loadBridge(wasm)
                        : await loaded.loadBridge(wasmMod);

                    expect(bridge.fib!(10)).toBe(55);
                    expect(bridge.main!()).toBe(55);
                    expect(bridge.scale!(3.5, 2.0)).toBeCloseTo(7.0, 10);
                    expect(bridge.isPositive!(5)).toBe(true);
                    expect(bridge.isPositive!(-3)).toBe(false);
                    expect(bridge.add64!(9007199254740993n, 7n)).toBe(9007199254741000n);
                }

                // 2. String concat, uppercase, Unicode, & zero heap leak
                {
                    const wasm = compiledWasms.get("string")!;
                    const wasmMod = new WebAssembly.Module(wasm as BufferSource);
                    const inst = new WebAssembly.Instance(wasmMod, {});
                    const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
                    const loaded = transpileAndLoadBridge(bridgeMap.get("string")!);
                    const bridge = loaded.createBridge(inst);

                    const baseHeap = getHeapPtr();
                    expect(bridge.greet!("Ada", "Lovelace")).toBe("Hello, Ada Lovelace!");
                    expect(bridge.shout!("edict wasm")).toBe("EDICT WASM");
                    expect(bridge.byteLen!("🚀 café")).toBe(new TextEncoder().encode("🚀 café").length);
                    expect(bridge.greet!("", "")).toBe("Hello,  !");
                    expect(getHeapPtr()).toBe(baseHeap);

                    // 200 repeated calls -> zero heap leak!
                    for (let i = 0; i < 200; i++) {
                        expect(bridge.greet!(`User${i}`, "Test")).toBe(`Hello, User${i} Test!`);
                    }
                    expect(getHeapPtr()).toBe(baseHeap);

                    // With autoResetHeap: false, heap grows until resetHeap() restores baseline
                    const manualBridge = loaded.createBridge(inst, { autoResetHeap: false });
                    expect(manualBridge.shout!("manual")).toBe("MANUAL");
                    expect(getHeapPtr()).toBeGreaterThan(baseHeap);
                    manualBridge.resetHeap!();
                    expect(getHeapPtr()).toBe(baseHeap);
                }

                // 3. Record input/output, Type alias, Enum input/output & zero heap leak
                {
                    const wasm = compiledWasms.get("rec_enum")!;
                    const wasmMod = new WebAssembly.Module(wasm as BufferSource);
                    const inst = new WebAssembly.Instance(wasmMod, {});
                    const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
                    const loaded = transpileAndLoadBridge(bridgeMap.get("rec_enum")!);
                    const bridge = loaded.createBridge(inst);

                    const baseHeap = getHeapPtr();
                    expect(bridge.translate!({ x: 10, y: 20 }, -3, 5)).toEqual({ x: 7, y: 25 });
                    expect(bridge.boostProfile!({ id: 42, label: "alpha", score: 12.5 }, 7.5)).toEqual({
                        id: 42,
                        label: "ALPHA",
                        score: 20,
                    });
                    expect(bridge.shapeArea!({ tag: "Empty" })).toBe(0);
                    expect(bridge.shapeArea!({ tag: "Rect", w: 6, h: 7 })).toBe(42);
                    expect(bridge.makeRect!(9, 4)).toEqual({ tag: "Rect", w: 9, h: 4 });

                    for (let i = 0; i < 100; i++) {
                        expect(bridge.boostProfile!({ id: i, label: "item", score: 1.5 }, 0.5)).toEqual({
                            id: i,
                            label: "ITEM",
                            score: 2.0,
                        });
                    }
                    expect(getHeapPtr()).toBe(baseHeap);
                }

                // 4. Array<Int> & Array<Float> & zero heap leak
                {
                    const wasm = compiledWasms.get("array")!;
                    const wasmMod = new WebAssembly.Module(wasm as BufferSource);
                    const inst = new WebAssembly.Instance(wasmMod, {});
                    const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
                    const loaded = transpileAndLoadBridge(bridgeMap.get("array")!);
                    const bridge = loaded.createBridge(inst);

                    const baseHeap = getHeapPtr();
                    expect(bridge.sumInts!([1, 2, 3, 4, 5])).toBe(15);
                    expect(bridge.sumInts!([])).toBe(0);
                    expect(bridge.doubleInts!([3, -1, 10])).toEqual([6, -2, 20]);
                    expect(bridge.firstFloat!([2.25, 9.5])).toBeCloseTo(2.25, 10);
                    expect(bridge.firstFloat!([])).toBe(0);
                    expect(bridge.firstTag!(["alpha", "beta"], "none")).toBe("ALPHA");
                    expect(bridge.firstTag!([], "fallback")).toBe("fallback");
                    expect(getHeapPtr()).toBe(baseHeap);
                }

                // 5. Option<Int>, Result<Int, String>, Tuple & zero heap leak
                {
                    const wasm = compiledWasms.get("opt_res_tup")!;
                    const wasmMod = new WebAssembly.Module(wasm as BufferSource);
                    const inst = new WebAssembly.Instance(wasmMod, {});
                    const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
                    const loaded = transpileAndLoadBridge(bridgeMap.get("opt_res_tup")!);
                    const bridge = loaded.createBridge(inst);

                    const baseHeap = getHeapPtr();
                    expect(bridge.safeDiv!(20, 4)).toBe(5);
                    expect(bridge.safeDiv!(20, 0)).toBeNull();
                    expect(bridge.unwrapOr!(77, -1)).toBe(77);
                    expect(bridge.unwrapOr!(null, -1)).toBe(-1);
                    expect(bridge.checkedDiv!(15, 3)).toEqual({ ok: true, value: 5 });
                    expect(bridge.checkedDiv!(15, 0)).toEqual({ ok: false, error: "division by zero" });
                    expect(bridge.swapPair!([42, "answer"])).toEqual(["answer", 42]);
                    expect(getHeapPtr()).toBe(baseHeap);
                }

                // 6. Bytes marshaling (independent copy survives __heap_reset) & zero heap leak
                {
                    const wasm = compiledWasms.get("bytes")!;
                    const wasmMod = new WebAssembly.Module(wasm as BufferSource);
                    const inst = new WebAssembly.Instance(wasmMod, {});
                    const getHeapPtr = inst.exports.__get_heap_ptr as () => number;
                    const loaded = transpileAndLoadBridge(bridgeMap.get("bytes")!);
                    const bridge = loaded.createBridge(inst);

                    const baseHeap = getHeapPtr();
                    const a = new Uint8Array([0xde, 0xad]);
                    const b = new Uint8Array([0xbe, 0xef]);
                    expect(bridge.byteLength!(a)).toBe(2);
                    const combined = bridge.concatBytes!(a, b) as Uint8Array;
                    expect(combined).toBeInstanceOf(Uint8Array);
                    expect([...combined]).toEqual([0xde, 0xad, 0xbe, 0xef]);
                    expect(bridge.toHex!(combined)).toBe("deadbeef");
                    // Verify combined is an independent copy unaffected by subsequent calls & heap resets
                    const other = bridge.concatBytes!(new Uint8Array([1, 2]), new Uint8Array([3, 4])) as Uint8Array;
                    expect([...other]).toEqual([1, 2, 3, 4]);
                    expect([...combined]).toEqual([0xde, 0xad, 0xbe, 0xef]);
                    expect(getHeapPtr()).toBe(baseHeap);

                    // Also test loadBridgeSync on both targets
                    const syncBridge = mode === "default"
                        ? loaded.loadBridgeSync(wasm)
                        : loaded.loadBridgeSync(wasmMod);
                    expect(syncBridge.toHex!(new Uint8Array([0xca, 0xfe]))).toBe("cafe");
                }
            }
        });

        it("benchmarks pure-Edict WASM emit_bridge vs TypeScript generateTsBridge across 5 real modules", () => {
            const benchModules: EdictModule[] = [
                buildScalarMathModule(),
                buildStringModule(),
                buildRecordEnumModule(),
                buildArrayModule(),
                buildOptionResultTupleModule(),
            ];
            const benchJsons = benchModules.map((m) => JSON.stringify(m));

            // Warmup
            for (let i = 0; i < benchModules.length; i++) {
                const wasmOut = callEmitBridge(bridgeGenInstance, benchJsons[i]!, "default");
                const tsOut = generateTsBridge(benchModules[i]!);
                expect(wasmOut.length).toBeGreaterThan(200);
                expect(tsOut.length).toBeGreaterThan(200);
            }

            const iterations = 50;

            const tWasm0 = performance.now();
            let wasmChars = 0;
            for (let iter = 0; iter < iterations; iter++) {
                for (let i = 0; i < benchJsons.length; i++) {
                    wasmChars += callEmitBridge(bridgeGenInstance, benchJsons[i]!, "default").length;
                }
            }
            const wasmMs = performance.now() - tWasm0;

            const tTs0 = performance.now();
            let tsChars = 0;
            for (let iter = 0; iter < iterations; iter++) {
                for (let i = 0; i < benchModules.length; i++) {
                    tsChars += generateTsBridge(benchModules[i]!).length;
                }
            }
            const tsMs = performance.now() - tTs0;

            expect(wasmChars).toBeGreaterThan(0);
            expect(tsChars).toBeGreaterThan(0);

            const totalCalls = iterations * benchModules.length;
            console.log(
                `[benchmark] 5 real modules x ${iterations} iters (${totalCalls} calls): ` +
                    `pure-Edict WASM (${stage2WasmBytes.byteLength} B): ${wasmMs.toFixed(2)} ms (${(wasmMs / totalCalls).toFixed(3)} ms/call) | ` +
                    `TS generateTsBridge: ${tsMs.toFixed(2)} ms (${(tsMs / totalCalls).toFixed(3)} ms/call)`,
            );
        });
    },
);

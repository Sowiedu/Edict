// =============================================================================
// Differential Fuzzing Suite — Stage 0 (TypeScript) vs Stage 2 (Self-Hosted)
// =============================================================================
// Generates deterministic random Edict programs (Int arithmetic with overflow
// boundaries, division/modulo traps, dead lets, booleans, branches, floats)
// and verifies that both compilers produce identical execution results or traps.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { createHostImports } from "../../src/builtins/registry.js";
import { NodeHostAdapter } from "../../src/codegen/node-host-adapter.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";

const COMPILER_PATH = resolve(process.cwd(), "bootstrap/compiler.edict.json");

const INT_TYPE = { kind: "basic", name: "Int" } as const;
const FLOAT_TYPE = { kind: "basic", name: "Float" } as const;
const EDGE_INTS = [0, 1, -1, 2, 3, 4, 7, 8, 100, 65536, 2147483647, -2147483648];
const EDGE_FLOATS = [0.0, -0.0, 1.0, -1.0, 2.5, -3.5, 0.5, 1e10];

interface ExecOutcome {
    kind: "value" | "trap" | "compile_error";
    value: string;
}

async function execWasm(wasm: Uint8Array): Promise<ExecOutcome> {
    try {
        const mod = await WebAssembly.compile(wasm);
        const state: RuntimeState = { outputParts: [], instance: null };
        const inst = await WebAssembly.instantiate(
            mod,
            createHostImports(state, new NodeHostAdapter()) as WebAssembly.Imports,
        );
        state.instance = inst;
        const ret = (inst.exports.main as () => number)();
        return { kind: "value", value: Object.is(ret, -0) ? "-0" : String(ret) };
    } catch (e: unknown) {
        if (e instanceof WebAssembly.CompileError) {
            return { kind: "compile_error", value: e.message };
        }
        return { kind: "trap", value: e instanceof Error ? e.message : String(e) };
    }
}

describe("Differential Fuzzing — TypeScript vs Self-Hosted Compiler", () => {
    let compilerMod: WebAssembly.Module;
    let workDir: string;

    beforeAll(async () => {
        const compilerJson = readFileSync(COMPILER_PATH, "utf8");
        const ck = await check(JSON.parse(compilerJson));
        expect(ck.ok).toBe(true);
        const comp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript", maxMemoryPages: 1024 });
        expect(comp.ok).toBe(true);
        if (!comp.ok) throw new Error("Failed to compile self-hosted compiler");
        compilerMod = await WebAssembly.compile(comp.wasm);
        workDir = mkdtempSync(join(tmpdir(), "edict-diff-fuzz-"));
    }, 30_000);

    afterAll(() => {
        if (workDir) rmSync(workDir, { recursive: true, force: true });
    });

    async function compileWithSelfHosted(ast: unknown): Promise<Uint8Array> {
        writeFileSync(join(workDir, "input.edict.json"), JSON.stringify(ast), "utf8");
        const state: RuntimeState = { outputParts: [], instance: null, sandboxDir: workDir };
        const inst = await WebAssembly.instantiate(
            compilerMod,
            createHostImports(state, new NodeHostAdapter(workDir)) as WebAssembly.Imports,
        );
        state.instance = inst;
        const ret = (inst.exports.main as () => number)();
        if (ret !== 0) {
            throw new Error(`Self-hosted compiler failed (rc=${ret}): ${state.outputParts.join("")}`);
        }
        return new Uint8Array(Buffer.from(state.outputParts.join(""), "base64"));
    }

    async function assertEquivalent(ast: unknown, label: string): Promise<void> {
        const ck = await check(ast);
        expect(ck.ok, `${label}: check failed`).toBe(true);
        const tsComp = compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        expect(tsComp.ok, `${label}: ts compile failed`).toBe(true);
        if (!tsComp.ok) return;

        const v2Wasm = await compileWithSelfHosted(ast);
        const tsRes = await execWasm(tsComp.wasm);
        const v2Res = await execWasm(v2Wasm);

        expect(tsRes.kind, `${label}: TS=${JSON.stringify(tsRes)} vs V2=${JSON.stringify(v2Res)}`).toBe(v2Res.kind);
        if (tsRes.kind === "value") {
            expect(tsRes.value, `${label}: TS=${tsRes.value} vs V2=${v2Res.value}`).toBe(v2Res.value);
        }
    }

    it("agrees on all 5 reduced miscompilation regressions", async () => {
        let n = 0;
        const nid = () => `r${n++}`;
        const lit = (value: number, type?: typeof INT_TYPE | typeof FLOAT_TYPE) =>
            type ? { kind: "literal", id: nid(), value, type } : { kind: "literal", id: nid(), value };
        const ident = (name: string) => ({ kind: "ident", id: nid(), name });
        const bin = (op: string, left: unknown, right: unknown) => ({ kind: "binop", id: nid(), op, left, right });
        const let_ = (name: string, value: unknown) => ({ kind: "let", id: nid(), name, type: INT_TYPE, value });
        const wrap = (arg: number, ...body: unknown[]) => ({
            kind: "module",
            id: nid(),
            name: "m",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: nid(),
                    name: "f",
                    params: [{ kind: "param", id: nid(), name: "a", type: INT_TYPE }],
                    effects: ["pure"],
                    returnType: INT_TYPE,
                    contracts: [],
                    body,
                },
                {
                    kind: "fn",
                    id: nid(),
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: INT_TYPE,
                    contracts: [],
                    body: [{ kind: "call", id: nid(), fn: ident("f"), args: [lit(arg)] }],
                },
            ],
        });

        await assertEquivalent(wrap(0, bin("*", lit(2147483647), lit(2147483647))), "INT32_MAX * INT32_MAX");
        await assertEquivalent(wrap(0, bin("/", lit(-2147483648), lit(-1))), "INT32_MIN / -1");
        await assertEquivalent(wrap(0, bin("*", bin("/", lit(1), ident("a")), lit(0))), "(1 / a) * 0 with a=0");
        await assertEquivalent(wrap(0, let_("c", bin("/", lit(1), ident("a"))), lit(5)), "dead let 1 / a");
        await assertEquivalent(wrap(0, let_("c", bin("%", lit(1), ident("a"))), lit(5)), "dead let 1 % a");
    });

    it("agrees on 250 seeded random Int + Bool + Branch + Dead-Let programs", async () => {
        let seed = 42;
        const rnd = (k: number) => {
            seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
            return (seed >>> 8) % k;
        };

        for (let iter = 0; iter < 250; iter++) {
            let n = 0;
            const nid = () => `n${n++}`;
            const lit = (value: number) => ({ kind: "literal", id: nid(), value });
            const ident = (name: string) => ({ kind: "ident", id: nid(), name });

            const genInt = (d: number, vars: string[]): unknown => {
                const c = d <= 0 ? rnd(2) : rnd(8);
                if (c === 0) return lit(EDGE_INTS[rnd(EDGE_INTS.length)]!);
                if (c === 1) return ident(vars[rnd(vars.length)]!);
                if (c < 6) {
                    const ops = ["+", "-", "*", "/", "%", "+", "*"];
                    return {
                        kind: "binop",
                        id: nid(),
                        op: ops[rnd(ops.length)]!,
                        left: genInt(d - 1, vars),
                        right: genInt(d - 1, vars),
                    };
                }
                if (c === 6) return { kind: "unop", id: nid(), op: "-", operand: genInt(d - 1, vars) };
                return {
                    kind: "if",
                    id: nid(),
                    condition: genBool(d - 1, vars),
                    then: [genInt(d - 1, vars)],
                    else: [genInt(d - 1, vars)],
                };
            };

            const genBool = (d: number, vars: string[]): unknown => {
                const c = rnd(d <= 0 ? 1 : 4);
                if (c < 2) {
                    const ops = ["<", "<=", ">", ">=", "==", "!="];
                    return {
                        kind: "binop",
                        id: nid(),
                        op: ops[rnd(ops.length)]!,
                        left: genInt(d - 1, vars),
                        right: genInt(d - 1, vars),
                    };
                }
                if (c === 2) {
                    return {
                        kind: "binop",
                        id: nid(),
                        op: rnd(2) === 0 ? "and" : "or",
                        left: genBool(d - 1, vars),
                        right: genBool(d - 1, vars),
                    };
                }
                return { kind: "unop", id: nid(), op: "not", operand: genBool(d - 1, vars) };
            };

            const aArg = EDGE_INTS[rnd(EDGE_INTS.length)]!;
            const bArg = EDGE_INTS[rnd(EDGE_INTS.length)]!;
            const ast = {
                kind: "module",
                id: nid(),
                name: "fuzz",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: nid(),
                        name: "f",
                        params: [
                            { kind: "param", id: nid(), name: "a", type: INT_TYPE },
                            { kind: "param", id: nid(), name: "b", type: INT_TYPE },
                        ],
                        effects: ["pure"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [
                            { kind: "let", id: nid(), name: "c", type: INT_TYPE, value: genInt(3, ["a", "b"]) },
                            genInt(3, ["a", "b", "c"]),
                        ],
                    },
                    {
                        kind: "fn",
                        id: nid(),
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [
                            { kind: "call", id: nid(), fn: ident("f"), args: [lit(aArg), lit(bArg)] },
                        ],
                    },
                ],
            };

            await assertEquivalent(ast, `int-fuzz#${iter}`);
        }
    }, 30_000);

    it("agrees on 50 seeded random Float programs including NaN, Infinity, and -0.0", async () => {
        let seed = 1337;
        const rnd = (k: number) => {
            seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
            return (seed >>> 8) % k;
        };

        for (let iter = 0; iter < 50; iter++) {
            let n = 0;
            const nid = () => `fn${n++}`;
            const flit = (value: number) => ({ kind: "literal", id: nid(), value, type: FLOAT_TYPE });
            const ident = (name: string) => ({ kind: "ident", id: nid(), name });

            const genFloat = (d: number, vars: string[]): unknown => {
                const c = d <= 0 ? rnd(2) : rnd(6);
                if (c === 0) return flit(EDGE_FLOATS[rnd(EDGE_FLOATS.length)]!);
                if (c === 1) return ident(vars[rnd(vars.length)]!);
                if (c < 5) {
                    const ops = ["+", "-", "*", "/"];
                    return {
                        kind: "binop",
                        id: nid(),
                        op: ops[rnd(ops.length)]!,
                        left: genFloat(d - 1, vars),
                        right: genFloat(d - 1, vars),
                    };
                }
                return { kind: "unop", id: nid(), op: "-", operand: genFloat(d - 1, vars) };
            };

            const aArg = EDGE_FLOATS[rnd(EDGE_FLOATS.length)]!;
            const bArg = EDGE_FLOATS[rnd(EDGE_FLOATS.length)]!;
            const ast = {
                kind: "module",
                id: nid(),
                name: "ffuzz",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: nid(),
                        name: "f",
                        params: [
                            { kind: "param", id: nid(), name: "a", type: FLOAT_TYPE },
                            { kind: "param", id: nid(), name: "b", type: FLOAT_TYPE },
                        ],
                        effects: ["pure"],
                        returnType: FLOAT_TYPE,
                        contracts: [],
                        body: [
                            { kind: "let", id: nid(), name: "c", type: FLOAT_TYPE, value: genFloat(2, ["a", "b"]) },
                            genFloat(3, ["a", "b", "c"]),
                        ],
                    },
                    {
                        kind: "fn",
                        id: nid(),
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: FLOAT_TYPE,
                        contracts: [],
                        body: [
                            { kind: "call", id: nid(), fn: ident("f"), args: [flit(aArg), flit(bArg)] },
                        ],
                    },
                ],
            };

            await assertEquivalent(ast, `float-fuzz#${iter}`);
        }
    }, 15_000);
});

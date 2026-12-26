import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { buildCorpus } from "../../benchmarks/error-recovery/corpus.js";

const COMPILER_PATH = resolve(process.cwd(), "bootstrap/compiler.edict.json");

async function runCompilerWasm(
    compilerWasm: Uint8Array,
    sourceJson: string,
    entry: "main" | "compile_checked" = "main",
) {
    const dir = mkdtempSync(join(tmpdir(), "edict-selfhost-"));
    try {
        writeFileSync(join(dir, "input.edict.json"), sourceJson, "utf8");
        return await runDirect(compilerWasm, entry, { sandboxDir: dir });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function hasAnyContracts(astJson: string): boolean {
    const parsed = JSON.parse(astJson);
    const mods = Array.isArray(parsed) ? parsed : [parsed];
    return mods.some((m: { definitions?: { kind: string; contracts?: unknown[] }[] }) =>
        (m.definitions ?? []).some(d => d.kind === "fn" && Array.isArray(d.contracts) && d.contracts.length > 0),
    );
}

describe("True Self-Hosting Bootstrap (Edict compiling Edict)", () => {
    let compilerJson: string;
    let stage1: Uint8Array;
    let stage2: Uint8Array;

    beforeAll(async () => {
        compilerJson = readFileSync(COMPILER_PATH, "utf8");
        const checkRes = await check(JSON.parse(compilerJson));
        expect(checkRes.ok).toBe(true);
        const compRes = compile(checkRes.module!, { typeInfo: checkRes.typeInfo, backend: "typescript", maxMemoryPages: 4096 });
        if (!compRes.ok) throw new Error(`Stage 0 compile failed: ${JSON.stringify(compRes.errors)}`);
        expect(compRes.ok).toBe(true);
        stage1 = compRes.wasm;

        const s2Res = await runCompilerWasm(stage1, compilerJson);
        expect(s2Res.exitCode).toBe(0);
        expect(s2Res.returnValue).toBe(0);
        stage2 = new Uint8Array(Buffer.from(s2Res.output, "base64"));
    }, 30_000);

    it("reaches a bit-for-bit fixed point (Stage 2 === Stage 3) and shrinks binary vs Stage 0", async () => {
        const s3Res = await runCompilerWasm(stage2, compilerJson);
        expect(s3Res.exitCode).toBe(0);
        expect(s3Res.returnValue).toBe(0);
        const stage3 = new Uint8Array(Buffer.from(s3Res.output, "base64"));
        expect(stage2.length).toBeGreaterThan(20_000);
        expect(stage2.length).toBeLessThan(stage1.length);
        expect(Buffer.compare(stage2, stage3)).toBe(0);
    }, 30_000);

    it("Stage 2 compiles and WebAssembly-validates all 40 compilable example programs", async () => {
        const examplesDir = resolve(process.cwd(), "examples");
        const files = readdirSync(examplesDir)
            .filter(f => f.endsWith(".edict.json") && f !== "tool-calls.edict.json")
            .sort();
        expect(files.length).toBe(40);

        const nativeProvenExamples = new Set([
            "approval-gates.edict.json",
            "blame-tracking.edict.json",
            "confidence-types.edict.json",
            "edge-api-handler.edict.json",
            "fibonacci.edict.json",
            "intent-declarations.edict.json",
            "mutual-recursion.edict.json",
            "string-processing.edict.json",
        ]);
        for (const f of files) {
            const src = readFileSync(join(examplesDir, f), "utf8");
            if (hasAnyContracts(src)) {
                // Stage 2 natively verifies linear/interval contracts via its built-in QF-IDL SMT solver,
                // disproves violations with contract_failure/precondition_not_met, and fails closed on
                // nonlinear/unmodeled obligations with contract_verification_unsupported.
                const fullRes = await runCompilerWasm(stage2, src, "main");
                if (nativeProvenExamples.has(f)) {
                    expect(fullRes.returnValue, `${f}: expected native Stage 2 SMT proof`).toBe(0);
                    const provenWasm = new Uint8Array(Buffer.from(fullRes.output, "base64"));
                    await expect(WebAssembly.compile(provenWasm), `${f} invalid proven WASM`).resolves.toBeDefined();
                } else {
                    expect(fullRes.returnValue, `${f}: expected fail-closed or contract failure`).toBe(1);
                    expect(
                        ["contract_verification_unsupported", "contract_failure", "precondition_not_met"],
                        `${f}: ${fullRes.output}`,
                    ).toContain(JSON.parse(fullRes.output).error);
                }
            }
            const entry = hasAnyContracts(src) ? "compile_checked" : "main";
            const compRes = await runCompilerWasm(stage2, src, entry);
            expect(compRes.exitCode, `${f}: ${compRes.output}`).toBe(0);
            expect(compRes.returnValue, `${f}: ${compRes.output}`).toBe(0);
            const wasm = new Uint8Array(Buffer.from(compRes.output, "base64"));
            await expect(WebAssembly.compile(wasm), `${f} invalid WASM`).resolves.toBeDefined();
        }
    }, 60_000);

    it("Stage 2 matches Stage 0 execution across core, closure, HOF, Int64, and multi-module examples", async () => {
        const cases: { file: string; out?: string; ret?: number }[] = [
            { file: "examples/hello.edict.json", out: "Hello, World!", ret: 0 },
            { file: "examples/arithmetic.edict.json", ret: 7 },
            { file: "examples/fibonacci.edict.json", ret: 55 },
            { file: "examples/constants.edict.json", ret: 85 },
            { file: "examples/closures.edict.json" },
            { file: "examples/higher-order-functions.edict.json" },
            { file: "examples/effect-polymorphism.edict.json" },
            { file: "examples/int64.edict.json" },
            { file: "examples/records.edict.json" },
            { file: "examples/enums.edict.json" },
            { file: "examples/math.edict.json" },
        ];

        for (const c of cases) {
            const src = readFileSync(resolve(process.cwd(), c.file), "utf8");
            const compRes = await runCompilerWasm(stage2, src, hasAnyContracts(src) ? "compile_checked" : "main");
            expect(compRes.exitCode).toBe(0);
            expect(compRes.returnValue).toBe(0);
            const wasm2 = new Uint8Array(Buffer.from(compRes.output, "base64"));
            const exec2 = await runDirect(wasm2, "main");
            expect(exec2.exitCode, c.file).toBe(0);
            if (c.out !== undefined) expect(exec2.output, c.file).toBe(c.out);
            if (c.ret !== undefined) expect(exec2.returnValue, c.file).toBe(c.ret);

            // Cross-check parity directly against Stage 0 TypeScript compiler
            const ck0 = await check(JSON.parse(src));
            expect(ck0.ok, c.file).toBe(true);
            const c0 = compile(ck0.module!, { typeInfo: ck0.typeInfo, backend: "typescript" });
            expect(c0.ok, c.file).toBe(true);
            if (c0.ok) {
                const exec0 = await runDirect(c0.wasm, "main");
                expect(exec2.returnValue, `${c.file} returnValue`).toBe(exec0.returnValue);
                expect(exec2.output, `${c.file} output`).toBe(exec0.output);
            }
        }

        // Also verify multi-module array compilation + execution
        const multiSrc = readFileSync(resolve(process.cwd(), "examples/multi-module.edict.json"), "utf8");
        const multiComp = await runCompilerWasm(stage2, multiSrc, hasAnyContracts(multiSrc) ? "compile_checked" : "main");
        expect(multiComp.returnValue).toBe(0);
        const multiExec = await runDirect(new Uint8Array(Buffer.from(multiComp.output, "base64")), "main");
        expect(multiExec.exitCode).toBe(0);
    }, 30_000);

    it("Stage 2 optimizes constant folding, dead branches, DCE tree-shaking, and deep self-TCO", async () => {
        const makeProg = (includeDead: boolean) => ({
            kind: "module",
            id: "mod-opt",
            name: "opt_test",
            imports: [],
            definitions: [
                ...(includeDead ? [{
                    kind: "fn",
                    id: "fn-dead",
                    name: "dead_helper",
                    params: [{ kind: "param", id: "p-d", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "binop", id: "b-dead", op: "+",
                        left: { kind: "ident", id: "i-dx", name: "x" },
                        right: { kind: "literal", id: "l-dead", value: 123456 },
                    }],
                }] : []),
                {
                    kind: "fn",
                    id: "fn-sum",
                    name: "sum_to",
                    params: [
                        { kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p-acc", name: "acc", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "if", id: "if-tco",
                        condition: { kind: "binop", id: "b-le", op: "<=", left: { kind: "ident", id: "i-n1", name: "n" }, right: { kind: "literal", id: "l-0", value: 0 } },
                        then: [{ kind: "ident", id: "i-acc1", name: "acc" }],
                        else: [{
                            kind: "call", id: "c-rec",
                            fn: { kind: "ident", id: "i-self", name: "sum_to" },
                            args: [
                                { kind: "binop", id: "b-sub", op: "-", left: { kind: "ident", id: "i-n2", name: "n" }, right: { kind: "literal", id: "l-1", value: 1 } },
                                { kind: "binop", id: "b-add", op: "+", left: { kind: "ident", id: "i-acc2", name: "acc" }, right: { kind: "literal", id: "l-inc", value: 1 } },
                            ],
                        }],
                    }],
                },
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "if", id: "if-const",
                        condition: { kind: "literal", id: "l-true", value: true },
                        then: [{
                            kind: "binop", id: "b-tot", op: "+",
                            left: { kind: "call", id: "c-sum", fn: { kind: "ident", id: "i-sum", name: "sum_to" }, args: [{ kind: "literal", id: "l-100k", value: 100000 }, { kind: "literal", id: "l-z", value: 0 }] },
                            right: { kind: "binop", id: "b-cf", op: "*", left: { kind: "literal", id: "l-a", value: 6 }, right: { kind: "literal", id: "l-b", value: 7 } },
                        }],
                        else: [{ kind: "literal", id: "l-dead-branch", value: -999 }],
                    }],
                },
            ],
        });

        const withDead = await runCompilerWasm(stage2, JSON.stringify(makeProg(true)));
        const withoutDead = await runCompilerWasm(stage2, JSON.stringify(makeProg(false)));
        expect(withDead.returnValue).toBe(0);
        expect(withoutDead.returnValue).toBe(0);

        const wasmWithDead = new Uint8Array(Buffer.from(withDead.output, "base64"));
        const wasmWithoutDead = new Uint8Array(Buffer.from(withoutDead.output, "base64"));
        // DCE tree-shaking completely strips unreachable `dead_helper`, producing identical binaries!
        expect(Buffer.compare(wasmWithDead, wasmWithoutDead)).toBe(0);

        const execRes = await runDirect(wasmWithDead, "main");
        expect(execRes.exitCode).toBe(0);
        expect(execRes.returnValue).toBe(100042);
    });

    it("Stage 2 reports structured diagnostics: invalid JSON, duplicate ID, Levenshtein candidates, transitive effects, and QF-LIA contract counterexamples", async () => {
        const badJson = await runCompilerWasm(stage2, "{ not valid json");
        expect(badJson.returnValue).toBe(1);
        expect(JSON.parse(badJson.output).error).toBe("invalid_json");

        const dupId = await runCompilerWasm(stage2, JSON.stringify({
            kind: "module", id: "dup-1", name: "dup", imports: [],
            definitions: [{
                kind: "fn", id: "dup-1", name: "main", params: [], effects: ["pure"],
                returnType: { kind: "basic", name: "Int" }, contracts: [],
                body: [{ kind: "literal", id: "l-1", value: 0 }],
            }],
        }));
        expect(dupId.returnValue).toBe(1);
        expect(JSON.parse(dupId.output)).toEqual({ error: "duplicate_id", nodeId: "dup-1" });

        // Levenshtein suggestions for undefined reference
        const undefRef = await runCompilerWasm(stage2, JSON.stringify({
            kind: "module", id: "mod-u", name: "u", imports: [],
            definitions: [{
                kind: "fn", id: "fn-u", name: "main", params: [], effects: ["io"],
                returnType: { kind: "basic", name: "Int" }, contracts: [],
                body: [
                    { kind: "call", id: "c-ok", fn: { kind: "ident", id: "i-ok", name: "print" }, args: [{ kind: "literal", id: "l-ok", value: "ok" }] },
                    { kind: "call", id: "c-typo", fn: { kind: "ident", id: "i-typo", name: "prin" }, args: [{ kind: "literal", id: "l-typo", value: "x" }] },
                    { kind: "literal", id: "l-ret", value: 0 },
                ],
            }],
        }));
        expect(undefRef.returnValue).toBe(1);
        const undefErr = JSON.parse(undefRef.output);
        expect(undefErr.error).toBe("undefined_reference");
        expect(undefErr.name).toBe("prin");
        expect(undefErr.candidates).toContain("print");

        // Transitive call-graph effect violation (pure main -> pure helper -> io logger -> print)
        const effViolation = await runCompilerWasm(stage2, JSON.stringify({
            kind: "module", id: "mod-eff", name: "eff", imports: [],
            definitions: [
                {
                    kind: "fn", id: "fn-log", name: "logger", params: [], effects: ["io"],
                    returnType: { kind: "basic", name: "Int" }, contracts: [],
                    body: [
                        { kind: "call", id: "c-p", fn: { kind: "ident", id: "i-p", name: "print" }, args: [{ kind: "literal", id: "l-p", value: "hi" }] },
                        { kind: "literal", id: "l-0", value: 0 },
                    ],
                },
                {
                    kind: "fn", id: "fn-mid", name: "helper", params: [], effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" }, contracts: [],
                    body: [{ kind: "call", id: "c-log", fn: { kind: "ident", id: "i-log", name: "logger" }, args: [] }],
                },
                {
                    kind: "fn", id: "fn-m", name: "main", params: [], effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" }, contracts: [],
                    body: [{ kind: "call", id: "c-mid", fn: { kind: "ident", id: "i-mid", name: "helper" }, args: [] }],
                },
            ],
        }));
        expect(effViolation.returnValue).toBe(1);
        const effErr = JSON.parse(effViolation.output);
        expect(effErr.error).toBe("effect_in_pure");
        expect(effErr.functionName).toBe("helper");
        expect(effErr.calleeName).toBe("logger");

        // Built-in contract verifier with concrete counterexample
        const contractFail = await runCompilerWasm(stage2, JSON.stringify({
            kind: "module", id: "mod-ctr", name: "ctr", imports: [],
            definitions: [
                {
                    kind: "fn", id: "fn-dec", name: "dec",
                    params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"], returnType: { kind: "basic", name: "Int" },
                    contracts: [
                        { kind: "pre", id: "pre-1", condition: { kind: "binop", id: "b-pre", op: ">=", left: { kind: "ident", id: "i-px", name: "x" }, right: { kind: "literal", id: "l-p0", value: 0 } } },
                        { kind: "post", id: "post-1", condition: { kind: "binop", id: "b-post", op: ">=", left: { kind: "ident", id: "i-res", name: "result" }, right: { kind: "literal", id: "l-r0", value: 0 } } },
                    ],
                    body: [{ kind: "binop", id: "b-dec", op: "-", left: { kind: "ident", id: "i-bx", name: "x" }, right: { kind: "literal", id: "l-b1", value: 1 } }],
                },
                {
                    kind: "fn", id: "fn-m2", name: "main", params: [], effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" }, contracts: [],
                    body: [{ kind: "call", id: "c-dec", fn: { kind: "ident", id: "i-dec", name: "dec" }, args: [{ kind: "literal", id: "l-5", value: 5 }] }],
                },
            ],
        }));
        expect(contractFail.returnValue).toBe(1);
        const ctrErr = JSON.parse(contractFail.output);
        expect(ctrErr.error).toBe("contract_failure");
        expect(ctrErr.functionName ?? ctrErr.function).toBe("dec");
        expect(ctrErr.counterexample).toEqual({ x: 0, result: -1 });
    });

    it("Stage 2 catches 37/37 broken programs in the error-recovery corpus with matching error types", async () => {
        const corpus = (await buildCorpus()).filter(e => e.stage !== "patch");
        expect(corpus.length).toBe(37);

        for (const entry of corpus) {
            const tsRes = await check(entry.brokenAst);
            expect(tsRes.ok, `TS accepted ${entry.id}`).toBe(false);
            const tsError = tsRes.errors[0]?.error;

            const v2Res = await runCompilerWasm(stage2, JSON.stringify(entry.brokenAst));
            expect(v2Res.returnValue, `Stage 2 accepted broken ${entry.id}`).toBe(1);
            const v2Err = JSON.parse(v2Res.output).error as string;
            const matchesTargetOrTs = entry.targetErrors.includes(v2Err) || v2Err === tsError;
            expect(
                matchesTargetOrTs,
                `${entry.id}: expected ${entry.targetErrors.join("|")} (ts=${tsError}), got ${v2Err}`,
            ).toBe(true);
        }
    }, 30_000);
});

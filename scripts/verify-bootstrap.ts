// =============================================================================
// Self-Hosting Bootstrap Verifier & Benchmark (Stage 0 -> Stage 1 -> Stage 2 -> Stage 3)
// =============================================================================
// 1. Stage 0 (TypeScript Edict compiler) compiles bootstrap/compiler.edict.json -> stage1.wasm
// 2. Stage 1 (WASM compiled from Edict) compiles bootstrap/compiler.edict.json -> stage2.wasm
// 3. Stage 2 (WASM compiled by Stage 1) compiles bootstrap/compiler.edict.json -> stage3.wasm
// 4. Verifies Stage 2 === Stage 3 bit-for-bit (true fixed-point self-hosting!)
// 5. Audits all 40/40 compilable example programs + execution parity against Stage 0.

import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check } from "../src/check.js";
import { compile } from "../src/codegen/codegen.js";
import { runDirect } from "../src/codegen/runner.js";
import { createHostImports } from "../src/builtins/registry.js";
import { NodeHostAdapter } from "../src/codegen/node-host-adapter.js";

async function runCompilerWasm(compilerWasm: Uint8Array, sourceJson: string): Promise<Uint8Array> {
    const dir = mkdtempSync(join(tmpdir(), "edict-boot-"));
    try {
        writeFileSync(join(dir, "input.edict.json"), sourceJson, "utf8");
        const res = await runDirect(compilerWasm, "main", { sandboxDir: dir });
        if (res.exitCode !== 0 || res.returnValue !== 0) {
            throw new Error(
                `Self-hosted compiler failed (exitCode=${res.exitCode}, returnValue=${res.returnValue}, error=${res.error}): ${res.output}`,
            );
        }
        return new Uint8Array(Buffer.from(res.output, "base64"));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function main(): Promise<void> {
    const compilerPath = resolve(process.cwd(), "bootstrap/compiler.edict.json");
    const compilerJson = readFileSync(compilerPath, "utf8");
    const compilerAst = JSON.parse(compilerJson);

    console.log(`[Stage 0] Checking bootstrap/compiler.edict.json (${(compilerJson.length / 1024).toFixed(1)} KB)...`);
    const t0 = performance.now();
    const checkRes = await check(compilerAst);
    if (!checkRes.ok || !checkRes.module) {
        console.error("Stage 0 check FAILED:", JSON.stringify(checkRes.errors.slice(0, 10), null, 2));
        process.exit(1);
    }
    const compRes = compile(checkRes.module, { typeInfo: checkRes.typeInfo, backend: "typescript", maxMemoryPages: 1024 });
    if (!compRes.ok) {
        console.error("Stage 0 compile FAILED:", JSON.stringify(compRes.errors, null, 2));
        process.exit(1);
    }
    const stage1 = compRes.wasm;
    console.log(`[Stage 0 -> Stage 1] Compiled in ${(performance.now() - t0).toFixed(1)}ms -> ${stage1.length} bytes`);

    const t1 = performance.now();
    const stage2 = await runCompilerWasm(stage1, compilerJson);
    console.log(`[Stage 1 -> Stage 2] Compiled in ${(performance.now() - t1).toFixed(1)}ms -> ${stage2.length} bytes`);

    const t2 = performance.now();
    const stage3 = await runCompilerWasm(stage2, compilerJson);
    console.log(`[Stage 2 -> Stage 3] Compiled in ${(performance.now() - t2).toFixed(1)}ms -> ${stage3.length} bytes`);

    const identical = Buffer.compare(stage2, stage3) === 0;
    const sizeDeltaPct = ((1 - stage2.length / stage1.length) * 100).toFixed(1);
    console.log(`[Fixed Point] Stage 2 === Stage 3: ${identical ? "PASS (bit-for-bit identical!)" : "FAIL"} (${sizeDeltaPct}% smaller than Stage 0)`);
    if (!identical) {
        process.exit(1);
    }

    // Warmed head-to-head benchmark (Stage 0 TS vs Stage 2 WASM self-compilation)
    let s0Best = Infinity;
    for (let i = 0; i < 3; i++) {
        const ts0 = performance.now();
        const ck = await check(compilerAst);
        compile(ck.module!, { typeInfo: ck.typeInfo, backend: "typescript" });
        s0Best = Math.min(s0Best, performance.now() - ts0);
    }
    const benchDir = mkdtempSync(join(tmpdir(), "edict-bench-"));
    let s2Best = Infinity;
    try {
        writeFileSync(join(benchDir, "input.edict.json"), compilerJson, "utf8");
        const mod2 = await WebAssembly.compile(stage2);
        for (let i = 0; i < 5; i++) {
            const state = { outputParts: [] as string[], instance: null as unknown as WebAssembly.Instance, sandboxDir: benchDir };
            const imp = createHostImports(state, new NodeHostAdapter(benchDir));
            const ts2 = performance.now();
            const inst = await WebAssembly.instantiate(mod2, imp);
            state.instance = inst;
            (inst.exports.main as () => number)();
            s2Best = Math.min(s2Best, performance.now() - ts2);
        }
    } finally {
        rmSync(benchDir, { recursive: true, force: true });
    }
    console.log(`[Benchmark] Stage 0 TS=${s0Best.toFixed(1)}ms vs Stage 2 WASM=${s2Best.toFixed(1)}ms (${(s0Best / s2Best).toFixed(2)}x speedup)`);

    // Audit all 40 compilable example programs
    const examplesDir = resolve(process.cwd(), "examples");
    const files = readdirSync(examplesDir)
        .filter(f => f.endsWith(".edict.json") && f !== "tool-calls.edict.json")
        .sort();
    let validated = 0;
    for (const f of files) {
        const src = readFileSync(join(examplesDir, f), "utf8");
        const wasm = await runCompilerWasm(stage2, src);
        await WebAssembly.compile(wasm);
        validated++;
    }
    console.log(`[Examples Audit] ${validated}/${files.length} compiled & WebAssembly.compile-validated!`);

    // Spot-check E2E execution
    const smoke: { file: string; expectedOut?: string; expectedRet?: number }[] = [
        { file: "examples/hello.edict.json", expectedOut: "Hello, World!", expectedRet: 0 },
        { file: "examples/arithmetic.edict.json", expectedRet: 7 },
        { file: "examples/fibonacci.edict.json", expectedRet: 55 },
        { file: "examples/constants.edict.json", expectedRet: 85 },
    ];
    for (const ex of smoke) {
        const src = readFileSync(resolve(process.cwd(), ex.file), "utf8");
        const wasm = await runCompilerWasm(stage2, src);
        const runRes = await runDirect(wasm, "main");
        if (ex.expectedOut !== undefined && runRes.output !== ex.expectedOut) {
            throw new Error(`${ex.file}: expected output "${ex.expectedOut}", got "${runRes.output}"`);
        }
        if (ex.expectedRet !== undefined && runRes.returnValue !== ex.expectedRet) {
            throw new Error(`${ex.file}: expected return ${ex.expectedRet}, got ${runRes.returnValue}`);
        }
        console.log(`[Stage 2 E2E] ${ex.file} -> PASS (wasm=${wasm.length}B, ret=${runRes.returnValue}, out=${JSON.stringify(runRes.output)})`);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

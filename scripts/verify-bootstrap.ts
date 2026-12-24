// =============================================================================
// Self-Hosting Bootstrap Verifier (Stage 0 -> Stage 1 -> Stage 2 -> Stage 3)
// =============================================================================
// 1. Stage 0 (TypeScript Edict compiler) compiles bootstrap/compiler.edict.json -> stage1.wasm
// 2. Stage 1 (WASM compiled from Edict) compiles bootstrap/compiler.edict.json -> stage2.wasm
// 3. Stage 2 (WASM compiled by Stage 1) compiles bootstrap/compiler.edict.json -> stage3.wasm
// 4. Verifies Stage 2 === Stage 3 bit-for-bit (true fixed-point self-hosting!)
// 5. Verifies Stage 2 compiles and runs real Edict programs cleanly.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check } from "../src/check.js";
import { compile } from "../src/codegen/codegen.js";
import { runDirect } from "../src/codegen/runner.js";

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
    const t0 = Date.now();
    const checkRes = await check(compilerAst);
    if (!checkRes.ok || !checkRes.module) {
        console.error("Stage 0 check FAILED:", JSON.stringify(checkRes.errors.slice(0, 10), null, 2));
        process.exit(1);
    }
    const compRes = compile(checkRes.module, { typeInfo: checkRes.typeInfo });
    if (!compRes.ok) {
        console.error("Stage 0 compile FAILED:", JSON.stringify(compRes.errors, null, 2));
        process.exit(1);
    }
    const stage1 = compRes.wasm;
    console.log(`[Stage 0 -> Stage 1] Compiled in ${Date.now() - t0}ms -> ${stage1.length} bytes`);

    console.log(`[Stage 1 -> Stage 2] Compiling compiler.edict.json with stage1.wasm...`);
    const t1 = Date.now();
    const stage2 = await runCompilerWasm(stage1, compilerJson);
    console.log(`[Stage 1 -> Stage 2] Compiled in ${Date.now() - t1}ms -> ${stage2.length} bytes`);

    console.log(`[Stage 2 -> Stage 3] Compiling compiler.edict.json with stage2.wasm...`);
    const t2 = Date.now();
    const stage3 = await runCompilerWasm(stage2, compilerJson);
    console.log(`[Stage 2 -> Stage 3] Compiled in ${Date.now() - t2}ms -> ${stage3.length} bytes`);

    const identical = Buffer.compare(stage2, stage3) === 0;
    console.log(`[Fixed Point] Stage 2 === Stage 3: ${identical ? "PASS (bit-for-bit identical!)" : "FAIL"}`);
    if (!identical) {
        process.exit(1);
    }

    // Smoke-test Stage 2 on real example programs
    const examples: { file: string; expectedOut?: string; expectedRet?: number }[] = [
        { file: "examples/hello.edict.json", expectedOut: "Hello, World!", expectedRet: 0 },
        { file: "examples/arithmetic.edict.json", expectedRet: 7 },
        { file: "examples/fibonacci.edict.json", expectedRet: 55 },
        { file: "examples/constants.edict.json", expectedRet: 85 },
    ];

    for (const ex of examples) {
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

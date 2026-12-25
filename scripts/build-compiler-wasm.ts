// =============================================================================
// Build Self-Hosted Compiler WASM Artifact (dist/compiler.wasm)
// =============================================================================
// Runs the full bootstrap fixed-point chain:
//   Stage 0 (TypeScript) -> Stage 1 -> Stage 2 -> Stage 3
// Asserts Stage 2 === Stage 3 bit-for-bit, then writes dist/compiler.wasm.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { check } from "../src/check.js";
import { compile } from "../src/codegen/codegen.js";
import { createHostImports } from "../src/builtins/registry.js";
import { PRELOADED_AST_SENTINEL } from "../src/builtins/domains/json.js";
import type { EdictHostAdapter } from "../src/codegen/host-adapter.js";
import type { RuntimeState } from "../src/builtins/host-helpers.js";

function runStageSync(mod: WebAssembly.Module, ast: unknown): Uint8Array {
    const state: RuntimeState = {
        outputParts: [],
        instance: null,
        preloadedAst: ast,
        rawBytesOut: true,
    };
    const memAdapter = {
        readFile: () => ({ ok: true as const, data: PRELOADED_AST_SENTINEL }),
    } as unknown as EdictHostAdapter;
    const imports = createHostImports(state, memAdapter);
    const instance = new WebAssembly.Instance(mod, imports);
    state.instance = instance;
    const rc = (instance.exports.main as () => number)();
    if (rc !== 0 || !state.outputBytes) {
        throw new Error(`Self-hosted compiler failed (rc=${rc}): ${state.outputParts.join("")}`);
    }
    return state.outputBytes;
}

async function main(): Promise<void> {
    const srcPath = resolve(process.cwd(), "bootstrap/compiler.edict.json");
    const outPath = resolve(process.cwd(), "dist/compiler.wasm");
    const ast = JSON.parse(readFileSync(srcPath, "utf8"));

    // Stage 0 -> Stage 1 (explicitly using TypeScript backend)
    const ck = await check(ast);
    if (!ck.ok || !ck.module) {
        throw new Error(`Stage 0 check failed: ${JSON.stringify(ck.errors.slice(0, 5))}`);
    }
    const st1 = compile(ck.module, { typeInfo: ck.typeInfo, backend: "typescript", maxMemoryPages: 1024 });
    if (!st1.ok) {
        throw new Error(`Stage 0 compile failed: ${JSON.stringify(st1.errors)}`);
    }

    // Stage 1 -> Stage 2 -> Stage 3 fixed point
    const mod1 = new WebAssembly.Module(st1.wasm);
    const st2 = runStageSync(mod1, ast);
    const mod2 = new WebAssembly.Module(st2);
    const st3 = runStageSync(mod2, ast);

    if (Buffer.compare(st2, st3) !== 0) {
        throw new Error(`Bootstrap fixed-point failed: Stage 2 (${st2.length}B) !== Stage 3 (${st3.length}B)`);
    }

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, st2);
    const pct = ((1 - st2.length / st1.wasm.length) * 100).toFixed(1);
    console.log(`✓ dist/compiler.wasm: ${st2.length} bytes (Stage 2 === Stage 3 fixed point, ${pct}% smaller than Stage 0)`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

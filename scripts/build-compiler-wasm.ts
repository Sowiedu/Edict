// =============================================================================
// Build Self-Hosted Compiler WASM Artifact (dist/compiler.wasm)
// =============================================================================
// Runs the full bootstrap fixed-point chain:
//   Stage 0 (TypeScript) -> Stage 1 -> Stage 2 -> Stage 3
// Asserts Stage 2 === Stage 3 bit-for-bit, then writes dist/compiler.wasm.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { check } from "../src/check.js";
import { compile } from "../src/codegen/codegen.js";
import { createHostImports } from "../src/builtins/registry.js";
import type { EdictHostAdapter } from "../src/codegen/host-adapter.js";
import type { RuntimeState } from "../src/builtins/host-helpers.js";

function computeInputsHash(rootDir: string, astJson: string): string {
    const hash = createHash("sha256");
    hash.update(astJson);
    const dirs = [
        resolve(rootDir, "src/codegen"),
        resolve(rootDir, "src/ir"),
        resolve(rootDir, "src/builtins"),
        resolve(rootDir, "src/builtins/domains"),
    ];
    for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        const files = readdirSync(dir).filter((f) => f.endsWith(".ts")).sort();
        for (const f of files) {
            hash.update(f);
            hash.update(readFileSync(resolve(dir, f)));
        }
    }
    return hash.digest("hex");
}

function runStageSync(mod: WebAssembly.Module, astJson: string): Uint8Array {
    const state: RuntimeState = {
        outputParts: [],
        instance: null,
        rawBytesOut: true,
    };
    const memAdapter = {
        readFile: () => ({ ok: true as const, data: astJson }),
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
    const rootDir = process.cwd();
    const srcPath = resolve(rootDir, "bootstrap/compiler.edict.json");
    const outPath = resolve(rootDir, "dist/compiler.wasm");
    const stampPath = resolve(rootDir, "dist/.compiler-wasm.sha256");
    const force = process.argv.includes("--force") || Boolean(process.env.CI);
    const astJson = readFileSync(srcPath, "utf8");

    const inputsHash = computeInputsHash(rootDir, astJson);
    if (!force && existsSync(outPath) && existsSync(stampPath)) {
        try {
            const cached = JSON.parse(readFileSync(stampPath, "utf8")) as { inputsHash?: string; outHash?: string };
            if (cached.inputsHash === inputsHash) {
                const outBytes = readFileSync(outPath);
                const outHash = createHash("sha256").update(outBytes).digest("hex");
                if (cached.outHash === outHash) {
                    console.log(`✓ dist/compiler.wasm: ${outBytes.length} bytes (cached Stage 2 === Stage 3 fixed point)`);
                    return;
                }
            }
        } catch {
            // Cache corrupt or unreadable: rebuild below
        }
    }

    const ast = JSON.parse(astJson);

    // Stage 0 -> Stage 1 (explicitly using TypeScript backend)
    const ck = await check(ast);
    if (!ck.ok || !ck.module) {
        throw new Error(`Stage 0 check failed: ${JSON.stringify(ck.errors.slice(0, 5))}`);
    }
    const st1 = compile(ck.module, { typeInfo: ck.typeInfo, backend: "typescript", maxMemoryPages: 4096 });
    if (!st1.ok) {
        throw new Error(`Stage 0 compile failed: ${JSON.stringify(st1.errors)}`);
    }

    // Stage 1 -> Stage 2 -> Stage 3 fixed point
    const mod1 = new WebAssembly.Module(st1.wasm);
    const st2 = runStageSync(mod1, astJson);
    const mod2 = new WebAssembly.Module(st2);
    const st3 = runStageSync(mod2, astJson);

    if (Buffer.compare(st2, st3) !== 0) {
        throw new Error(`Bootstrap fixed-point failed: Stage 2 (${st2.length}B) !== Stage 3 (${st3.length}B)`);
    }

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, st2);
    const outHash = createHash("sha256").update(st2).digest("hex");
    writeFileSync(stampPath, JSON.stringify({ inputsHash, outHash }) + "\n");
    const pct = ((1 - st2.length / st1.wasm.length) * 100).toFixed(1);
    console.log(`✓ dist/compiler.wasm: ${st2.length} bytes (Stage 2 === Stage 3 fixed point, ${pct}% smaller than Stage 0)`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

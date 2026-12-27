// =============================================================================
// Build Self-Hosted Compiler & Disassembler WASM Artifacts (Zero Stage 0 TS)
// =============================================================================
// Pure self-hosting bootstrap chain using ONLY the canonical seed binary
// (`bootstrap/compiler.wasm`) and pure-Edict AST sources (`bootstrap/*.edict.json`):
//   1. Seed (`bootstrap/compiler.wasm`) -> compile `bootstrap/compiler.edict.json` -> Stage 1
//   2. Stage 1 -> compile `bootstrap/compiler.edict.json` -> Stage 2
//   3. Assert Stage 1 === Stage 2 bit-for-bit (exact self-hosting fixed point)
//   4. Write `dist/compiler.wasm`
//   5. Stage 2 -> compile `bootstrap/wat-disassembler.edict.json` -> `dist/wat-disassembler.wasm`

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostImports } from "../src/builtins/registry.js";
import type { EdictHostAdapter } from "../src/codegen/host-adapter.js";
import type { RuntimeState } from "../src/builtins/host-helpers.js";

export interface CompilerWasmArtifactsResult {
    compilerPath: string;
    watPath: string;
    compilerBytes: number;
    watBytes: number;
    compilerHash: string;
    watHash: string;
    cached: boolean;
}

export interface EnsureCompilerWasmOptions {
    force?: boolean;
    quiet?: boolean;
}

function sha256Hex(data: Uint8Array | string): string {
    return createHash("sha256").update(data).digest("hex");
}

function writeFileAtomic(filePath: string, data: Uint8Array | string): void {
    const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
    try {
        writeFileSync(tmpPath, data);
        renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            unlinkSync(tmpPath);
        } catch {
            // ignore cleanup error
        }
        throw err;
    }
}

function computeInputsHash(
    seedBytes: Uint8Array,
    compilerAstJson: string,
    watAstJson: string,
): string {
    const hash = createHash("sha256");
    hash.update(seedBytes);
    hash.update(compilerAstJson);
    hash.update(watAstJson);
    return hash.digest("hex");
}

function runStageSync(
    mod: WebAssembly.Module,
    astJson: string,
    exportName: "main" | "compile_checked" = "main",
): Uint8Array {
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
    const fn = (instance.exports[exportName] ?? instance.exports.main) as () => number;
    const rc = fn();
    if (rc !== 0 || !state.outputBytes) {
        throw new Error(`Self-hosted compiler failed (rc=${rc}): ${state.outputParts.join("")}`);
    }
    return state.outputBytes;
}

/**
 * Ensure `dist/compiler.wasm` and `dist/wat-disassembler.wasm` exist and match
 * the content hash of `bootstrap/compiler.wasm` + `bootstrap/*.edict.json`.
 * Skips rebuilding when cached outputs already match (unless `force: true`).
 */
export function ensureCompilerWasmArtifacts(
    rootDir: string = process.cwd(),
    options: EnsureCompilerWasmOptions = {},
): CompilerWasmArtifactsResult {
    const seedPath = resolve(rootDir, "bootstrap/compiler.wasm");
    const compilerSrcPath = resolve(rootDir, "bootstrap/compiler.edict.json");
    const watSrcPath = resolve(rootDir, "bootstrap/wat-disassembler.edict.json");
    const compilerOutPath = resolve(rootDir, "dist/compiler.wasm");
    const watOutPath = resolve(rootDir, "dist/wat-disassembler.wasm");
    const stampPath = resolve(rootDir, "dist/.compiler-wasm.sha256");
    const force = Boolean(options.force);
    const quiet = Boolean(options.quiet);

    const seedBytes = readFileSync(seedPath);
    const compilerAstJson = readFileSync(compilerSrcPath, "utf8");
    const watAstJson = readFileSync(watSrcPath, "utf8");

    const inputsHash = computeInputsHash(seedBytes, compilerAstJson, watAstJson);
    if (!force && existsSync(compilerOutPath) && existsSync(watOutPath) && existsSync(stampPath)) {
        try {
            const cached = JSON.parse(readFileSync(stampPath, "utf8")) as {
                inputsHash?: string;
                compilerHash?: string;
                watHash?: string;
            };
            if (cached.inputsHash === inputsHash) {
                const compilerBytes = readFileSync(compilerOutPath);
                const watBytes = readFileSync(watOutPath);
                const compilerHash = sha256Hex(compilerBytes);
                const watHash = sha256Hex(watBytes);
                if (cached.compilerHash === compilerHash && cached.watHash === watHash) {
                    if (!quiet) {
                        console.log(
                            `✓ dist/compiler.wasm: ${compilerBytes.length} bytes, dist/wat-disassembler.wasm: ${watBytes.length} bytes (cached Stage 1 === Stage 2 fixed point)`,
                        );
                    }
                    return {
                        compilerPath: compilerOutPath,
                        watPath: watOutPath,
                        compilerBytes: compilerBytes.length,
                        watBytes: watBytes.length,
                        compilerHash,
                        watHash,
                        cached: true,
                    };
                }
            }
        } catch {
            // Cache corrupt or unreadable: rebuild below
        }
    }

    // 1. Seed -> Stage 1 -> Stage 2 bit-for-bit fixed point
    const seedMod = new WebAssembly.Module(seedBytes);
    const stage1 = runStageSync(seedMod, compilerAstJson, "main");
    const mod1 = new WebAssembly.Module(stage1);
    const stage2 = runStageSync(mod1, compilerAstJson, "main");

    if (Buffer.compare(stage1, stage2) !== 0) {
        throw new Error(
            `Bootstrap fixed-point failed: Stage 1 (${stage1.length}B) !== Stage 2 (${stage2.length}B)`,
        );
    }

    mkdirSync(dirname(compilerOutPath), { recursive: true });
    writeFileAtomic(compilerOutPath, stage2);

    // 2. Stage 2 -> dist/wat-disassembler.wasm (0-import pure-Edict WAT disassembler)
    const mod2 = new WebAssembly.Module(stage2);
    const watWasm = runStageSync(mod2, watAstJson, "main");
    const watMod = new WebAssembly.Module(watWasm);
    const watImports = WebAssembly.Module.imports(watMod);
    if (watImports.length !== 0) {
        throw new Error(
            `Expected 0 host imports in dist/wat-disassembler.wasm, got ${watImports.length}`,
        );
    }
    writeFileAtomic(watOutPath, watWasm);

    const compilerHash = sha256Hex(stage2);
    const watHash = sha256Hex(watWasm);
    writeFileAtomic(stampPath, JSON.stringify({ inputsHash, compilerHash, watHash }) + "\n");

    if (!quiet) {
        console.log(
            `✓ dist/compiler.wasm: ${stage2.length} bytes (pure self-hosted Stage 1 === Stage 2 fixed point, sha256=${compilerHash.slice(0, 16)}…)`,
        );
        console.log(
            `✓ dist/wat-disassembler.wasm: ${watWasm.length} bytes (0 host imports, pure-Edict Stage 2)`,
        );
    }

    return {
        compilerPath: compilerOutPath,
        watPath: watOutPath,
        compilerBytes: stage2.length,
        watBytes: watWasm.length,
        compilerHash,
        watHash,
        cached: false,
    };
}

const invokedDirectly =
    typeof process.argv[1] === "string" &&
    resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    try {
        const force = process.argv.includes("--force") || Boolean(process.env.CI);
        ensureCompilerWasmArtifacts(process.cwd(), { force });
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
}

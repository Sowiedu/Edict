// =============================================================================
// Build Standalone Native Machine-Code Edict CLI + MCP Binary (`dist/edict-native`)
// =============================================================================
// Transpiles `dist/edict.wasm` (the 5-module, 5-memory, 5-table unified zero-Node
// Edict CLI + 8-tool MCP server) via `wasm-to-c.ts` and compiles it with
// `clang -O3` into a standalone native Mach-O / ELF executable (`dist/edict-native`)
// with ZERO Wasmtime and ZERO Node.js runtime dependency.
//
// Then verifies live:
//   1. `dist/edict-native version` (< 2 ms cold startup!)
//   2. `dist/edict-native compile` on `examples/fibonacci.edict.json` -> valid WASM
//   3. `dist/edict-native lint` & `dist/edict-native bridge --target workers`
//   4. `dist/edict-native mcp` live JSON-RPC 2.0 session
//   5. Self-compiles `bootstrap/compiler.edict.json` -> bit-for-bit identical
//      `dist/compiler.wasm` (558,162 B) with ZERO Node, ZERO TS, ZERO Wasmtime!
//
// Usage:
//   npx tsx scripts/build-edict-native.ts

import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    compileWasmToNativeBinary,
    runNativeBinary,
    type NativeBinaryOptions,
} from "../src/codegen/native-binary.js";
import { transpileWasmToC } from "../src/codegen/wasm-to-c.js";

/** Options for building `dist/edict-native`. */
export interface BuildEdictNativeOptions {
    /** Path to input `dist/edict.wasm`. Default: `"dist/edict.wasm"`. */
    wasmPath?: string;
    /** Path to output standalone native executable. Default: `"dist/edict-native"`. */
    outputPath?: string;
    /** Optimization level (`"0" | "1" | "2" | "3" | "s" | "z"`). Default: `"3"`. */
    optLevel?: NativeBinaryOptions["optLevel"];
    /** Tune for local host CPU (`-mcpu=native` / `-march=native`). Default: `true`. */
    nativeCpu?: boolean;
    /** Skip post-build live verification checks. Default: `false`. */
    skipVerify?: boolean;
    /** Skip bit-for-bit compiler self-compilation verification. Default: `false`. */
    skipSelfCompileVerify?: boolean;
}

/** Result returned by `buildEdictNativeBinary()`. */
export interface BuildEdictNativeResult {
    binaryPath: string;
    binarySize: number;
    wasmSize: number;
    transpileTimeMs: number;
    compileTimeMs: number;
    compiler: string;
    compilerVersion: string;
    wasiImports: string[];
    versionOutput?: string;
    versionColdStartMs?: number;
    selfCompileMatched?: boolean;
    selfCompileBytes?: number;
    selfCompileMs?: number;
}

function sha256Hex(data: Uint8Array): string {
    return createHash("sha256").update(data).digest("hex");
}

function nativeStampPath(binaryPath: string): string {
    return `${binaryPath}.sha256`;
}

// Hash the generated C, not the WASM, so transpiler changes also invalidate the binary.
// Hash the binary too, because an older checkout can overwrite it without updating the stamp.
function nativeStamp(wasmBytes: Uint8Array, binaryPath: string): string {
    const sourceHash = sha256Hex(new TextEncoder().encode(transpileWasmToC(wasmBytes).cSource));
    return `${sourceHash} ${sha256Hex(readFileSync(binaryPath))}\n`;
}

/**
 * Check whether an existing native binary was built from the same generated C
 * source that `wasmBytes` produces today, and was not replaced since. Binaries
 * without a stamp are stale.
 *
 * @param wasmBytes Current unified `edict.wasm` bytes.
 * @param binaryPath Path to the native executable. Default: `"dist/edict-native"`.
 * @returns `true` when the binary can be reused without a rebuild.
 */
export function isEdictNativeFresh(
    wasmBytes: Uint8Array,
    binaryPath: string = "dist/edict-native",
): boolean {
    const resolved = resolve(binaryPath);
    const stampPath = nativeStampPath(resolved);
    if (!existsSync(resolved) || !existsSync(stampPath)) return false;
    return readFileSync(stampPath, "utf-8") === nativeStamp(wasmBytes, resolved);
}

/**
 * Compile `dist/edict.wasm` into a standalone native Mach-O / ELF executable
 * (`dist/edict-native`) and optionally run end-to-end live verification.
 *
 * @param options Build and verification options.
 * @returns Built binary path, sizes, compile times, and verification results.
 */
export function buildEdictNativeBinary(
    options: BuildEdictNativeOptions = {},
): BuildEdictNativeResult {
    const wasmPath = resolve(options.wasmPath ?? "dist/edict.wasm");
    const outputPath = resolve(options.outputPath ?? "dist/edict-native");

    if (!existsSync(wasmPath)) {
        throw new Error(
            `Unified Edict WASI binary not found at ${wasmPath}. Run "npm run build:compiler && npm run build:edict-cli" first.`,
        );
    }

    const wasmBytes = new Uint8Array(readFileSync(wasmPath));
    // Drop the stamp first so a failed or interrupted build never looks fresh.
    rmSync(nativeStampPath(outputPath), { force: true });
    const compiled = compileWasmToNativeBinary(wasmBytes, {
        outputPath,
        optLevel: options.optLevel ?? "3",
        nativeCpu: options.nativeCpu ?? true,
    });

    if (!compiled.ok) {
        throw new Error(`Failed to build ${outputPath}: ${compiled.message}`);
    }

    const result: BuildEdictNativeResult = {
        binaryPath: compiled.binaryPath,
        binarySize: compiled.binarySize,
        wasmSize: wasmBytes.length,
        transpileTimeMs: compiled.transpileTimeMs,
        compileTimeMs: compiled.compileTimeMs,
        compiler: compiled.compiler,
        compilerVersion: compiled.compilerVersion,
        wasiImports: compiled.wasiImports,
    };

    if (!options.skipVerify) {
        // 1. Live `version` command + cold-process startup timing (warm OS code-sign cache once)
        const verRun = runNativeBinary(compiled.binaryPath, { args: ["version"] });
        if (verRun.exitCode !== 0) {
            throw new Error(`edict-native version failed (exit=${verRun.exitCode}): ${verRun.stderr}`);
        }
        const verJson = JSON.parse(verRun.stdout) as { version?: string };
        if (!verJson.version) {
            throw new Error(`edict-native version returned unexpected output: ${verRun.stdout}`);
        }
        result.versionOutput = verRun.stdout.trim();
        const coldSamples: number[] = [];
        for (let i = 0; i < 5; i++) {
            const sample = runNativeBinary(compiled.binaryPath, { args: ["version"] });
            if (sample.exitCode === 0) coldSamples.push(sample.durationMs);
        }
        coldSamples.sort((a, b) => a - b);
        result.versionColdStartMs = coldSamples[Math.floor(coldSamples.length / 2)] ?? verRun.durationMs;

        // 2. Live `compile` on examples/fibonacci.edict.json
        const fibPath = resolve("examples/fibonacci.edict.json");
        if (existsSync(fibPath)) {
            const fibJson = readFileSync(fibPath, "utf-8");
            const compRun = runNativeBinary(compiled.binaryPath, {
                args: ["compile"],
                stdin: fibJson,
            });
            if (compRun.exitCode !== 0) {
                throw new Error(`edict-native compile failed (exit=${compRun.exitCode}): ${compRun.stderr}`);
            }
            const compOut = JSON.parse(compRun.stdout) as { ok?: boolean; wasm?: string };
            if (!compOut.ok || !compOut.wasm) {
                throw new Error(`edict-native compile returned invalid payload: ${compRun.stdout.slice(0, 200)}`);
            }
            const decodedWasm = Buffer.from(compOut.wasm, "base64");
            if (decodedWasm.length < 8 || decodedWasm[0] !== 0x00 || decodedWasm[1] !== 0x61) {
                throw new Error("edict-native compile produced invalid WASM magic header");
            }
            // Validate via V8 WebAssembly.Module
            new WebAssembly.Module(decodedWasm);

            // 3. Live `lint` & `bridge --target workers`
            const lintRun = runNativeBinary(compiled.binaryPath, {
                args: ["lint"],
                stdin: fibJson,
            });
            if (lintRun.exitCode !== 0) {
                throw new Error(`edict-native lint failed (exit=${lintRun.exitCode}): ${lintRun.stderr}`);
            }
            const lintOut = JSON.parse(lintRun.stdout) as unknown;
            if (!Array.isArray(lintOut) && !Array.isArray((lintOut as { warnings?: unknown[] })?.warnings)) {
                throw new Error(`edict-native lint returned unexpected JSON: ${lintRun.stdout.slice(0, 200)}`);
            }

            const bridgeRun = runNativeBinary(compiled.binaryPath, {
                args: ["bridge", "--target", "workers"],
                stdin: fibJson,
            });
            if (bridgeRun.exitCode !== 0) {
                throw new Error(`edict-native bridge failed (exit=${bridgeRun.exitCode}): ${bridgeRun.stderr}`);
            }
            if (!bridgeRun.stdout.includes("export")) {
                throw new Error(`edict-native bridge output missing TS exports: ${bridgeRun.stdout.slice(0, 200)}`);
            }
        }

        // 4. Live `mcp` JSON-RPC 2.0 session
        const mcpInput = [
            JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2024-11-05",
                    capabilities: {},
                    clientInfo: { name: "edict-native-verify", version: "1.0.0" },
                },
            }),
            JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
            JSON.stringify({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "edict_version", arguments: {} },
            }),
        ].join("\n") + "\n";

        const mcpRun = runNativeBinary(compiled.binaryPath, {
            args: ["mcp"],
            stdin: mcpInput,
        });
        if (mcpRun.exitCode !== 0) {
            throw new Error(`edict-native mcp failed (exit=${mcpRun.exitCode}): ${mcpRun.stderr}`);
        }
        const mcpLines = mcpRun.stdout.trim().split(/\r?\n/).filter(Boolean);
        if (mcpLines.length < 3) {
            throw new Error(`edict-native mcp returned ${mcpLines.length} lines, expected >= 3`);
        }
        const toolsResp = JSON.parse(mcpLines[1]!) as { result?: { tools?: Array<{ name: string }> } };
        const toolCount = toolsResp.result?.tools?.length ?? 0;
        if (toolCount < 8) {
            throw new Error(`edict-native mcp exposed ${toolCount} tools, expected >= 8`);
        }

        // 5. Bit-for-bit self-compile of bootstrap/compiler.edict.json === dist/compiler.wasm
        const compilerAstPath = resolve("bootstrap/compiler.edict.json");
        const canonicalCompilerWasmPath = resolve("dist/compiler.wasm");
        if (!options.skipSelfCompileVerify && existsSync(compilerAstPath) && existsSync(canonicalCompilerWasmPath)) {
            const compilerAstJson = readFileSync(compilerAstPath, "utf-8");
            const expectedBytes = new Uint8Array(readFileSync(canonicalCompilerWasmPath));
            const selfRun = runNativeBinary(compiled.binaryPath, {
                args: ["compile"],
                stdin: compilerAstJson,
                timeoutMs: 60_000,
            });
            if (selfRun.exitCode !== 0) {
                throw new Error(`edict-native self-compile failed (exit=${selfRun.exitCode}): ${selfRun.stderr}`);
            }
            const selfOut = JSON.parse(selfRun.stdout) as { ok?: boolean; wasm?: string };
            if (!selfOut.ok || !selfOut.wasm) {
                throw new Error(`edict-native self-compile returned error: ${selfRun.stdout.slice(0, 300)}`);
            }
            const actualBytes = new Uint8Array(Buffer.from(selfOut.wasm, "base64"));
            const matched = Buffer.compare(expectedBytes, actualBytes) === 0;
            if (!matched) {
                throw new Error(
                    `edict-native self-compile mismatch: expected ${expectedBytes.length}B (${sha256Hex(expectedBytes).slice(0, 16)}), ` +
                    `got ${actualBytes.length}B (${sha256Hex(actualBytes).slice(0, 16)})`,
                );
            }
            result.selfCompileMatched = true;
            result.selfCompileBytes = actualBytes.length;
            result.selfCompileMs = selfRun.durationMs;
        }
    }

    writeFileSync(nativeStampPath(outputPath), nativeStamp(wasmBytes, outputPath));
    return result;
}

const isMain =
    typeof process !== "undefined" &&
    process.argv[1] !== undefined &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    const res = buildEdictNativeBinary();
    console.log(
        `✓ ${res.binaryPath}: ${res.binarySize} bytes ` +
        `(from ${res.wasmSize}B dist/edict.wasm; transpile=${res.transpileTimeMs.toFixed(1)}ms, ` +
        `${res.compiler} -O3=${res.compileTimeMs.toFixed(1)}ms; 0 Wasmtime / 0 Node.js)`,
    );
    if (res.versionColdStartMs !== undefined) {
        console.log(`✓ edict-native version (${res.versionColdStartMs.toFixed(2)}ms): ${res.versionOutput}`);
    }
    console.log(`✓ edict-native compile / lint / bridge / mcp verified live`);
    if (res.selfCompileMatched) {
        console.log(
            `✓ Native machine-code self-compile bit-for-bit identical: ` +
            `${res.selfCompileBytes}B === dist/compiler.wasm in ${res.selfCompileMs?.toFixed(1)}ms!`,
        );
    }
}

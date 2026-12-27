// =============================================================================
// Standalone Native Machine Code Compiler (WASM 2.0 -> C11 -> LLVM/Clang)
// =============================================================================
// Compiles any Edict module or core WebAssembly 2.0 binary into a standalone
// native Mach-O / ELF executable via `transpileWasmToC()` + system Clang/CC
// (`-O3`), delivering ~1 ms cold startup, native NEON/SSE/AVX vectorization,
// and ZERO Wasmtime / ZERO Node.js runtime dependency.

import { spawnSync } from "node:child_process";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { EdictModule } from "../ast/nodes.js";
import { type StructuredError, wasmValidationError } from "../errors/structured-errors.js";
import { compileToWasi, type WasiCompileOptions } from "./wasi-target.js";
import {
    transpileWasmToC,
    type WasmToCOptions,
    type WasmToCStats,
} from "./wasm-to-c.js";

// =============================================================================
// Public Types
// =============================================================================

/** Detected native C11 compiler toolchain metadata from `detectNativeToolchain()`. */
export interface NativeToolchainInfo {
    /** Whether a working C11 compiler was found on PATH or at `compilerBin`. */
    available: boolean;
    /** Resolved compiler executable name or path (e.g. `"clang"`). */
    compiler: string;
    /** First line of `<compiler> --version` output. */
    version: string;
    /** Optional target triple reported by the compiler (e.g. `"arm64-apple-darwin27.2.0"`). */
    target?: string;
    /** True when the detected compiler is Clang / Apple Clang. */
    isClang: boolean;
}

/** Options for compiling WASM or an Edict module into a standalone native binary. */
export interface NativeBinaryOptions extends WasmToCOptions {
    /** C compiler optimization level. Default: `"3"`. */
    optLevel?: "0" | "1" | "2" | "3" | "s" | "z";
    /** Enable host CPU tuning (`-mcpu=native` on ARM64 Clang, `-march=native` otherwise). Default: `false`. */
    nativeCpu?: boolean;
    /** Enable `-ffast-math` floating-point optimizations. Default: `false`. */
    fastMath?: boolean;
    /** Enable link-time optimization (`-flto`). Default: `false`. */
    lto?: boolean;
    /** Optional cross-compilation target triple passed via `--target=<triple>`. */
    target?: string;
    /** Optional output path for the compiled executable. Uses a temp file when omitted. */
    outputPath?: string;
    /** Include the generated C11 source text in the result. Default: `false`. */
    emitC?: boolean;
    /** Override path or name of the C compiler binary (default: auto-detect `clang`/`cc`/`gcc`). */
    compilerBin?: string;
    /** Optional WASI compilation options forwarded to `compileToWasi()`. */
    wasiOptions?: WasiCompileOptions;
}

/** Successful result returned by `compileWasmToNativeBinary()` and `compileToNativeBinary()`. */
export interface NativeBinarySuccess {
    ok: true;
    /** Absolute path to the standalone native executable. */
    binaryPath: string;
    /** Size of the compiled native executable in bytes. */
    binarySize: number;
    /** Generated C11 source code (present when `emitC: true`). */
    cSource?: string;
    /** Wall-clock milliseconds spent in C compilation + linking. */
    compileTimeMs: number;
    /** Wall-clock milliseconds spent transpiling WASM to C11. */
    transpileTimeMs: number;
    /** C compiler executable used. */
    compiler: string;
    /** Compiler version string. */
    compilerVersion: string;
    /** Sorted list of `wasi_snapshot_preview1` syscalls lowered to POSIX. */
    wasiImports: string[];
    /** Parsed WASM module statistics. */
    stats: WasmToCStats;
    /** Intermediate standalone WASI `.wasm` bytes (populated by `compileToNativeBinary()`). */
    wasm?: Uint8Array;
}

/** Failure result returned by `compileWasmToNativeBinary()` and `compileToNativeBinary()`. */
export interface NativeBinaryFailure {
    ok: false;
    /** Structured failure category. */
    error: "compile_failed" | "transpile_failed" | "toolchain_not_found" | "cc_failed";
    /** Diagnostic detail from transpilation or the C compiler. */
    message: string;
    /** Structured compiler errors. */
    errors: StructuredError[];
}

/** Result of `compileWasmToNativeBinary()` or `compileToNativeBinary()`. */
export type NativeBinaryResult = NativeBinarySuccess | NativeBinaryFailure;

/** Options for executing a standalone native binary via `runNativeBinary()`. */
export interface RunNativeBinaryOptions {
    /** CLI arguments passed directly to the native binary (`argv[1..]`). */
    args?: string[];
    /** Environment variables merged onto (or replacing) the process environment. */
    env?: Record<string, string>;
    /** Standard input payload piped to the native binary. */
    stdin?: string | Uint8Array;
    /** Working directory for execution. */
    cwd?: string;
    /** Execution timeout in milliseconds. Default: `30_000`. */
    timeoutMs?: number;
}

/** Result of executing a standalone native binary via `runNativeBinary()`. */
export interface RunNativeBinaryResult {
    /** Process exit status code (`0` = success). */
    exitCode: number;
    /** Captured UTF-8 standard output. */
    stdout: string;
    /** Captured UTF-8 standard error. */
    stderr: string;
    /** Wall-clock execution time in milliseconds. */
    durationMs: number;
    /** Optional error category when spawning failed or timed out. */
    error?: "execution_timeout" | "spawn_error";
}

// =============================================================================
// Toolchain Detection
// =============================================================================

/**
 * Detect an available native C11 compiler (`clang`, `cc`, or `gcc`) along with
 * its version string and target triple.
 *
 * @param compilerBin Optional explicit compiler binary path to check first.
 * @returns Detected native toolchain metadata.
 */
export function detectNativeToolchain(compilerBin?: string): NativeToolchainInfo {
    const candidates = compilerBin ? [compilerBin] : ["clang", "cc", "gcc"];
    for (const bin of candidates) {
        const res = spawnSync(bin, ["--version"], {
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 5_000,
        });
        if (res.error || res.status !== 0) continue;
        const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
        const lines = combined.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const version = lines[0] ?? bin;
        const targetLine = lines.find(l => l.toLowerCase().startsWith("target:"));
        const target = targetLine ? targetLine.replace(/^target:\s*/i, "").trim() : undefined;
        const isClang = /clang/i.test(combined);
        return {
            available: true,
            compiler: bin,
            version,
            ...(target ? { target } : {}),
            isClang,
        };
    }
    return {
        available: false,
        compiler: compilerBin ?? "clang",
        version: "",
        isClang: false,
    };
}

// =============================================================================
// WASM -> Standalone Native Binary Compilation
// =============================================================================

/**
 * Transpile a core WebAssembly 2.0 binary to C11 and compile it with the system
 * Clang/CC toolchain into a standalone native executable with zero Wasmtime or
 * Node.js runtime dependency.
 *
 * @param wasm Core WebAssembly binary bytes.
 * @param options Native compilation and transpilation options.
 * @returns Compilation result with native binary path, size, and timing metrics.
 */
export function compileWasmToNativeBinary(
    wasm: Uint8Array,
    options: NativeBinaryOptions = {},
): NativeBinaryResult {
    const toolchain = detectNativeToolchain(options.compilerBin);
    if (!toolchain.available) {
        const msg = `Native C compiler not found (tried ${options.compilerBin ?? "clang, cc, gcc"})`;
        return {
            ok: false,
            error: "toolchain_not_found",
            message: msg,
            errors: [wasmValidationError(msg)],
        };
    }

    const tTranspile0 = performance.now();
    let transpiled;
    try {
        transpiled = transpileWasmToC(wasm, options);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
            ok: false,
            error: "transpile_failed",
            message: msg,
            errors: [wasmValidationError(msg)],
        };
    }
    const transpileTimeMs = performance.now() - tTranspile0;

    const workDir = mkdtempSync(join(tmpdir(), "edict-native-"));
    const cPath = join(workDir, "module.c");
    let finalBinaryPath: string;
    let ownsWorkDir = false;

    if (options.outputPath) {
        finalBinaryPath = resolve(options.outputPath);
        mkdirSync(dirname(finalBinaryPath), { recursive: true });
    } else {
        finalBinaryPath = join(workDir, "edict_bin");
        ownsWorkDir = true;
    }

    try {
        writeFileSync(cPath, transpiled.cSource, "utf-8");

        const optLevel = options.optLevel ?? "3";
        const ccArgs: string[] = [
            "-std=c11",
            `-O${optLevel}`,
            "-Wall",
            "-Wno-unused-variable",
            "-Wno-unused-function",
            "-Wno-unused-label",
            "-Wno-unused-but-set-variable",
        ];

        if (options.nativeCpu) {
            const isArm64 =
                process.arch === "arm64" ||
                (toolchain.target !== undefined && /^(arm64|aarch64)/i.test(toolchain.target));
            if (toolchain.isClang && isArm64) {
                ccArgs.push("-mcpu=native");
            } else {
                ccArgs.push("-march=native");
            }
        }
        if (options.fastMath) {
            ccArgs.push("-ffast-math");
        }
        if (options.lto) {
            ccArgs.push("-flto");
        }
        if (options.target) {
            ccArgs.push(`--target=${options.target}`);
        }

        ccArgs.push(cPath, "-o", finalBinaryPath, "-lm");

        const tCc0 = performance.now();
        const ccRes = spawnSync(toolchain.compiler, ccArgs, {
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 180_000,
        });
        const compileTimeMs = performance.now() - tCc0;

        if (ccRes.error || ccRes.status !== 0) {
            const detail = ccRes.error
                ? ccRes.error.message
                : `${ccRes.stderr ?? ""}\n${ccRes.stdout ?? ""}`.trim();
            const msg = `${toolchain.compiler} failed (exit=${ccRes.status ?? -1}): ${detail}`;
            return {
                ok: false,
                error: "cc_failed",
                message: msg,
                errors: [wasmValidationError(msg)],
            };
        }

        try {
            chmodSync(finalBinaryPath, 0o755);
        } catch {
            // ignore chmod failure on platforms without POSIX mode bits
        }

        const binarySize = statSync(finalBinaryPath).size;
        return {
            ok: true,
            binaryPath: finalBinaryPath,
            binarySize,
            ...(options.emitC ? { cSource: transpiled.cSource } : {}),
            compileTimeMs,
            transpileTimeMs,
            compiler: toolchain.compiler,
            compilerVersion: toolchain.version,
            wasiImports: transpiled.wasiImports,
            stats: transpiled.stats,
        };
    } finally {
        if (!ownsWorkDir) {
            rmSync(workDir, { recursive: true, force: true });
        } else {
            // Remove intermediate .c file while preserving the compiled binary in workDir
            rmSync(cPath, { force: true });
        }
    }
}

/**
 * Compile an Edict AST module end-to-end into a standalone native Mach-O / ELF
 * machine-code executable via Stage 2 `compileToWasi()` -> `transpileWasmToC()`
 * -> system Clang/CC (`-O3`).
 *
 * @param module Validated Edict module AST.
 * @param options Native binary and WASI compilation options.
 * @returns Compilation result with native binary path, size, and timing metrics.
 */
export function compileToNativeBinary(
    module: EdictModule,
    options: NativeBinaryOptions = {},
): NativeBinaryResult {
    const wasiRes = compileToWasi(module, options.wasiOptions);
    if (!wasiRes.ok) {
        const msg = `compileToWasi failed with ${wasiRes.errors.length} error(s)`;
        return {
            ok: false,
            error: "compile_failed",
            message: msg,
            errors: wasiRes.errors,
        };
    }

    const nativeRes = compileWasmToNativeBinary(wasiRes.wasm, options);
    if (!nativeRes.ok) {
        return nativeRes;
    }

    return {
        ...nativeRes,
        wasm: wasiRes.wasm,
    };
}

// =============================================================================
// Direct Native Binary Execution (Zero Wasmtime / Zero Node.js Runtime)
// =============================================================================

/**
 * Execute a compiled standalone native executable directly as an OS process
 * without Wasmtime or Node.js.
 *
 * @param binaryPath Path to the compiled native executable.
 * @param options Execution arguments, environment, stdin, cwd, and timeout.
 * @returns Exit code, captured stdout/stderr, and wall-clock duration.
 */
export function runNativeBinary(
    binaryPath: string,
    options: RunNativeBinaryOptions = {},
): RunNativeBinaryResult {
    const args = options.args ?? [];
    const timeoutMs = options.timeoutMs ?? 30_000;
    const env = options.env ? { ...process.env, ...options.env } : process.env;

    const t0 = performance.now();
    const res = spawnSync(binaryPath, args, {
        input: options.stdin,
        cwd: options.cwd,
        env,
        encoding: "utf-8",
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
    });
    const durationMs = performance.now() - t0;

    if (res.error) {
        const code = (res.error as NodeJS.ErrnoException).code;
        return {
            exitCode: res.status ?? -1,
            stdout: res.stdout ?? "",
            stderr: res.stderr || res.error.message,
            durationMs,
            error: code === "ETIMEDOUT" ? "execution_timeout" : "spawn_error",
        };
    }

    return {
        exitCode: res.status ?? (res.signal ? 128 : 0),
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        durationMs,
    };
}

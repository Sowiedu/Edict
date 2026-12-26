// =============================================================================
// WASI Preview 1 Codegen Target, WASI P2 Component Packaging & Cranelift AOT
// =============================================================================
// Compiles Edict AST modules via Stage 2 `compileWithSelfHosted()` and
// statically links pure-WASM `wasi_snapshot_preview1` adapters via
// `wasi-wasm-linker.ts` into standalone WASI Preview 1 core WebAssembly
// binaries with ZERO JS/host imports, validates/packages WASI Preview 2
// components via `wasm-tools`, compiles to Cranelift native AOT machine code
// (`.cwasm`) via `wasmtime compile`, and executes WASI/AOT binaries directly
// via `wasmtime run`.

import { execFileSync, spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import * as binaryen from "./wasm-encoder.js";
import type { EdictModule, FunctionDef } from "../ast/nodes.js";
import { isBuiltin } from "../builtins/builtin-meta.js";
import { typeCheck, type TypedModuleInfo } from "../checker/check.js";
import { type StructuredError, wasmValidationError } from "../errors/structured-errors.js";
import { compileWithSelfHosted, normalizeMaxMemoryPages } from "./self-hosted-compiler.js";
import { buildAbiManifest, type AbiManifest } from "./ts-bridge.js";
import { disassembleWasmToWat } from "./wasm-disassembler.js";
import {
    StaticStringPool,
    inspectUserWasm,
    linkWasiAdapter,
    type WasmFuncSignature,
} from "./wasi-wasm-linker.js";

/** Magic header identifying Edict dynamic heap arrays (`"EDAR"`). */
const ARRAY_MAGIC = 0x45444152;

// =============================================================================
// Public Types
// =============================================================================

/** Options for compiling an Edict module to a standalone WASI Preview 1 binary. */
export interface WasiCompileOptions {
    /** Maximum WASM memory pages (64 KiB each). Default: 4096 (256 MiB). */
    maxMemoryPages?: number;
    /** Emit WAT text alongside the WASM binary. Default: false. */
    emitWat?: boolean;
    /** Optional precomputed type-checker side-table from `check()` or `typeCheck()`. */
    typeInfo?: TypedModuleInfo;
    /** AST node IDs statically proven safe for bounds-check elimination. */
    provenSafeNodes?: ReadonlySet<string>;
    /** Export `main` and `export: true` user functions alongside `_start` and `memory`. Default: true. */
    preserveExports?: boolean;
    /** Verify emitted WASM binary imports only `wasi_snapshot_preview1`. Default: true. */
    validateImports?: boolean;
}

/** Successful result from `compileToWasi()`. */
export interface WasiCompileSuccess {
    ok: true;
    /** Standalone WASI Preview 1 core WebAssembly binary bytes. */
    wasm: Uint8Array;
    /** Sorted list of `wasi_snapshot_preview1` syscall names imported by this module. */
    wasiImports: string[];
    /** Deterministic ABI manifest for the module's exported functions. */
    abiManifest: AbiManifest;
    /** Optional WAT disassembly when `emitWat: true`. */
    wat?: string;
}

/** Failure result from `compileToWasi()`. */
export interface WasiCompileFailure {
    ok: false;
    /** Structured compiler/validation errors. */
    errors: StructuredError[];
}

/** Result of `compileToWasi()`. */
export type WasiCompileResult = WasiCompileSuccess | WasiCompileFailure;

/** Options for Cranelift AOT native compilation via `wasmtime compile`. */
export interface NativeAotOptions extends WasiCompileOptions {
    /** Cranelift optimization level (`0`, `1`, `2`, `s`). Default: `"2"`. */
    optLevel?: "0" | "1" | "2" | "s";
    /** Optional cross-compilation target triple (e.g. `"x86_64-unknown-linux"`). */
    target?: string;
    /** Optional file path to write the precompiled `.cwasm` artifact. */
    outputPath?: string;
    /** Optional file path to emit an executable (`chmod +x`) native launcher invoking the `.cwasm`. */
    executablePath?: string;
    /** Override path to the `wasmtime` CLI binary. Default: `"wasmtime"`. */
    wasmtimeBin?: string;
}

/** Successful result from `compileToNativeAot()`. */
export interface NativeAotSuccess {
    ok: true;
    /** Precompiled Cranelift AOT machine-code artifact (`.cwasm` bytes). */
    cwasm: Uint8Array;
    /** Intermediate standalone WASI Preview 1 `.wasm` bytes. */
    wasm: Uint8Array;
    /** Sorted list of `wasi_snapshot_preview1` syscalls imported by the binary. */
    wasiImports: string[];
    /** Path where `.cwasm` was written, if requested. */
    outputPath?: string;
    /** Path where the executable launcher was written, if requested. */
    executablePath?: string;
    /** Wall-clock milliseconds spent in `wasmtime compile`. */
    compileDurationMs: number;
    /** Detected `wasmtime --version` string, if available. */
    wasmtimeVersion?: string;
}

/** Failure result from `compileToNativeAot()`. */
export interface NativeAotFailure {
    ok: false;
    /** Structured failure category. */
    error: "compile_failed" | "wasmtime_not_found" | "aot_compile_failed";
    /** Diagnostic detail from compilation or `wasmtime compile`. */
    message: string;
    /** Underlying Edict structured errors when `error === "compile_failed"`. */
    errors?: StructuredError[];
}

/** Result of `compileToNativeAot()`. */
export type NativeAotResult = NativeAotSuccess | NativeAotFailure;

/** Options for WASI validation and WASI Preview 2 component packaging via `wasm-tools`. */
export interface WasiComponentOptions {
    /** Path to a WASI Preview 1 -> Preview 2 adapter module (e.g. `wasi_snapshot_preview1.command.wasm`). */
    adapterPath?: string;
    /** Optional path to write the validated/packaged `.wasm` file. */
    outputPath?: string;
    /** Override path to the `wasm-tools` CLI binary. Default: `"wasm-tools"`. */
    wasmToolsBin?: string;
    /** Pass `--realloc-via-memory-grow` to `wasm-tools component new`. Default: true. */
    reallocViaMemoryGrow?: boolean;
}

/** Successful result from `packageWasiComponent()`. */
export interface WasiComponentSuccess {
    ok: true;
    /** `"component"` when wrapped with a WASI P2 adapter, or `"core"` when validated as a core WASI P1 module. */
    format: "component" | "core";
    /** Validated core WASI or WASI Preview 2 component bytes. */
    bytes: Uint8Array;
    /** Always `true` after `wasm-tools validate` succeeds. */
    validated: true;
    /** Output path written to disk, if requested. */
    outputPath?: string;
}

/** Failure result from `packageWasiComponent()`. */
export interface WasiComponentFailure {
    ok: false;
    /** Structured failure category. */
    error: "wasm_tools_not_found" | "validation_failed" | "component_wrap_failed";
    /** Diagnostic detail from `wasm-tools`. */
    message: string;
}

/** Result of `packageWasiComponent()`. */
export type WasiComponentResult = WasiComponentSuccess | WasiComponentFailure;

/** Preopened directory mapping for `runWasi()`. */
export interface WasiDirMount {
    /** Host directory path to expose to the guest. */
    host: string;
    /** Optional guest path inside WASI (default: same as host path). */
    guest?: string;
}

/** Options for executing a WASI `.wasm` or precompiled `.cwasm` binary via `wasmtime run`. */
export interface RunWasiOptions {
    /** CLI arguments forwarded to the guest program. */
    args?: string[];
    /** Environment variables exposed to the guest via `--env KEY=VAL`. */
    env?: Record<string, string>;
    /** Preopened directories exposed to the guest via `--dir`. */
    dirs?: Array<string | WasiDirMount>;
    /** Standard input payload piped into the guest process. */
    stdin?: string | Uint8Array;
    /** Force `--allow-precompiled` mode. Auto-detected when omitted. */
    precompiled?: boolean;
    /** Execution timeout in milliseconds. Default: 30_000. */
    timeoutMs?: number;
    /** Override path to the `wasmtime` CLI binary. Default: `"wasmtime"`. */
    wasmtimeBin?: string;
}

/** Result of executing a WASI or AOT binary via `runWasi()`. */
export interface RunWasiResult {
    /** Process exit status code (0 = success). */
    exitCode: number;
    /** Captured UTF-8 standard output. */
    stdout: string;
    /** Captured UTF-8 standard error. */
    stderr: string;
    /** Total wall-clock execution duration in milliseconds. */
    durationMs: number;
    /** Optional error category when `wasmtime` could not be started or timed out. */
    error?: "wasmtime_not_found" | "execution_timeout" | "spawn_error";
}

// =============================================================================
// WASI Preview 1 Syscall Definitions & Static Layout
// =============================================================================

type WasiSyscallName =
    | "args_get"
    | "args_sizes_get"
    | "clock_time_get"
    | "environ_get"
    | "environ_sizes_get"
    | "fd_close"
    | "fd_filestat_get"
    | "fd_prestat_dir_name"
    | "fd_prestat_get"
    | "fd_read"
    | "fd_write"
    | "path_open"
    | "proc_exit"
    | "random_get";

interface WasiSyscallSig {
    internalName: string;
    params: binaryen.Type[];
    result: binaryen.Type;
}

const WASI_SYSCALL_SIGS: Record<WasiSyscallName, WasiSyscallSig> = {
    args_get: {
        internalName: "__wasi_args_get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    args_sizes_get: {
        internalName: "__wasi_args_sizes_get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    clock_time_get: {
        internalName: "__wasi_clock_time_get",
        params: [binaryen.i32, binaryen.i64, binaryen.i32],
        result: binaryen.i32,
    },
    environ_get: {
        internalName: "__wasi_environ_get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    environ_sizes_get: {
        internalName: "__wasi_environ_sizes_get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    fd_close: {
        internalName: "__wasi_fd_close",
        params: [binaryen.i32],
        result: binaryen.i32,
    },
    fd_filestat_get: {
        internalName: "__wasi_fd_filestat_get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    fd_prestat_dir_name: {
        internalName: "__wasi_fd_prestat_dir_name",
        params: [binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    fd_prestat_get: {
        internalName: "__wasi_fd_prestat_get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    fd_read: {
        internalName: "__wasi_fd_read",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    fd_write: {
        internalName: "__wasi_fd_write",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    path_open: {
        internalName: "__wasi_path_open",
        params: [
            binaryen.i32, // dirfd
            binaryen.i32, // dirflags
            binaryen.i32, // path ptr
            binaryen.i32, // path len
            binaryen.i32, // oflags
            binaryen.i64, // fs_rights_base
            binaryen.i64, // fs_rights_inheriting
            binaryen.i32, // fdflags
            binaryen.i32, // opened_fd ptr
        ],
        result: binaryen.i32,
    },
    proc_exit: {
        internalName: "__wasi_proc_exit",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    random_get: {
        internalName: "__wasi_random_get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
};

/** Host builtins supported in WASI Preview 1 target. */
const WASI_SUPPORTED_HOST_BUILTINS: ReadonlySet<string> = new Set([
    // WASI I/O builtins
    "stdout_write",
    "stderr_write",
    "stdin_read_all",
    "cli_args",
    "env_get",
    "clock_now_ms",
    "fs_read_file",
    "fs_write_file",
    "proc_exit",
    // Legacy stdio / OS builtins lowered to WASI
    "print",
    "println",
    "now",
    "env",
    "readFile",
    "writeFile",
    "exit",
    "randomInt",
    "randomFloat",
    "randomUuid",
    // Pure host-kind builtins lowered directly to inline WASM
    "toString",
    "string_repeat",
    "isSome",
    "isNone",
    "unwrap",
    "unwrapOr",
    "isOk",
    "isErr",
    "unwrapOk",
    "unwrapErr",
    "unwrapOkOr",
    "unwrapErrOr",
]);

/** Fixed scratch layout (128 bytes at `scratchBase`, 8-byte aligned). */
const SCRATCH_SIZE = 128;
const OFF_FILESTAT = 0;    // 64 bytes (0..63), size at +32
const OFF_IOV0_PTR = 64;   // 4 bytes
const OFF_IOV0_LEN = 68;   // 4 bytes
const OFF_IOV1_PTR = 72;   // 4 bytes
const OFF_IOV1_LEN = 76;   // 4 bytes
const OFF_NBYTES = 80;     // 4 bytes (nwritten / nread / argc / env_count / prestat.tag)
const OFF_SIZE2 = 84;      // 4 bytes (argv_buf_size / env_buf_size / prestat.pr_name_len)
const OFF_TIME64 = 88;     // 8 bytes (8-byte aligned clock_time_get output / opened_fd at +88)
const OFF_RAND = 96;       // 16 bytes (random_get output)
const OFF_NEWLINE = 112;   // 1 byte (0x0A)

interface WasiErrnoStrings {
    enoent: number;
    eacces: number;
    ebadf: number;
    eexist: number;
    eisdir: number;
    eperm: number;
    eio: number;
    generic: number;
    ok: number;
    empty: number;
}

// =============================================================================
// 1. Stage 2 + Static Linker WASI Preview 1 Codegen Target
// =============================================================================

/**
 * Compile a validated Edict module AST into a standalone WASI Preview 1
 * WebAssembly binary with zero JavaScript host imports using the Stage 2
 * self-hosted compiler (`dist/compiler.wasm`) and static WASI adapter linking.
 *
 * Exports `memory` and `_start` (WASI Preview 1 command entrypoint), and
 * optionally preserves `main` and `export: true` functions. All required
 * `wasi_snapshot_preview1` imports are tree-shaken to the minimal set used
 * by the module.
 *
 * @param module - Validated Edict module AST
 * @param options - Optional WASI compilation settings
 * @returns `{ ok: true, wasm, wasiImports, abiManifest }` or `{ ok: false, errors }`
 */
export function compileToWasi(
    module: EdictModule,
    options?: WasiCompileOptions,
): WasiCompileResult {
    const errors: StructuredError[] = [];
    const requestedMaxPages = normalizeMaxMemoryPages(options?.maxMemoryPages);
    const abiManifest = buildAbiManifest(module);

    try {
        // Reject non-WASI module-level external imports up front
        for (const imp of module.imports) {
            if (imp.module !== "wasi_snapshot_preview1") {
                const nonBuiltins = imp.names.filter(n => !isBuiltin(n));
                if (nonBuiltins.length > 0) {
                    errors.push(
                        wasmValidationError(
                            `WASI target cannot import non-WASI external module "${imp.module}": ${nonBuiltins.join(", ")}`,
                        ),
                    );
                    return { ok: false, errors };
                }
            }
        }

        // Compile Edict AST to clean Stage 2 core WASM (imports only `host.<name>`)
        const stage2Res = compileWithSelfHosted(module, {
            provenSafeNodes: options?.provenSafeNodes,
            maxMemoryPages: requestedMaxPages,
        });
        if (!stage2Res) {
            errors.push(
                wasmValidationError(
                    "Self-hosted Stage 2 compiler (dist/compiler.wasm) is not available",
                ),
            );
            return { ok: false, errors };
        }
        if (!stage2Res.ok) {
            return { ok: false, errors: stage2Res.errors };
        }

        // Inspect Stage 2 output for exact host imports, exports, and memory layout
        const userInfo = inspectUserWasm(stage2Res.wasm);

        if (userInfo.otherImports.length > 0) {
            const list = userInfo.otherImports.map(i => `${i.module}.${i.name}`).sort();
            errors.push(
                wasmValidationError(
                    `WASI target cannot link non-host external import(s): ${list.join(", ")}`,
                ),
            );
            return { ok: false, errors };
        }

        // Reject unsupported JS-only host builtins cleanly instead of emitting broken imports
        const usedHostBuiltins = new Set<string>(userInfo.hostImports);
        const unsupportedHostBuiltins = userInfo.hostImports
            .filter(name => !WASI_SUPPORTED_HOST_BUILTINS.has(name))
            .sort();
        if (unsupportedHostBuiltins.length > 0) {
            errors.push(
                wasmValidationError(
                    `WASI target does not support host-only builtin(s): ${unsupportedHostBuiltins.join(", ")}`,
                ),
            );
            return { ok: false, errors };
        }

        // Determine main function signature and whether `_start` forwards non-zero Int exit code
        const mainExport = userInfo.exportFuncs.get("main");
        const mainReturnsInt =
            mainExport !== undefined
            && mainExport.sig.results.length === 1
            && mainExport.sig.results[0] === binaryen.i32
            && doesMainReturnInt(module, options?.typeInfo);

        // Compute minimal tree-shaken set of wasi_snapshot_preview1 syscalls
        const neededSyscalls = computeNeededWasiSyscalls(usedHostBuiltins, mainReturnsInt);
        const sortedSyscalls = [...neededSyscalls].sort();

        // Build pure-WASM WASI Preview 1 adapter module placed after user's static data
        const { adapterWasm, newHeapStart } = buildWasiP1AdapterModule({
            usedBuiltins: usedHostBuiltins,
            sortedSyscalls,
            adapterStaticBase: userInfo.adapterStaticBase,
            mainSig: mainExport?.sig,
            mainReturnsInt,
        });

        // Compute user exports to preserve alongside `memory` and `_start`
        let preserveUserExports: Set<string> | undefined;
        if (options?.preserveExports !== false) {
            preserveUserExports = new Set<string>();
            for (const def of module.definitions) {
                if (def.kind === "fn" && (def.name === "main" || def.export === true)) {
                    preserveUserExports.add(def.name);
                }
            }
        }

        // Statically link Stage 2 user WASM + WASI Preview 1 adapter
        const wasm = linkWasiAdapter(stage2Res.wasm, adapterWasm, {
            newHeapStart,
            adapterExportsToPublish: ["_start"],
            preserveUserExports,
        });

        // Validate that emitted WASM binary has ZERO non-WASI imports
        if (options?.validateImports !== false) {
            const invalidImports = inspectNonWasiImports(wasm);
            if (invalidImports.length > 0) {
                errors.push(
                    wasmValidationError(
                        `Emitted WASI binary contains disallowed non-WASI imports: ${invalidImports.join(", ")}`,
                    ),
                );
                return { ok: false, errors };
            }
        }

        const wat = options?.emitWat ? disassembleWasmToWat(wasm) : undefined;

        return {
            ok: true,
            wasm,
            wasiImports: sortedSyscalls,
            abiManifest,
            ...(wat ? { wat } : {}),
        };
    } catch (e) {
        errors.push(wasmValidationError(e instanceof Error ? e.message : String(e)));
        return { ok: false, errors };
    }
}

// =============================================================================
// 2. Cranelift AOT Native Compilation (wasmtime compile)
// =============================================================================

/**
 * Compile an Edict module to a Cranelift AOT native machine-code artifact
 * (`.cwasm`) using `wasmtime compile -O opt-level=<level>`.
 *
 * Optionally writes the `.cwasm` file to `options.outputPath` and/or emits a
 * ready-to-run executable launcher (`chmod +x`) at `options.executablePath`.
 *
 * @param module - Validated Edict module AST
 * @param options - Optional AOT compilation and output path settings
 * @returns `{ ok: true, cwasm, wasm, wasiImports, compileDurationMs }` or structured failure
 */
export function compileToNativeAot(
    module: EdictModule,
    options?: NativeAotOptions,
): NativeAotResult {
    const wasiRes = compileToWasi(module, options);
    if (!wasiRes.ok) {
        return {
            ok: false,
            error: "compile_failed",
            message: "Failed to compile Edict module to WASI core WebAssembly",
            errors: wasiRes.errors,
        };
    }

    const wasmtimeBin = options?.wasmtimeBin ?? "wasmtime";
    const optLevel = options?.optLevel ?? "2";
    const tempDir = mkdtempSync(join(tmpdir(), "edict-aot-"));

    try {
        const wasmPath = join(tempDir, "module.wasm");
        const cwasmTmpPath = join(tempDir, "module.cwasm");
        writeFileSync(wasmPath, wasiRes.wasm);

        const cliArgs = ["compile", "-O", `opt-level=${optLevel}`];
        if (options?.target) {
            cliArgs.push("--target", options.target);
        }
        cliArgs.push("-o", cwasmTmpPath, wasmPath);

        const t0 = performance.now();
        try {
            execFileSync(wasmtimeBin, cliArgs, {
                encoding: "utf-8",
                stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (err: unknown) {
            const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
            if (e.code === "ENOENT") {
                return {
                    ok: false,
                    error: "wasmtime_not_found",
                    message: `wasmtime binary "${wasmtimeBin}" not found on PATH`,
                };
            }
            const stderr = typeof e.stderr === "string"
                ? e.stderr.trim()
                : e.stderr
                    ? e.stderr.toString("utf-8").trim()
                    : e.message;
            return {
                ok: false,
                error: "aot_compile_failed",
                message: stderr || "wasmtime compile failed",
            };
        }
        const compileDurationMs = performance.now() - t0;

        const cwasm = new Uint8Array(readFileSync(cwasmTmpPath));

        let wasmtimeVersion: string | undefined;
        try {
            wasmtimeVersion = execFileSync(wasmtimeBin, ["--version"], {
                encoding: "utf-8",
                stdio: ["ignore", "pipe", "ignore"],
            }).trim();
        } catch {
            // Optional metadata only
        }

        let persistedCwasmPath: string | undefined;
        if (options?.outputPath) {
            persistedCwasmPath = resolve(options.outputPath);
            mkdirSync(dirname(persistedCwasmPath), { recursive: true });
            writeFileSync(persistedCwasmPath, cwasm);
        }

        let persistedExecPath: string | undefined;
        if (options?.executablePath) {
            persistedExecPath = resolve(options.executablePath);
            mkdirSync(dirname(persistedExecPath), { recursive: true });
            const cwasmForExec = persistedCwasmPath ?? `${persistedExecPath}.cwasm`;
            if (!persistedCwasmPath) {
                writeFileSync(cwasmForExec, cwasm);
                persistedCwasmPath = cwasmForExec;
            }
            const escapedBin = shellQuote(wasmtimeBin);
            const escapedCwasm = shellQuote(cwasmForExec);
            const launcher = [
                "#!/usr/bin/env bash",
                "set -euo pipefail",
                `exec ${escapedBin} run --allow-precompiled ${escapedCwasm} "$@"`,
                "",
            ].join("\n");
            writeFileSync(persistedExecPath, launcher, "utf-8");
            chmodSync(persistedExecPath, 0o755);
        }

        return {
            ok: true,
            cwasm,
            wasm: wasiRes.wasm,
            wasiImports: wasiRes.wasiImports,
            ...(persistedCwasmPath ? { outputPath: persistedCwasmPath } : {}),
            ...(persistedExecPath ? { executablePath: persistedExecPath } : {}),
            compileDurationMs,
            ...(wasmtimeVersion ? { wasmtimeVersion } : {}),
        };
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

// =============================================================================
// 3. WASI Validation & Preview 2 Component Packaging (wasm-tools)
// =============================================================================

/**
 * Validate a core WASI WebAssembly module via `wasm-tools validate` and,
 * when a WASI Preview 1 -> Preview 2 adapter module is provided (via
 * `options.adapterPath` or `process.env.WASI_PREVIEW1_ADAPTER`), wrap it
 * into a WASI Preview 2 component via `wasm-tools component new`.
 *
 * @param wasiBytes - Core WASI Preview 1 `.wasm` binary bytes
 * @param options - Optional adapter path, output path, and `wasm-tools` settings
 * @returns `{ ok: true, format, bytes, validated: true }` or structured failure
 */
export function packageWasiComponent(
    wasiBytes: Uint8Array,
    options?: WasiComponentOptions,
): WasiComponentResult {
    const wasmToolsBin = options?.wasmToolsBin ?? "wasm-tools";
    const tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-comp-"));

    try {
        const corePath = join(tempDir, "core.wasm");
        writeFileSync(corePath, wasiBytes);

        // Step 1: Validate core WASI binary with wasm-tools validate
        try {
            execFileSync(wasmToolsBin, ["validate", corePath], {
                encoding: "utf-8",
                stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (err: unknown) {
            const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
            if (e.code === "ENOENT") {
                return {
                    ok: false,
                    error: "wasm_tools_not_found",
                    message: `wasm-tools binary "${wasmToolsBin}" not found on PATH`,
                };
            }
            const stderr = typeof e.stderr === "string"
                ? e.stderr.trim()
                : e.stderr
                    ? e.stderr.toString("utf-8").trim()
                    : e.message;
            return {
                ok: false,
                error: "validation_failed",
                message: stderr || "wasm-tools validate failed",
            };
        }

        // Step 2: Wrap into WASI Preview 2 component if an adapter is available
        const envAdapter = typeof process !== "undefined" ? process.env.WASI_PREVIEW1_ADAPTER : undefined;
        const adapterPath = options?.adapterPath
            ?? (envAdapter && existsSync(envAdapter) ? envAdapter : undefined);

        let finalBytes: Uint8Array = wasiBytes;
        let format: "component" | "core" = "core";

        if (adapterPath) {
            const compPath = join(tempDir, "component.wasm");
            const compArgs = [
                "component",
                "new",
                corePath,
                "--adapt",
                `wasi_snapshot_preview1=${adapterPath}`,
            ];
            if (options?.reallocViaMemoryGrow !== false) {
                compArgs.push("--realloc-via-memory-grow");
            }
            compArgs.push("-o", compPath);

            try {
                execFileSync(wasmToolsBin, compArgs, {
                    encoding: "utf-8",
                    stdio: ["ignore", "pipe", "pipe"],
                });
                execFileSync(wasmToolsBin, ["validate", "--features", "all", compPath], {
                    encoding: "utf-8",
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch (err: unknown) {
                const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
                const stderr = typeof e.stderr === "string"
                    ? e.stderr.trim()
                    : e.stderr
                        ? e.stderr.toString("utf-8").trim()
                        : e.message;
                return {
                    ok: false,
                    error: "component_wrap_failed",
                    message: stderr || "wasm-tools component new failed",
                };
            }
            finalBytes = new Uint8Array(readFileSync(compPath));
            format = "component";
        }

        let persistedOutputPath: string | undefined;
        if (options?.outputPath) {
            persistedOutputPath = resolve(options.outputPath);
            mkdirSync(dirname(persistedOutputPath), { recursive: true });
            writeFileSync(persistedOutputPath, finalBytes);
        }

        return {
            ok: true,
            format,
            bytes: finalBytes,
            validated: true,
            ...(persistedOutputPath ? { outputPath: persistedOutputPath } : {}),
        };
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

// =============================================================================
// 4. Direct WASI & Cranelift AOT Execution (wasmtime run)
// =============================================================================

/**
 * Execute a compiled WASI `.wasm` binary or Cranelift AOT `.cwasm` binary
 * directly under `wasmtime run`.
 *
 * Automatically detects precompiled `.cwasm` artifacts (non-`\0asm` header)
 * and passes `--allow-precompiled`. Supports stdin piping, CLI arguments,
 * `--env` variables, and `--dir` preopened directories.
 *
 * @param wasiOrCwasmBytes - Core WASI `.wasm` or precompiled `.cwasm` bytes
 * @param options - Execution arguments, env, preopened dirs, stdin, and timeout
 * @returns `{ exitCode, stdout, stderr, durationMs }`
 */
export function runWasi(
    wasiOrCwasmBytes: Uint8Array,
    options?: RunWasiOptions,
): RunWasiResult {
    const wasmtimeBin = options?.wasmtimeBin ?? "wasmtime";
    const timeoutMs = options?.timeoutMs ?? 30_000;
    const isWasmMagic =
        wasiOrCwasmBytes.length >= 4
        && wasiOrCwasmBytes[0] === 0x00
        && wasiOrCwasmBytes[1] === 0x61
        && wasiOrCwasmBytes[2] === 0x73
        && wasiOrCwasmBytes[3] === 0x6D;
    const isPrecompiled = options?.precompiled ?? !isWasmMagic;

    const tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-run-"));
    try {
        const fileName = isPrecompiled ? "module.cwasm" : "module.wasm";
        const modulePath = join(tempDir, fileName);
        writeFileSync(modulePath, wasiOrCwasmBytes);

        const cliArgs: string[] = ["run"];
        if (isPrecompiled) {
            cliArgs.push("--allow-precompiled");
        }
        if (options?.dirs) {
            for (const dir of options.dirs) {
                if (typeof dir === "string") {
                    cliArgs.push("--dir", dir);
                } else if (dir.guest) {
                    cliArgs.push("--dir", `${dir.host}::${dir.guest}`);
                } else {
                    cliArgs.push("--dir", dir.host);
                }
            }
        }
        if (options?.env) {
            for (const [k, v] of Object.entries(options.env)) {
                cliArgs.push("--env", `${k}=${v}`);
            }
        }
        cliArgs.push(modulePath);
        if (options?.args && options.args.length > 0) {
            cliArgs.push(...options.args);
        }

        const t0 = performance.now();
        const res = spawnSync(wasmtimeBin, cliArgs, {
            input: options?.stdin,
            encoding: "utf-8",
            timeout: timeoutMs,
            maxBuffer: 64 * 1024 * 1024,
        });
        const durationMs = performance.now() - t0;

        if (res.error) {
            const err = res.error as NodeJS.ErrnoException;
            if (err.code === "ENOENT") {
                return {
                    exitCode: 127,
                    stdout: res.stdout ?? "",
                    stderr: `wasmtime binary "${wasmtimeBin}" not found on PATH`,
                    durationMs,
                    error: "wasmtime_not_found",
                };
            }
            if (err.code === "ETIMEDOUT") {
                return {
                    exitCode: 124,
                    stdout: res.stdout ?? "",
                    stderr: res.stderr ?? "execution_timeout",
                    durationMs,
                    error: "execution_timeout",
                };
            }
            return {
                exitCode: 1,
                stdout: res.stdout ?? "",
                stderr: err.message,
                durationMs,
                error: "spawn_error",
            };
        }

        return {
            exitCode: res.status ?? (res.signal ? 1 : 0),
            stdout: res.stdout ?? "",
            stderr: res.stderr ?? "",
            durationMs,
        };
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

// =============================================================================
// Internal Helpers - AST Inspection, Syscall Tree-Shaking, Adapter Builder
// =============================================================================

function shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

function doesMainReturnInt(module: EdictModule, providedTypeInfo?: TypedModuleInfo): boolean {
    const mainFn = module.definitions.find(
        (d): d is FunctionDef => d.kind === "fn" && d.name === "main",
    );
    if (!mainFn || mainFn.body.length === 0) return false;
    let retType = mainFn.returnType ?? providedTypeInfo?.inferredReturnTypes.get(mainFn.id);
    if (!retType) {
        try {
            retType = typeCheck(module).typeInfo.inferredReturnTypes.get(mainFn.id);
        } catch {
            return false;
        }
    }
    return retType?.kind === "basic" && retType.name === "Int";
}

function computeNeededWasiSyscalls(
    usedBuiltins: ReadonlySet<string>,
    mainReturnsInt: boolean,
): Set<WasiSyscallName> {
    const syscalls = new Set<WasiSyscallName>();

    if (
        usedBuiltins.has("print")
        || usedBuiltins.has("println")
        || usedBuiltins.has("stdout_write")
        || usedBuiltins.has("stderr_write")
        || usedBuiltins.has("fs_write_file")
        || usedBuiltins.has("writeFile")
    ) {
        syscalls.add("fd_write");
    }

    if (
        usedBuiltins.has("stdin_read_all")
        || usedBuiltins.has("fs_read_file")
        || usedBuiltins.has("readFile")
    ) {
        syscalls.add("fd_read");
    }

    if (usedBuiltins.has("cli_args")) {
        syscalls.add("args_sizes_get");
        syscalls.add("args_get");
    }

    if (usedBuiltins.has("env_get") || usedBuiltins.has("env")) {
        syscalls.add("environ_sizes_get");
        syscalls.add("environ_get");
    }

    if (usedBuiltins.has("clock_now_ms") || usedBuiltins.has("now")) {
        syscalls.add("clock_time_get");
    }

    if (usedBuiltins.has("proc_exit") || usedBuiltins.has("exit") || mainReturnsInt) {
        syscalls.add("proc_exit");
    }

    if (
        usedBuiltins.has("fs_read_file")
        || usedBuiltins.has("fs_write_file")
        || usedBuiltins.has("readFile")
        || usedBuiltins.has("writeFile")
    ) {
        syscalls.add("fd_prestat_get");
        syscalls.add("fd_prestat_dir_name");
        syscalls.add("path_open");
        syscalls.add("fd_close");
    }

    if (usedBuiltins.has("fs_read_file") || usedBuiltins.has("readFile")) {
        syscalls.add("fd_filestat_get");
    }

    if (
        usedBuiltins.has("randomInt")
        || usedBuiltins.has("randomFloat")
        || usedBuiltins.has("randomUuid")
    ) {
        syscalls.add("random_get");
    }

    return syscalls;
}

/**
 * Inspect the WASM binary's import section via WebAssembly.Module.imports
 * and return any imports outside `wasi_snapshot_preview1`.
 */
function inspectNonWasiImports(wasm: Uint8Array): string[] {
    const WasmNS = (globalThis as unknown as {
        WebAssembly?: {
            Module?: {
                new (bytes: Uint8Array): object;
                imports(mod: object): Array<{ module: string; name: string }>;
            };
        };
    }).WebAssembly;
    if (!WasmNS?.Module) return [];
    const compiled = new WasmNS.Module(wasm);
    const imports = WasmNS.Module.imports(compiled);
    return imports
        .filter(imp => imp.module !== "wasi_snapshot_preview1")
        .map(imp => `${imp.module}.${imp.name}`);
}

interface BuildP1AdapterParams {
    usedBuiltins: ReadonlySet<string>;
    sortedSyscalls: readonly WasiSyscallName[];
    adapterStaticBase: number;
    mainSig?: WasmFuncSignature;
    mainReturnsInt: boolean;
}

function buildWasiP1AdapterModule(
    params: BuildP1AdapterParams,
): { adapterWasm: Uint8Array; newHeapStart: number } {
    const { usedBuiltins, sortedSyscalls, adapterStaticBase, mainSig, mainReturnsInt } = params;
    const mod = new binaryen.Module();
    const strings = new StaticStringPool(adapterStaticBase);

    // Intern small static error/helper strings ONLY when needed
    const needsFs =
        usedBuiltins.has("fs_read_file")
        || usedBuiltins.has("fs_write_file")
        || usedBuiltins.has("readFile")
        || usedBuiltins.has("writeFile");
    const needsEmptyStr = needsFs || usedBuiltins.has("env") || usedBuiltins.has("string_repeat");
    let errnoStrs: WasiErrnoStrings | undefined;
    let emptyStrPtr = 0;
    if (needsEmptyStr) {
        emptyStrPtr = strings.intern("");
    }
    if (needsFs) {
        errnoStrs = {
            enoent: strings.intern("ENOENT"),
            eacces: strings.intern("EACCES"),
            ebadf: strings.intern("EBADF"),
            eexist: strings.intern("EEXIST"),
            eisdir: strings.intern("EISDIR"),
            eperm: strings.intern("EPERM"),
            eio: strings.intern("EIO"),
            generic: strings.intern("wasi_io_error"),
            ok: strings.intern("ok"),
            empty: emptyStrPtr,
        };
    }

    // Reserve aligned scratch region only when any WASI syscall requires scratch memory
    const needsScratch = sortedSyscalls.some(s => s !== "proc_exit");
    const scratchBase = Math.max(8, Math.ceil(strings.endOffset / 8) * 8);
    const newHeapStart = needsScratch ? scratchBase + SCRATCH_SIZE : scratchBase;

    // Attach adapter static string segments (linker merges them into memory 0)
    const segments = strings.toMemorySegments(mod);
    const pages = Math.max(1, Math.ceil(newHeapStart / 65536));
    mod.setMemory(pages, pages, "", segments);

    // Import ONLY tree-shaken wasi_snapshot_preview1 syscalls
    for (const syscall of sortedSyscalls) {
        const sig = WASI_SYSCALL_SIGS[syscall];
        mod.addFunctionImport(
            sig.internalName,
            "wasi_snapshot_preview1",
            syscall,
            sig.params.length > 0 ? binaryen.createType(sig.params) : binaryen.none,
            sig.result,
        );
    }

    // Import `__alloc` from Stage 2 user module (resolved statically by linker)
    mod.addFunctionImport(
        "__alloc",
        "__user",
        "__alloc",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
    );

    // Import user's exported `main` when present
    if (mainSig) {
        const mainRetType = mainSig.results.length === 1 ? mainSig.results[0]! : binaryen.none;
        const mainParamType = mainSig.params.length > 0 ? binaryen.createType(mainSig.params) : binaryen.none;
        mod.addFunctionImport("__user_main", "__user", "main", mainParamType, mainRetType);
    }

    // Emit pure-WASM / WASI implementations for all referenced host-kind builtins
    emitWasiAndRuntimeBuiltins(mod, usedBuiltins, scratchBase, emptyStrPtr, errnoStrs);

    // Emit WASI Preview 1 command entrypoint: `_start() -> ()`
    emitWasiStartFunction(mod, mainSig, mainReturnsInt);

    return {
        adapterWasm: mod.emitBinary(),
        newHeapStart,
    };
}

// =============================================================================
// _start Entrypoint Emission
// =============================================================================

function emitWasiStartFunction(
    mod: binaryen.Module,
    mainSig: WasmFuncSignature | undefined,
    mainReturnsInt: boolean,
): void {
    if (!mainSig || mainSig.params.length > 0) {
        mod.addFunction("_start", binaryen.none, binaryen.none, [], mod.nop());
        mod.addFunctionExport("_start", "_start");
        return;
    }

    const returnType = mainSig.results.length === 1 ? mainSig.results[0]! : binaryen.none;
    const callMain = mod.call("__user_main", [], returnType);

    if (returnType === binaryen.none) {
        mod.addFunction("_start", binaryen.none, binaryen.none, [], callMain);
    } else if (mainReturnsInt) {
        const retLocal = 0;
        const body = mod.block(null, [
            mod.local.set(retLocal, callMain),
            mod.if(
                mod.i32.ne(mod.local.get(retLocal, binaryen.i32), mod.i32.const(0)),
                mod.call("__wasi_proc_exit", [mod.local.get(retLocal, binaryen.i32)], binaryen.none),
            ),
        ], binaryen.none);
        mod.addFunction("_start", binaryen.none, binaryen.none, [binaryen.i32], body);
    } else {
        mod.addFunction("_start", binaryen.none, binaryen.none, [], mod.drop(callMain));
    }
    mod.addFunctionExport("_start", "_start");
}

// =============================================================================
// Pure-WASM & WASI Builtin Code Generators
// =============================================================================

function emitWasiAndRuntimeBuiltins(
    mod: binaryen.Module,
    used: ReadonlySet<string>,
    scratch: number,
    emptyStrPtr: number,
    errnoStrs?: WasiErrnoStrings,
): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const none = binaryen.none;

    const addHostBuiltin = (
        name: string,
        paramType: binaryen.Type,
        resultType: binaryen.Type,
        vars: binaryen.Type[],
        body: binaryen.ExpressionRef,
    ): void => {
        mod.addFunction(name, paramType, resultType, vars, body);
        mod.addFunctionExport(name, name);
    };

    // ── Shared low-level WASI I/O helpers ─────────────────────────────
    const needsWriteAll =
        used.has("stdout_write")
        || used.has("stderr_write")
        || used.has("print")
        || used.has("println")
        || used.has("fs_write_file")
        || used.has("writeFile");
    if (needsWriteAll) {
        emitWasiWriteAllHelper(mod, scratch);
    }

    const needsReadAll =
        used.has("stdin_read_all")
        || used.has("fs_read_file")
        || used.has("readFile");
    if (needsReadAll) {
        emitWasiReadAllHelper(mod, scratch);
    }

    const needsFsOpen =
        used.has("fs_read_file")
        || used.has("fs_write_file")
        || used.has("readFile")
        || used.has("writeFile");
    if (needsFsOpen && errnoStrs) {
        emitWasiOpenPathHelper(mod, scratch);
        emitWasiErrnoToStringHelper(mod, errnoStrs);
    }

    // ── stdout_write(s: String) -> Int ────────────────────────────────
    if (used.has("stdout_write")) {
        const body = mod.call(
            "__wasi_write_all",
            [
                mod.i32.const(1),
                mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)),
                mod.i32.load(0, 0, mod.local.get(0, i32)),
            ],
            i32,
        );
        addHostBuiltin("stdout_write", binaryen.createType([i32]), i32, [], body);
    }

    // ── stderr_write(s: String) -> Int ────────────────────────────────
    if (used.has("stderr_write")) {
        const body = mod.call(
            "__wasi_write_all",
            [
                mod.i32.const(2),
                mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)),
                mod.i32.load(0, 0, mod.local.get(0, i32)),
            ],
            i32,
        );
        addHostBuiltin("stderr_write", binaryen.createType([i32]), i32, [], body);
    }

    // ── print(s: String) -> String ────────────────────────────────────
    if (used.has("print")) {
        const body = mod.block(null, [
            mod.drop(
                mod.call(
                    "__wasi_write_all",
                    [
                        mod.i32.const(1),
                        mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)),
                        mod.i32.load(0, 0, mod.local.get(0, i32)),
                    ],
                    i32,
                ),
            ),
            mod.local.get(0, i32),
        ], i32);
        addHostBuiltin("print", binaryen.createType([i32]), i32, [], body);
    }

    // ── println(s: String) -> String (single 2-iovec batched fd_write) ─
    if (used.has("println")) {
        const strPtr = 0, len = 1, err = 2, nwritten = 3;
        const body = mod.block(null, [
            mod.local.set(len, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
            mod.i32.store8(0, 0, mod.i32.const(scratch + OFF_NEWLINE), mod.i32.const(0x0A)),
            mod.i32.store(0, 0, mod.i32.const(scratch + OFF_IOV0_PTR), mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4))),
            mod.i32.store(0, 0, mod.i32.const(scratch + OFF_IOV0_LEN), mod.local.get(len, i32)),
            mod.i32.store(0, 0, mod.i32.const(scratch + OFF_IOV1_PTR), mod.i32.const(scratch + OFF_NEWLINE)),
            mod.i32.store(0, 0, mod.i32.const(scratch + OFF_IOV1_LEN), mod.i32.const(1)),
            mod.local.set(
                err,
                mod.call(
                    "__wasi_fd_write",
                    [
                        mod.i32.const(1),
                        mod.i32.const(scratch + OFF_IOV0_PTR),
                        mod.i32.const(2),
                        mod.i32.const(scratch + OFF_NBYTES),
                    ],
                    i32,
                ),
            ),
            mod.if(
                mod.i32.eq(mod.local.get(err, i32), mod.i32.const(0)),
                mod.block(null, [
                    mod.local.set(nwritten, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_NBYTES))),
                    mod.if(
                        mod.i32.lt_u(mod.local.get(nwritten, i32), mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))),
                        mod.block(null, [
                            mod.if(
                                mod.i32.lt_u(mod.local.get(nwritten, i32), mod.local.get(len, i32)),
                                mod.drop(
                                    mod.call(
                                        "__wasi_write_all",
                                        [
                                            mod.i32.const(1),
                                            mod.i32.add(
                                                mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4)),
                                                mod.local.get(nwritten, i32),
                                            ),
                                            mod.i32.sub(mod.local.get(len, i32), mod.local.get(nwritten, i32)),
                                        ],
                                        i32,
                                    ),
                                ),
                            ),
                            mod.drop(
                                mod.call(
                                    "__wasi_write_all",
                                    [mod.i32.const(1), mod.i32.const(scratch + OFF_NEWLINE), mod.i32.const(1)],
                                    i32,
                                ),
                            ),
                        ], none),
                    ),
                ], none),
            ),
            mod.local.get(strPtr, i32),
        ], i32);
        addHostBuiltin("println", binaryen.createType([i32]), i32, [i32, i32, i32], body);
    }

    // ── stdin_read_all() -> String ────────────────────────────────────
    if (used.has("stdin_read_all")) {
        const body = mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(65536)], i32);
        addHostBuiltin("stdin_read_all", none, i32, [], body);
    }

    // ── cli_args() -> Array<String> ───────────────────────────────────
    if (used.has("cli_args")) {
        emitCliArgs(mod, scratch);
        mod.addFunctionExport("cli_args", "cli_args");
    }

    // ── env_get(name: String) -> Option<String> & env(name) -> String ─
    if (used.has("env_get") || used.has("env")) {
        emitEnvLookupHelper(mod, scratch);
    }
    if (used.has("env_get")) {
        const strPtr = 1, opt = 2;
        const body = mod.block(null, [
            mod.local.set(strPtr, mod.call("__wasi_env_find", [mod.local.get(0, i32)], i32)),
            mod.local.set(opt, mod.call("__alloc", [mod.i32.const(16)], i32)),
            mod.if(
                mod.i32.eq(mod.local.get(strPtr, i32), mod.i32.const(0)),
                mod.block(null, [
                    mod.i32.store(0, 0, mod.local.get(opt, i32), mod.i32.const(0)),
                    mod.i32.store(8, 0, mod.local.get(opt, i32), mod.i32.const(0)),
                ], none),
                mod.block(null, [
                    mod.i32.store(0, 0, mod.local.get(opt, i32), mod.i32.const(1)),
                    mod.i32.store(8, 0, mod.local.get(opt, i32), mod.local.get(strPtr, i32)),
                ], none),
            ),
            mod.local.get(opt, i32),
        ], i32);
        addHostBuiltin("env_get", binaryen.createType([i32]), i32, [i32, i32], body);
    }
    if (used.has("env")) {
        const strPtr = 1;
        const body = mod.block(null, [
            mod.local.set(strPtr, mod.call("__wasi_env_find", [mod.local.get(0, i32)], i32)),
            mod.if(
                mod.i32.eq(mod.local.get(strPtr, i32), mod.i32.const(0)),
                mod.i32.const(emptyStrPtr),
                mod.local.get(strPtr, i32),
            ),
        ], i32);
        addHostBuiltin("env", binaryen.createType([i32]), i32, [i32], body);
    }

    // ── clock_now_ms() -> Int64 & now() -> Int64 ──────────────────────
    const emitClockMsFn = (fnName: string): void => {
        const err = 0;
        const body = mod.block(null, [
            mod.local.set(
                err,
                mod.call(
                    "__wasi_clock_time_get",
                    [mod.i32.const(0), mod.i64.const(1_000_000, 0), mod.i32.const(scratch + OFF_TIME64)],
                    i32,
                ),
            ),
            mod.if(
                mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
                mod.i64.const(0, 0),
                mod.i64.div_u(
                    mod.i64.load(0, 0, mod.i32.const(scratch + OFF_TIME64)),
                    mod.i64.const(1_000_000, 0),
                ),
            ),
        ], i64);
        addHostBuiltin(fnName, none, i64, [i32], body);
    };
    if (used.has("clock_now_ms")) emitClockMsFn("clock_now_ms");
    if (used.has("now")) emitClockMsFn("now");

    // ── fs_read_file(path) -> Result<String, String> & readFile ───────
    if (used.has("fs_read_file") && errnoStrs) {
        emitFsReadFile(mod, "fs_read_file", scratch);
        mod.addFunctionExport("fs_read_file", "fs_read_file");
    }
    if (used.has("readFile") && errnoStrs) {
        emitFsReadFile(mod, "readFile", scratch);
        mod.addFunctionExport("readFile", "readFile");
    }

    // ── fs_write_file(path, content) -> Result<Int, String> & writeFile
    if (used.has("fs_write_file") && errnoStrs) {
        emitFsWriteFile(mod, "fs_write_file", scratch, false, errnoStrs.ok);
        mod.addFunctionExport("fs_write_file", "fs_write_file");
    }
    if (used.has("writeFile") && errnoStrs) {
        emitFsWriteFile(mod, "writeFile", scratch, true, errnoStrs.ok);
        mod.addFunctionExport("writeFile", "writeFile");
    }

    // ── proc_exit(code: Int) -> Void & exit(code: Int) -> Int ─────────
    if (used.has("proc_exit")) {
        addHostBuiltin(
            "proc_exit",
            binaryen.createType([i32]),
            none,
            [],
            mod.call("__wasi_proc_exit", [mod.local.get(0, i32)], none),
        );
    }
    if (used.has("exit")) {
        addHostBuiltin(
            "exit",
            binaryen.createType([i32]),
            i32,
            [],
            mod.block(null, [
                mod.call("__wasi_proc_exit", [mod.local.get(0, i32)], none),
                mod.local.get(0, i32),
            ], i32),
        );
    }

    // ── Random builtins via WASI random_get ───────────────────────────
    if (used.has("randomInt")) {
        emitWasiRandomInt(mod, scratch);
        mod.addFunctionExport("randomInt", "randomInt");
    }
    if (used.has("randomFloat")) {
        emitWasiRandomFloat(mod, scratch);
        mod.addFunctionExport("randomFloat", "randomFloat");
    }
    if (used.has("randomUuid")) {
        emitWasiRandomUuid(mod, scratch);
        mod.addFunctionExport("randomUuid", "randomUuid");
    }

    // ── Pure inline WASM replacements for host-kind stdlib builtins ───
    if (used.has("toString")) {
        addHostBuiltin("toString", binaryen.createType([i32]), i32, [], mod.local.get(0, i32));
    }
    if (used.has("string_repeat")) {
        emitWasmStringRepeat(mod, emptyStrPtr);
        mod.addFunctionExport("string_repeat", "string_repeat");
    }
    if (used.has("isSome")) {
        addHostBuiltin(
            "isSome",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
        );
    }
    if (used.has("isNone")) {
        addHostBuiltin(
            "isNone",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)),
        );
    }
    if (used.has("unwrap")) {
        addHostBuiltin(
            "unwrap",
            binaryen.createType([i32]),
            i32,
            [],
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
                mod.i32.load(8, 0, mod.local.get(0, i32)),
                mod.block(null, [mod.unreachable(), mod.i32.const(0)], i32),
            ),
        );
    }
    if (used.has("unwrapOr")) {
        addHostBuiltin(
            "unwrapOr",
            binaryen.createType([i32, i32]),
            i32,
            [],
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
                mod.i32.load(8, 0, mod.local.get(0, i32)),
                mod.local.get(1, i32),
            ),
        );
    }
    if (used.has("isOk")) {
        addHostBuiltin(
            "isOk",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)),
        );
    }
    if (used.has("isErr")) {
        addHostBuiltin(
            "isErr",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
        );
    }
    if (used.has("unwrapOk")) {
        addHostBuiltin(
            "unwrapOk",
            binaryen.createType([i32]),
            i32,
            [],
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)),
                mod.i32.load(8, 0, mod.local.get(0, i32)),
                mod.block(null, [mod.unreachable(), mod.i32.const(0)], i32),
            ),
        );
    }
    if (used.has("unwrapErr")) {
        addHostBuiltin(
            "unwrapErr",
            binaryen.createType([i32]),
            i32,
            [],
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
                mod.i32.load(8, 0, mod.local.get(0, i32)),
                mod.block(null, [mod.unreachable(), mod.i32.const(0)], i32),
            ),
        );
    }
    if (used.has("unwrapOkOr")) {
        addHostBuiltin(
            "unwrapOkOr",
            binaryen.createType([i32, i32]),
            i32,
            [],
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)),
                mod.i32.load(8, 0, mod.local.get(0, i32)),
                mod.local.get(1, i32),
            ),
        );
    }
    if (used.has("unwrapErrOr")) {
        addHostBuiltin(
            "unwrapErrOr",
            binaryen.createType([i32, i32]),
            i32,
            [],
            mod.if(
                mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
                mod.i32.load(8, 0, mod.local.get(0, i32)),
                mod.local.get(1, i32),
            ),
        );
    }
}

/**
 * Emit `__wasi_write_all(fd: i32, ptr: i32, len: i32) -> i32`.
 * Writes all `len` bytes in batched single-iovec `fd_write` syscalls (usually 1 syscall).
 * Returns total bytes written (or negative `-errno` on syscall error).
 */
function emitWasiWriteAllHelper(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const fd = 0, ptr = 1, len = 2, written = 3, err = 4, n = 5;
    const body = mod.block(null, [
        mod.local.set(written, mod.i32.const(0)),
        mod.block("__w_done", [
            mod.loop("__w_loop", mod.block(null, [
                mod.br("__w_done", mod.i32.ge_u(mod.local.get(written, i32), mod.local.get(len, i32))),
                mod.i32.store(
                    0, 0,
                    mod.i32.const(scratch + OFF_IOV0_PTR),
                    mod.i32.add(mod.local.get(ptr, i32), mod.local.get(written, i32)),
                ),
                mod.i32.store(
                    0, 0,
                    mod.i32.const(scratch + OFF_IOV0_LEN),
                    mod.i32.sub(mod.local.get(len, i32), mod.local.get(written, i32)),
                ),
                mod.local.set(
                    err,
                    mod.call(
                        "__wasi_fd_write",
                        [
                            mod.local.get(fd, i32),
                            mod.i32.const(scratch + OFF_IOV0_PTR),
                            mod.i32.const(1),
                            mod.i32.const(scratch + OFF_NBYTES),
                        ],
                        i32,
                    ),
                ),
                mod.if(
                    mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(written, mod.i32.sub(mod.i32.const(0), mod.local.get(err, i32))),
                        mod.br("__w_done"),
                    ], none),
                ),
                mod.local.set(n, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_NBYTES))),
                mod.br("__w_done", mod.i32.eq(mod.local.get(n, i32), mod.i32.const(0))),
                mod.local.set(written, mod.i32.add(mod.local.get(written, i32), mod.local.get(n, i32))),
                mod.br("__w_loop"),
            ], none)),
        ], none),
        mod.local.get(written, i32),
    ], i32);
    mod.addFunction("__wasi_write_all", binaryen.createType([i32, i32, i32]), i32, [i32, i32, i32], body);
}

/**
 * Emit `__wasi_read_fd_all(fd: i32, initialCap: i32) -> i32`.
 * Reads all bytes from `fd` into an Edict String `[len: i32][utf8 bytes]` using
 * 64 KiB+ chunk reads and geometric 2x doubling with bulk `memory.copy`.
 * Stores last errno into `scratch + OFF_SIZE2` (0 on success).
 */
function emitWasiReadAllHelper(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const fd = 0, initCap = 1, cap = 2, buf = 3, total = 4, err = 5, n = 6, newCap = 7, newBuf = 8;

    const body = mod.block(null, [
        mod.i32.store(0, 0, mod.i32.const(scratch + OFF_SIZE2), mod.i32.const(0)),
        mod.local.set(
            cap,
            mod.if(
                mod.i32.lt_u(mod.local.get(initCap, i32), mod.i32.const(64)),
                mod.i32.const(65536),
                mod.local.get(initCap, i32),
            ),
        ),
        mod.local.set(buf, mod.call("__alloc", [mod.i32.add(mod.local.get(cap, i32), mod.i32.const(4))], i32)),
        mod.local.set(total, mod.i32.const(0)),
        mod.block("__r_done", [
            mod.loop("__r_loop", mod.block(null, [
                mod.if(
                    mod.i32.ge_u(mod.local.get(total, i32), mod.local.get(cap, i32)),
                    mod.block(null, [
                        mod.local.set(newCap, mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1))),
                        mod.local.set(
                            newBuf,
                            mod.call("__alloc", [mod.i32.add(mod.local.get(newCap, i32), mod.i32.const(4))], i32),
                        ),
                        mod.mem.copy(
                            mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                            mod.i32.add(mod.local.get(buf, i32), mod.i32.const(4)),
                            mod.local.get(total, i32),
                        ),
                        mod.local.set(buf, mod.local.get(newBuf, i32)),
                        mod.local.set(cap, mod.local.get(newCap, i32)),
                    ], none),
                ),
                mod.i32.store(
                    0, 0,
                    mod.i32.const(scratch + OFF_IOV0_PTR),
                    mod.i32.add(mod.i32.add(mod.local.get(buf, i32), mod.i32.const(4)), mod.local.get(total, i32)),
                ),
                mod.i32.store(
                    0, 0,
                    mod.i32.const(scratch + OFF_IOV0_LEN),
                    mod.i32.sub(mod.local.get(cap, i32), mod.local.get(total, i32)),
                ),
                mod.local.set(
                    err,
                    mod.call(
                        "__wasi_fd_read",
                        [
                            mod.local.get(fd, i32),
                            mod.i32.const(scratch + OFF_IOV0_PTR),
                            mod.i32.const(1),
                            mod.i32.const(scratch + OFF_NBYTES),
                        ],
                        i32,
                    ),
                ),
                mod.if(
                    mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.i32.const(scratch + OFF_SIZE2), mod.local.get(err, i32)),
                        mod.br("__r_done"),
                    ], none),
                ),
                mod.local.set(n, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_NBYTES))),
                mod.br("__r_done", mod.i32.eq(mod.local.get(n, i32), mod.i32.const(0))),
                mod.local.set(total, mod.i32.add(mod.local.get(total, i32), mod.local.get(n, i32))),
                mod.br("__r_loop"),
            ], none)),
        ], none),
        mod.i32.store(0, 0, mod.local.get(buf, i32), mod.local.get(total, i32)),
        mod.local.get(buf, i32),
    ], i32);

    mod.addFunction(
        "__wasi_read_fd_all",
        binaryen.createType([i32, i32]),
        i32,
        [i32, i32, i32, i32, i32, i32, i32],
        body,
    );
}

/**
 * Emit `cli_args() -> Array<String>`.
 * Skips WASI `argv[0]` (program name) so user arguments match Node `process.argv.slice(2)`.
 */
function emitCliArgs(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const err = 0, argc = 1, bufSize = 2, argvPtr = 3, argvBuf = 4;
    const arrBase = 5, arrPtr = 6, userCount = 7, i = 8, cstr = 9, slen = 10, strPtr = 11;

    const makeEmptyArray = mod.block(null, [
        mod.local.set(arrBase, mod.call("__alloc", [mod.i32.const(12)], i32)),
        mod.i32.store(0, 0, mod.local.get(arrBase, i32), mod.i32.const(ARRAY_MAGIC)),
        mod.i32.store(4, 0, mod.local.get(arrBase, i32), mod.i32.const(0)),
        mod.i32.store(8, 0, mod.local.get(arrBase, i32), mod.i32.const(0)),
        mod.i32.add(mod.local.get(arrBase, i32), mod.i32.const(8)),
    ], i32);

    const body = mod.block(null, [
        mod.local.set(
            err,
            mod.call(
                "__wasi_args_sizes_get",
                [mod.i32.const(scratch + OFF_NBYTES), mod.i32.const(scratch + OFF_SIZE2)],
                i32,
            ),
        ),
        mod.local.set(argc, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_NBYTES))),
        mod.local.set(bufSize, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_SIZE2))),
        mod.if(
            mod.i32.or(
                mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
                mod.i32.le_u(mod.local.get(argc, i32), mod.i32.const(1)),
            ),
            makeEmptyArray,
            mod.block(null, [
                mod.local.set(argvPtr, mod.call("__alloc", [mod.i32.shl(mod.local.get(argc, i32), mod.i32.const(2))], i32)),
                mod.local.set(argvBuf, mod.call("__alloc", [mod.local.get(bufSize, i32)], i32)),
                mod.drop(mod.call("__wasi_args_get", [mod.local.get(argvPtr, i32), mod.local.get(argvBuf, i32)], i32)),
                mod.local.set(userCount, mod.i32.sub(mod.local.get(argc, i32), mod.i32.const(1))),
                mod.local.set(
                    arrBase,
                    mod.call(
                        "__alloc",
                        [mod.i32.add(mod.i32.const(12), mod.i32.shl(mod.local.get(userCount, i32), mod.i32.const(2)))],
                        i32,
                    ),
                ),
                mod.i32.store(0, 0, mod.local.get(arrBase, i32), mod.i32.const(ARRAY_MAGIC)),
                mod.i32.store(4, 0, mod.local.get(arrBase, i32), mod.local.get(userCount, i32)),
                mod.local.set(arrPtr, mod.i32.add(mod.local.get(arrBase, i32), mod.i32.const(8))),
                mod.i32.store(0, 0, mod.local.get(arrPtr, i32), mod.local.get(userCount, i32)),
                mod.local.set(i, mod.i32.const(0)),
                mod.loop("__args_loop", mod.block(null, [
                    mod.local.set(
                        cstr,
                        mod.i32.load(
                            0, 0,
                            mod.i32.add(
                                mod.local.get(argvPtr, i32),
                                mod.i32.shl(mod.i32.add(mod.local.get(i, i32), mod.i32.const(1)), mod.i32.const(2)),
                            ),
                        ),
                    ),
                    mod.local.set(slen, mod.i32.const(0)),
                    mod.block("__slen_done", [
                        mod.loop("__slen_loop", mod.block(null, [
                            mod.br(
                                "__slen_done",
                                mod.i32.eq(
                                    mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(cstr, i32), mod.local.get(slen, i32))),
                                    mod.i32.const(0),
                                ),
                            ),
                            mod.local.set(slen, mod.i32.add(mod.local.get(slen, i32), mod.i32.const(1))),
                            mod.br("__slen_loop"),
                        ], none)),
                    ], none),
                    mod.local.set(strPtr, mod.call("__alloc", [mod.i32.add(mod.local.get(slen, i32), mod.i32.const(4))], i32)),
                    mod.i32.store(0, 0, mod.local.get(strPtr, i32), mod.local.get(slen, i32)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4)),
                        mod.local.get(cstr, i32),
                        mod.local.get(slen, i32),
                    ),
                    mod.i32.store(
                        4, 0,
                        mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                        mod.local.get(strPtr, i32),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__args_loop", mod.i32.lt_u(mod.local.get(i, i32), mod.local.get(userCount, i32))),
                ], none)),
                mod.local.get(arrPtr, i32),
            ], i32),
        ),
    ], i32);

    mod.addFunction("cli_args", none, i32, new Array(12).fill(i32), body);
}

/**
 * Emit `__wasi_env_find(namePtr: i32) -> i32`.
 * Searches WASI `environ_get` entries for `NAME=VALUE`.
 * Returns Edict String pointer for `VALUE`, or `0` when not found.
 */
function emitEnvLookupHelper(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const namePtr = 0, nameLen = 1, err = 2, count = 3, bufSize = 4;
    const envPtrs = 5, envBuf = 6, i = 7, entry = 8, j = 9, matched = 10;
    const valStart = 11, valLen = 12, result = 13;

    const body = mod.block(null, [
        mod.local.set(result, mod.i32.const(0)),
        mod.local.set(nameLen, mod.i32.load(0, 0, mod.local.get(namePtr, i32))),
        mod.local.set(
            err,
            mod.call(
                "__wasi_environ_sizes_get",
                [mod.i32.const(scratch + OFF_NBYTES), mod.i32.const(scratch + OFF_SIZE2)],
                i32,
            ),
        ),
        mod.local.set(count, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_NBYTES))),
        mod.local.set(bufSize, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_SIZE2))),
        mod.if(
            mod.i32.and(
                mod.i32.eq(mod.local.get(err, i32), mod.i32.const(0)),
                mod.i32.gt_u(mod.local.get(count, i32), mod.i32.const(0)),
            ),
            mod.block("__env_done", [
                mod.local.set(envPtrs, mod.call("__alloc", [mod.i32.shl(mod.local.get(count, i32), mod.i32.const(2))], i32)),
                mod.local.set(envBuf, mod.call("__alloc", [mod.local.get(bufSize, i32)], i32)),
                mod.drop(mod.call("__wasi_environ_get", [mod.local.get(envPtrs, i32), mod.local.get(envBuf, i32)], i32)),
                mod.local.set(i, mod.i32.const(0)),
                mod.loop("__env_loop", mod.block(null, [
                    mod.local.set(
                        entry,
                        mod.i32.load(
                            0, 0,
                            mod.i32.add(mod.local.get(envPtrs, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                        ),
                    ),
                    mod.local.set(matched, mod.i32.const(1)),
                    mod.local.set(j, mod.i32.const(0)),
                    mod.block("__cmp_done", [
                        mod.loop("__cmp_loop", mod.block(null, [
                            mod.br("__cmp_done", mod.i32.ge_u(mod.local.get(j, i32), mod.local.get(nameLen, i32))),
                            mod.if(
                                mod.i32.ne(
                                    mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(entry, i32), mod.local.get(j, i32))),
                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(namePtr, i32), mod.local.get(j, i32))),
                                ),
                                mod.block(null, [
                                    mod.local.set(matched, mod.i32.const(0)),
                                    mod.br("__cmp_done"),
                                ], none),
                            ),
                            mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                            mod.br("__cmp_loop"),
                        ], none)),
                    ], none),
                    mod.if(
                        mod.i32.and(
                            mod.local.get(matched, i32),
                            mod.i32.eq(
                                mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(entry, i32), mod.local.get(nameLen, i32))),
                                mod.i32.const(0x3D), // '='
                            ),
                        ),
                        mod.block(null, [
                            mod.local.set(
                                valStart,
                                mod.i32.add(mod.local.get(entry, i32), mod.i32.add(mod.local.get(nameLen, i32), mod.i32.const(1))),
                            ),
                            mod.local.set(valLen, mod.i32.const(0)),
                            mod.block("__vlen_done", [
                                mod.loop("__vlen_loop", mod.block(null, [
                                    mod.br(
                                        "__vlen_done",
                                        mod.i32.eq(
                                            mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(valStart, i32), mod.local.get(valLen, i32))),
                                            mod.i32.const(0),
                                        ),
                                    ),
                                    mod.local.set(valLen, mod.i32.add(mod.local.get(valLen, i32), mod.i32.const(1))),
                                    mod.br("__vlen_loop"),
                                ], none)),
                            ], none),
                            mod.local.set(
                                result,
                                mod.call("__alloc", [mod.i32.add(mod.local.get(valLen, i32), mod.i32.const(4))], i32),
                            ),
                            mod.i32.store(0, 0, mod.local.get(result, i32), mod.local.get(valLen, i32)),
                            mod.mem.copy(
                                mod.i32.add(mod.local.get(result, i32), mod.i32.const(4)),
                                mod.local.get(valStart, i32),
                                mod.local.get(valLen, i32),
                            ),
                            mod.br("__env_done"),
                        ], none),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__env_loop", mod.i32.lt_u(mod.local.get(i, i32), mod.local.get(count, i32))),
                ], none)),
            ], none),
        ),
        mod.local.get(result, i32),
    ], i32);

    mod.addFunction("__wasi_env_find", binaryen.createType([i32]), i32, new Array(13).fill(i32), body);
}

/**
 * Emit `__wasi_open_path(pathPtr: i32, oflags: i32, rightsBase: i64, outFdPtr: i32) -> i32`.
 * Iterates WASI preopened directory descriptors (fd >= 3) and opens either:
 * - Relative paths directly against each preopen (stripping leading `./`), or
 * - Paths prefixed by a preopen's guest directory name (stripping the matching prefix).
 * Returns WASI errno (0 on success).
 */
function emitWasiOpenPathHelper(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const none = binaryen.none;
    const pathPtr = 0, oflags = 1, rightsBase = 2, outFdPtr = 3;
    const fd = 4, preErr = 5, preLen = 6, preBuf = 7, pathData = 8, pathLen = 9;
    const relPtr = 10, relLen = 11, openErr = 12, lastErr = 13, isAbs = 14, j = 15, match = 16;

    const body = mod.block(null, [
        mod.local.set(pathData, mod.i32.add(mod.local.get(pathPtr, i32), mod.i32.const(4))),
        mod.local.set(pathLen, mod.i32.load(0, 0, mod.local.get(pathPtr, i32))),
        mod.local.set(lastErr, mod.i32.const(44)), // ENOENT default
        mod.local.set(
            isAbs,
            mod.i32.and(
                mod.i32.gt_u(mod.local.get(pathLen, i32), mod.i32.const(0)),
                mod.i32.eq(mod.i32.load8_u(0, 0, mod.local.get(pathData, i32)), mod.i32.const(0x2F)), // '/'
            ),
        ),
        mod.local.set(fd, mod.i32.const(3)),
        mod.block("__open_done", [
            mod.loop("__open_loop", mod.block(null, [
                mod.local.set(
                    preErr,
                    mod.call("__wasi_fd_prestat_get", [mod.local.get(fd, i32), mod.i32.const(scratch + OFF_NBYTES)], i32),
                ),
                mod.br("__open_done", mod.i32.ne(mod.local.get(preErr, i32), mod.i32.const(0))),
                mod.if(
                    mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(scratch + OFF_NBYTES)), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(preLen, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_SIZE2))),
                        mod.if(
                            mod.i32.eq(mod.local.get(isAbs, i32), mod.i32.const(0)),
                            mod.block(null, [
                                mod.local.set(relPtr, mod.local.get(pathData, i32)),
                                mod.local.set(relLen, mod.local.get(pathLen, i32)),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.ge_u(mod.local.get(relLen, i32), mod.i32.const(2)),
                                        mod.i32.and(
                                            mod.i32.eq(mod.i32.load8_u(0, 0, mod.local.get(relPtr, i32)), mod.i32.const(0x2E)),
                                            mod.i32.eq(mod.i32.load8_u(1, 0, mod.local.get(relPtr, i32)), mod.i32.const(0x2F)),
                                        ),
                                    ),
                                    mod.block(null, [
                                        mod.local.set(relPtr, mod.i32.add(mod.local.get(relPtr, i32), mod.i32.const(2))),
                                        mod.local.set(relLen, mod.i32.sub(mod.local.get(relLen, i32), mod.i32.const(2))),
                                    ], none),
                                ),
                                mod.local.set(
                                    openErr,
                                    mod.call(
                                        "__wasi_path_open",
                                        [
                                            mod.local.get(fd, i32),
                                            mod.i32.const(1),
                                            mod.local.get(relPtr, i32),
                                            mod.local.get(relLen, i32),
                                            mod.local.get(oflags, i32),
                                            mod.local.get(rightsBase, i64),
                                            mod.i64.const(0, 0),
                                            mod.i32.const(0),
                                            mod.local.get(outFdPtr, i32),
                                        ],
                                        i32,
                                    ),
                                ),
                                mod.if(
                                    mod.i32.eq(mod.local.get(openErr, i32), mod.i32.const(0)),
                                    mod.block(null, [
                                        mod.local.set(lastErr, mod.i32.const(0)),
                                        mod.br("__open_done"),
                                    ], none),
                                    mod.local.set(lastErr, mod.local.get(openErr, i32)),
                                ),
                            ], none),
                            mod.block(null, [
                                mod.local.set(preBuf, mod.call("__alloc", [mod.i32.add(mod.local.get(preLen, i32), mod.i32.const(1))], i32)),
                                mod.drop(
                                    mod.call(
                                        "__wasi_fd_prestat_dir_name",
                                        [mod.local.get(fd, i32), mod.local.get(preBuf, i32), mod.local.get(preLen, i32)],
                                        i32,
                                    ),
                                ),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.gt_u(mod.local.get(preLen, i32), mod.i32.const(0)),
                                        mod.i32.eq(
                                            mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(preBuf, i32), mod.i32.sub(mod.local.get(preLen, i32), mod.i32.const(1)))),
                                            mod.i32.const(0),
                                        ),
                                    ),
                                    mod.local.set(preLen, mod.i32.sub(mod.local.get(preLen, i32), mod.i32.const(1))),
                                ),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.gt_u(mod.local.get(preLen, i32), mod.i32.const(1)),
                                        mod.i32.eq(
                                            mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(preBuf, i32), mod.i32.sub(mod.local.get(preLen, i32), mod.i32.const(1)))),
                                            mod.i32.const(0x2F),
                                        ),
                                    ),
                                    mod.local.set(preLen, mod.i32.sub(mod.local.get(preLen, i32), mod.i32.const(1))),
                                ),
                                mod.local.set(match, mod.i32.const(0)),
                                mod.if(
                                    mod.i32.gt_u(mod.local.get(pathLen, i32), mod.local.get(preLen, i32)),
                                    mod.block(null, [
                                        mod.local.set(match, mod.i32.const(1)),
                                        mod.local.set(j, mod.i32.const(0)),
                                        mod.block("__pm_done", [
                                            mod.loop("__pm_loop", mod.block(null, [
                                                mod.br("__pm_done", mod.i32.ge_u(mod.local.get(j, i32), mod.local.get(preLen, i32))),
                                                mod.if(
                                                    mod.i32.ne(
                                                        mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(preBuf, i32), mod.local.get(j, i32))),
                                                        mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(pathData, i32), mod.local.get(j, i32))),
                                                    ),
                                                    mod.block(null, [
                                                        mod.local.set(match, mod.i32.const(0)),
                                                        mod.br("__pm_done"),
                                                    ], none),
                                                ),
                                                mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                                                mod.br("__pm_loop"),
                                            ], none)),
                                        ], none),
                                        mod.if(
                                            mod.i32.and(
                                                mod.local.get(match, i32),
                                                mod.i32.ne(mod.local.get(preLen, i32), mod.i32.const(1)),
                                            ),
                                            mod.if(
                                                mod.i32.ne(
                                                    mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(pathData, i32), mod.local.get(preLen, i32))),
                                                    mod.i32.const(0x2F),
                                                ),
                                                mod.local.set(match, mod.i32.const(0)),
                                            ),
                                        ),
                                    ], none),
                                ),
                                mod.if(
                                    mod.local.get(match, i32),
                                    mod.block(null, [
                                        mod.local.set(relPtr, mod.i32.add(mod.local.get(pathData, i32), mod.local.get(preLen, i32))),
                                        mod.local.set(relLen, mod.i32.sub(mod.local.get(pathLen, i32), mod.local.get(preLen, i32))),
                                        mod.if(
                                            mod.i32.and(
                                                mod.i32.gt_u(mod.local.get(relLen, i32), mod.i32.const(0)),
                                                mod.i32.eq(mod.i32.load8_u(0, 0, mod.local.get(relPtr, i32)), mod.i32.const(0x2F)),
                                            ),
                                            mod.block(null, [
                                                mod.local.set(relPtr, mod.i32.add(mod.local.get(relPtr, i32), mod.i32.const(1))),
                                                mod.local.set(relLen, mod.i32.sub(mod.local.get(relLen, i32), mod.i32.const(1))),
                                            ], none),
                                        ),
                                        mod.local.set(
                                            openErr,
                                            mod.call(
                                                "__wasi_path_open",
                                                [
                                                    mod.local.get(fd, i32),
                                                    mod.i32.const(1),
                                                    mod.local.get(relPtr, i32),
                                                    mod.local.get(relLen, i32),
                                                    mod.local.get(oflags, i32),
                                                    mod.local.get(rightsBase, i64),
                                                    mod.i64.const(0, 0),
                                                    mod.i32.const(0),
                                                    mod.local.get(outFdPtr, i32),
                                                ],
                                                i32,
                                            ),
                                        ),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(openErr, i32), mod.i32.const(0)),
                                            mod.block(null, [
                                                mod.local.set(lastErr, mod.i32.const(0)),
                                                mod.br("__open_done"),
                                            ], none),
                                            mod.local.set(lastErr, mod.local.get(openErr, i32)),
                                        ),
                                    ], none),
                                ),
                            ], none),
                        ),
                    ], none),
                ),
                mod.local.set(fd, mod.i32.add(mod.local.get(fd, i32), mod.i32.const(1))),
                mod.br("__open_loop"),
            ], none)),
        ], none),
        mod.local.get(lastErr, i32),
    ], i32);

    mod.addFunction(
        "__wasi_open_path",
        binaryen.createType([i32, i32, i64, i32]),
        i32,
        new Array(13).fill(i32),
        body,
    );
}

function emitWasiErrnoToStringHelper(mod: binaryen.Module, strs: WasiErrnoStrings): void {
    const i32 = binaryen.i32;
    const e = 0;
    const body = mod.if(
        mod.i32.eq(mod.local.get(e, i32), mod.i32.const(44)),
        mod.i32.const(strs.enoent),
        mod.if(
            mod.i32.eq(mod.local.get(e, i32), mod.i32.const(2)),
            mod.i32.const(strs.eacces),
            mod.if(
                mod.i32.eq(mod.local.get(e, i32), mod.i32.const(8)),
                mod.i32.const(strs.ebadf),
                mod.if(
                    mod.i32.eq(mod.local.get(e, i32), mod.i32.const(20)),
                    mod.i32.const(strs.eexist),
                    mod.if(
                        mod.i32.eq(mod.local.get(e, i32), mod.i32.const(31)),
                        mod.i32.const(strs.eisdir),
                        mod.if(
                            mod.i32.eq(mod.local.get(e, i32), mod.i32.const(63)),
                            mod.i32.const(strs.eperm),
                            mod.if(
                                mod.i32.eq(mod.local.get(e, i32), mod.i32.const(29)),
                                mod.i32.const(strs.eio),
                                mod.i32.const(strs.generic),
                            ),
                        ),
                    ),
                ),
            ),
        ),
    );
    mod.addFunction("__wasi_errno_str", binaryen.createType([i32]), i32, [], body);
}

/**
 * Emit `fs_read_file(path: String) -> Result<String, String>` (and `readFile`).
 * Uses `fd_filestat_get` to pre-size the allocation when possible, then reads
 * in bulk chunks via `__wasi_read_fd_all`.
 */
function emitFsReadFile(mod: binaryen.Module, fnName: string, scratch: number): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const none = binaryen.none;
    const pathPtr = 0, err = 1, fd = 2, initCap = 3, strPtr = 4, res = 5, statSize = 6;
    const readRights = mod.i64.const(2097154, 0);

    const body = mod.block(null, [
        mod.local.set(res, mod.call("__alloc", [mod.i32.const(16)], i32)),
        mod.local.set(
            err,
            mod.call(
                "__wasi_open_path",
                [mod.local.get(pathPtr, i32), mod.i32.const(0), readRights, mod.i32.const(scratch + OFF_TIME64)],
                i32,
            ),
        ),
        mod.if(
            mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(res, i32), mod.call("__wasi_errno_str", [mod.local.get(err, i32)], i32)),
            ], none),
            mod.block(null, [
                mod.local.set(fd, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_TIME64))),
                mod.local.set(initCap, mod.i32.const(65536)),
                mod.if(
                    mod.i32.eq(
                        mod.call("__wasi_fd_filestat_get", [mod.local.get(fd, i32), mod.i32.const(scratch + OFF_FILESTAT)], i32),
                        mod.i32.const(0),
                    ),
                    mod.block(null, [
                        mod.local.set(statSize, mod.i64.load(32, 0, mod.i32.const(scratch + OFF_FILESTAT))),
                        mod.if(
                            mod.i32.and(
                                mod.i64.gt_u(mod.local.get(statSize, i64), mod.i64.const(0, 0)),
                                mod.i64.lt_u(mod.local.get(statSize, i64), mod.i64.const(0x10000000, 0)),
                            ),
                            mod.local.set(initCap, mod.i32.add(mod.i32.wrap.i64(mod.local.get(statSize, i64)), mod.i32.const(1))),
                        ),
                    ], none),
                ),
                mod.local.set(strPtr, mod.call("__wasi_read_fd_all", [mod.local.get(fd, i32), mod.local.get(initCap, i32)], i32)),
                mod.drop(mod.call("__wasi_fd_close", [mod.local.get(fd, i32)], i32)),
                mod.local.set(err, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_SIZE2))),
                mod.if(
                    mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(1)),
                        mod.i32.store(8, 0, mod.local.get(res, i32), mod.call("__wasi_errno_str", [mod.local.get(err, i32)], i32)),
                    ], none),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(0)),
                        mod.i32.store(8, 0, mod.local.get(res, i32), mod.local.get(strPtr, i32)),
                    ], none),
                ),
            ], none),
        ),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(fnName, binaryen.createType([i32]), i32, [i32, i32, i32, i32, i32, i64], body);
}

/**
 * Emit `fs_write_file(path, content) -> Result<Int, String>` (or legacy `writeFile` returning `Ok("ok")`).
 */
function emitFsWriteFile(
    mod: binaryen.Module,
    fnName: string,
    scratch: number,
    legacyStringOk: boolean,
    okStrPtr: number,
): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const pathPtr = 0, contentPtr = 1, err = 2, fd = 3, written = 4, res = 5;
    const writeRights = mod.i64.const(64, 0);

    const body = mod.block(null, [
        mod.local.set(res, mod.call("__alloc", [mod.i32.const(16)], i32)),
        mod.local.set(
            err,
            mod.call(
                "__wasi_open_path",
                [mod.local.get(pathPtr, i32), mod.i32.const(9), writeRights, mod.i32.const(scratch + OFF_TIME64)],
                i32,
            ),
        ),
        mod.if(
            mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(res, i32), mod.call("__wasi_errno_str", [mod.local.get(err, i32)], i32)),
            ], none),
            mod.block(null, [
                mod.local.set(fd, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_TIME64))),
                mod.local.set(
                    written,
                    mod.call(
                        "__wasi_write_all",
                        [
                            mod.local.get(fd, i32),
                            mod.i32.add(mod.local.get(contentPtr, i32), mod.i32.const(4)),
                            mod.i32.load(0, 0, mod.local.get(contentPtr, i32)),
                        ],
                        i32,
                    ),
                ),
                mod.drop(mod.call("__wasi_fd_close", [mod.local.get(fd, i32)], i32)),
                mod.if(
                    mod.i32.lt_s(mod.local.get(written, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(1)),
                        mod.i32.store(
                            8, 0,
                            mod.local.get(res, i32),
                            mod.call("__wasi_errno_str", [mod.i32.sub(mod.i32.const(0), mod.local.get(written, i32))], i32),
                        ),
                    ], none),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(0)),
                        mod.i32.store(
                            8, 0,
                            mod.local.get(res, i32),
                            legacyStringOk ? mod.i32.const(okStrPtr) : mod.local.get(written, i32),
                        ),
                    ], none),
                ),
            ], none),
        ),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(fnName, binaryen.createType([i32, i32]), i32, [i32, i32, i32, i32], body);
}

/** Emit WASI `randomInt(min: i32, max: i32) -> i32` via `random_get`. */
function emitWasiRandomInt(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const min = 0, max = 1, range = 2, raw = 3;
    const body = mod.block(null, [
        mod.local.set(range, mod.i64.add(mod.i64.sub(mod.i64.extend_s.i32(mod.local.get(max, i32)), mod.i64.extend_s.i32(mod.local.get(min, i32))), mod.i64.const(1, 0))),
        mod.if(
            mod.i64.le_s(mod.local.get(range, i64), mod.i64.const(0, 0)),
            mod.local.get(min, i32),
            mod.block(null, [
                mod.drop(mod.call("__wasi_random_get", [mod.i32.const(scratch + OFF_RAND), mod.i32.const(4)], i32)),
                mod.local.set(raw, mod.i64.extend_u.i32(mod.i32.load(0, 0, mod.i32.const(scratch + OFF_RAND)))),
                mod.i32.add(
                    mod.local.get(min, i32),
                    mod.i32.wrap.i64(mod.i64.rem_u(mod.local.get(raw, i64), mod.local.get(range, i64))),
                ),
            ], i32),
        ),
    ], i32);
    mod.addFunction("randomInt", binaryen.createType([i32, i32]), i32, [i64, i64], body);
}

/** Emit WASI `randomFloat() -> f64` in `[0, 1)` via `random_get`. */
function emitWasiRandomFloat(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const f64 = binaryen.f64;
    const body = mod.block(null, [
        mod.drop(mod.call("__wasi_random_get", [mod.i32.const(scratch + OFF_RAND), mod.i32.const(4)], i32)),
        mod.f64.div(
            mod.f64.convert_s.i64(mod.i64.extend_u.i32(mod.i32.load(0, 0, mod.i32.const(scratch + OFF_RAND)))),
            mod.f64.const(4294967296),
        ),
    ], f64);
    mod.addFunction("randomFloat", binaryen.none, f64, [], body);
}

/** Emit WASI `randomUuid() -> String` (RFC 4122 v4) via `random_get`. */
function emitWasiRandomUuid(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const out = 0, bi = 1, pos = 2, byte = 3, hi = 4, lo = 5;
    const toHex = (nib: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.lt_u(nib, mod.i32.const(10)),
            mod.i32.add(nib, mod.i32.const(0x30)),
            mod.i32.add(nib, mod.i32.const(0x57)),
        );

    const body = mod.block(null, [
        mod.drop(mod.call("__wasi_random_get", [mod.i32.const(scratch + OFF_RAND), mod.i32.const(16)], i32)),
        mod.i32.store8(
            6, 0,
            mod.i32.const(scratch + OFF_RAND),
            mod.i32.or(
                mod.i32.and(mod.i32.load8_u(6, 0, mod.i32.const(scratch + OFF_RAND)), mod.i32.const(0x0F)),
                mod.i32.const(0x40),
            ),
        ),
        mod.i32.store8(
            8, 0,
            mod.i32.const(scratch + OFF_RAND),
            mod.i32.or(
                mod.i32.and(mod.i32.load8_u(8, 0, mod.i32.const(scratch + OFF_RAND)), mod.i32.const(0x3F)),
                mod.i32.const(0x80),
            ),
        ),
        mod.local.set(out, mod.call("__alloc", [mod.i32.const(40)], i32)),
        mod.i32.store(0, 0, mod.local.get(out, i32), mod.i32.const(36)),
        mod.local.set(bi, mod.i32.const(0)),
        mod.local.set(pos, mod.i32.add(mod.local.get(out, i32), mod.i32.const(4))),
        mod.loop("__uuid_loop", mod.block(null, [
            mod.if(
                mod.i32.or(
                    mod.i32.or(
                        mod.i32.eq(mod.local.get(bi, i32), mod.i32.const(4)),
                        mod.i32.eq(mod.local.get(bi, i32), mod.i32.const(6)),
                    ),
                    mod.i32.or(
                        mod.i32.eq(mod.local.get(bi, i32), mod.i32.const(8)),
                        mod.i32.eq(mod.local.get(bi, i32), mod.i32.const(10)),
                    ),
                ),
                mod.block(null, [
                    mod.i32.store8(0, 0, mod.local.get(pos, i32), mod.i32.const(0x2D)),
                    mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                ], none),
            ),
            mod.local.set(byte, mod.i32.load8_u(0, 0, mod.i32.add(mod.i32.const(scratch + OFF_RAND), mod.local.get(bi, i32)))),
            mod.local.set(hi, mod.i32.shr_u(mod.local.get(byte, i32), mod.i32.const(4))),
            mod.local.set(lo, mod.i32.and(mod.local.get(byte, i32), mod.i32.const(0x0F))),
            mod.i32.store8(0, 0, mod.local.get(pos, i32), toHex(mod.local.get(hi, i32))),
            mod.i32.store8(1, 0, mod.local.get(pos, i32), toHex(mod.local.get(lo, i32))),
            mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(2))),
            mod.local.set(bi, mod.i32.add(mod.local.get(bi, i32), mod.i32.const(1))),
            mod.br("__uuid_loop", mod.i32.lt_u(mod.local.get(bi, i32), mod.i32.const(16))),
        ], none)),
        mod.local.get(out, i32),
    ], i32);
    mod.addFunction("randomUuid", none, i32, [i32, i32, i32, i32, i32, i32], body);
}

/** Emit pure-WASM `string_repeat(strPtr: i32, count: i32) -> i32` via `memory.copy`. */
function emitWasmStringRepeat(mod: binaryen.Module, emptyStrPtr: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const strPtr = 0, count = 1, len = 2, total = 3, out = 4, i = 5;
    const body = mod.block(null, [
        mod.local.set(len, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
        mod.if(
            mod.i32.or(
                mod.i32.le_s(mod.local.get(count, i32), mod.i32.const(0)),
                mod.i32.eq(mod.local.get(len, i32), mod.i32.const(0)),
            ),
            mod.i32.const(emptyStrPtr),
            mod.block(null, [
                mod.local.set(total, mod.i32.mul(mod.local.get(len, i32), mod.local.get(count, i32))),
                mod.local.set(out, mod.call("__alloc", [mod.i32.add(mod.local.get(total, i32), mod.i32.const(4))], i32)),
                mod.i32.store(0, 0, mod.local.get(out, i32), mod.local.get(total, i32)),
                mod.local.set(i, mod.i32.const(0)),
                mod.loop("__rep_loop", mod.block(null, [
                    mod.mem.copy(
                        mod.i32.add(
                            mod.i32.add(mod.local.get(out, i32), mod.i32.const(4)),
                            mod.i32.mul(mod.local.get(i, i32), mod.local.get(len, i32)),
                        ),
                        mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4)),
                        mod.local.get(len, i32),
                    ),
                    mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                    mod.br("__rep_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(count, i32))),
                ], none)),
                mod.local.get(out, i32),
            ], i32),
        ),
    ], i32);
    mod.addFunction("string_repeat", binaryen.createType([i32, i32]), i32, [i32, i32, i32, i32], body);
}

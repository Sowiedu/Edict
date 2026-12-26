// =============================================================================
// WASI Preview 1 Codegen Target, WASI P2 Component Packaging & Cranelift AOT
// =============================================================================
// Compiles Edict AST modules into standalone WASI Preview 1 core WebAssembly
// binaries with ZERO JS/host imports (only tree-shaken wasi_snapshot_preview1
// syscalls), validates/packages WASI Preview 2 components via wasm-tools,
// compiles to Cranelift native AOT machine code (.cwasm) via wasmtime compile,
// and executes WASI/AOT binaries directly via wasmtime run.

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
import type { EdictModule } from "../ast/nodes.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtins.js";
import { generateWasmBuiltins } from "../builtins/registry.js";
import { typeCheck, type TypedModuleInfo } from "../checker/check.js";
import { type StructuredError, wasmValidationError } from "../errors/structured-errors.js";
import { lowerModule } from "../ir/lower.js";
import { optimize } from "../ir/optimize.js";
import { collectStrings } from "./collect-strings.js";
import {
    collectIRStrings,
    collectUsedWasmBuiltins,
    compileFunctionFromIR,
    generateAllocHelper,
    generateStringEqHelper,
} from "./codegen.js";
import { compileIRExpr } from "./compile-ir-expr.js";
import { normalizeMaxMemoryPages } from "./self-hosted-compiler.js";
import { StringTable } from "./string-table.js";
import { buildAbiManifest, type AbiManifest } from "./ts-bridge.js";
import {
    type CompilationContext,
    type EnumLayout,
    type FunctionSig,
    type RecordLayout,
    FunctionContext,
    edictTypeToWasm,
} from "./types.js";
import { generateWasmArray64Builtins } from "./wasm-array64-builtins.js";
import {
    REGEX_STATIC_NFA_MAP,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    generateRegexExecCompiled,
    generateRegexExecCompiledCls,
    generateRegexExecCompiledLean,
    generateRegexExecCompiledNoLazy,
    selectRegexExecTier,
} from "./wasm-regex-builtins.js";
import { ARRAY_MAGIC, generateStringCmp } from "./wasm-runtime-builtins.js";

// =============================================================================
// Public Types
// =============================================================================

/** Options for compiling an Edict module to a standalone WASI Preview 1 binary. */
export interface WasiCompileOptions {
    /** Maximum WASM memory pages (64 KiB each). Default: 256 (16 MiB). */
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

/** Builtins supported in WASI target (all non-__wasm builtins that have WASI/pure-WASM implementations). */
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
// 1. Pure-WASM WASI Preview 1 Codegen Target
// =============================================================================

/**
 * Compile a validated Edict module AST into a standalone WASI Preview 1
 * WebAssembly binary with zero JavaScript host imports.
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
    const mod = new binaryen.Module();
    const strings = new StringTable();
    const errors: StructuredError[] = [];
    const requestedMaxPages = normalizeMaxMemoryPages(options?.maxMemoryPages);
    const abiManifest = buildAbiManifest(module);

    try {
        // ─── IR Pipeline: lower AST -> optimize -> codegen ────────────
        let typeInfo = options?.typeInfo;
        if (!typeInfo) {
            try {
                typeInfo = typeCheck(module).typeInfo;
            } catch {
                typeInfo = {
                    inferredReturnTypes: new Map(),
                    inferredLetTypes: new Map(),
                    inferredLambdaParamTypes: new Map(),
                    callArgCoercions: new Map(),
                    stringInterpCoercions: new Map(),
                    resolvedCallSiteEffects: new Map(),
                    inferredLiteralTypes: new Map(),
                };
            }
        }
        const irModule = optimize(lowerModule(module, typeInfo));

        // Pre-scan string literals from AST and optimized IR
        for (const def of module.definitions) {
            if (def.kind === "fn") {
                collectStrings(def.body, strings);
            }
            if (def.kind === "const") {
                collectStrings([def.value], strings);
            }
        }
        const staticNfaFeatureMask = collectIRStrings(irModule, strings);

        // Collect all referenced builtins for tree-shaking
        const usedBuiltins = collectUsedWasmBuiltins(irModule, options?.provenSafeNodes);

        // Reject unsupported JS-only host builtins cleanly instead of emitting broken imports
        const unsupportedHostBuiltins: string[] = [];
        for (const name of usedBuiltins) {
            const b = BUILTIN_FUNCTIONS.get(name);
            if (!b) continue;
            if (b.wasmImport[0] === "__wasm") continue;
            if (!WASI_SUPPORTED_HOST_BUILTINS.has(name)) {
                unsupportedHostBuiltins.push(name);
            }
        }
        if (unsupportedHostBuiltins.length > 0) {
            unsupportedHostBuiltins.sort();
            errors.push(
                wasmValidationError(
                    `WASI target does not support host-only builtin(s): ${unsupportedHostBuiltins.join(", ")}`,
                ),
            );
            return { ok: false, errors };
        }

        // Reject non-WASI module-level external imports
        for (const imp of module.imports) {
            if (imp.module !== "wasi_snapshot_preview1") {
                const nonBuiltins = imp.names.filter(n => !BUILTIN_FUNCTIONS.has(n));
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

        // Intern small static error/helper strings ONLY when needed by filesystem/env builtins
        const needsFs =
            usedBuiltins.has("fs_read_file")
            || usedBuiltins.has("fs_write_file")
            || usedBuiltins.has("readFile")
            || usedBuiltins.has("writeFile");
        const needsEmptyStr = needsFs || usedBuiltins.has("env") || usedBuiltins.has("string_repeat");
        let errnoStrs: WasiErrnoStrings | undefined;
        let emptyStrPtr = 0;
        if (needsEmptyStr) {
            emptyStrPtr = strings.intern("").offset;
        }
        if (needsFs) {
            errnoStrs = {
                enoent: strings.intern("ENOENT").offset,
                eacces: strings.intern("EACCES").offset,
                ebadf: strings.intern("EBADF").offset,
                eexist: strings.intern("EEXIST").offset,
                eisdir: strings.intern("EISDIR").offset,
                eperm: strings.intern("EPERM").offset,
                eio: strings.intern("EIO").offset,
                generic: strings.intern("wasi_io_error").offset,
                ok: strings.intern("ok").offset,
                empty: emptyStrPtr,
            };
        }

        // Determine main function and whether _start may call proc_exit(ret)
        const mainFn = irModule.functions.find(f => f.name === "main");
        const mainReturnsInt =
            mainFn !== undefined
            && mainFn.body.length > 0
            && mainFn.resolvedReturnType.kind === "basic"
            && mainFn.resolvedReturnType.name === "Int";

        // Determine minimal tree-shaken set of wasi_snapshot_preview1 syscalls
        const neededSyscalls = computeNeededWasiSyscalls(usedBuiltins, mainReturnsInt);

        // Reserve 128-byte aligned scratch region right after static strings
        const scratchBase = Math.max(8, Math.ceil(strings.totalBytes / 8) * 8);
        const heapStart = scratchBase + SCRATCH_SIZE;

        // Setup linear memory with string data segments
        const segments = strings.toMemorySegments(mod);
        const pages = Math.max(1, Math.ceil(heapStart / 65536));
        const maxPages = Math.max(pages, requestedMaxPages);
        mod.setMemory(pages, maxPages, "memory", segments);

        // Build RecordLayout / EnumLayout registries from IR definitions
        const recordLayouts = new Map<string, RecordLayout>();
        const enumLayouts = new Map<string, EnumLayout>();
        for (const rec of irModule.records) {
            const fields = rec.fields.map((f, i) => ({
                name: f.name,
                offset: i * 8,
                wasmType: edictTypeToWasm(f.resolvedType),
            }));
            recordLayouts.set(rec.name, { fields, totalSize: rec.fields.length * 8 });
        }
        for (const en of irModule.enums) {
            const variants = en.variants.map(v => {
                const fields = v.fields.map((f, i) => ({
                    name: f.name,
                    offset: 8 + i * 8,
                    wasmType: edictTypeToWasm(f.resolvedType),
                }));
                return {
                    name: v.name,
                    tag: v.tag,
                    fields,
                    totalSize: 8 + v.fields.length * 8,
                };
            });
            enumLayouts.set(en.name, { variants });
        }
        if (!enumLayouts.has("Option")) {
            enumLayouts.set("Option", {
                variants: [
                    { name: "None", tag: 0, fields: [], totalSize: 8 },
                    { name: "Some", tag: 1, fields: [{ name: "value", offset: 8, wasmType: binaryen.i32 }], totalSize: 16 },
                ],
            });
        }
        if (!enumLayouts.has("Result")) {
            enumLayouts.set("Result", {
                variants: [
                    { name: "Ok", tag: 0, fields: [{ name: "value", offset: 8, wasmType: binaryen.i32 }], totalSize: 16 },
                    { name: "Err", tag: 1, fields: [{ name: "error", offset: 8, wasmType: binaryen.i32 }], totalSize: 16 },
                ],
            });
        }

        // Bump allocator globals
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));

        // Function signature registry
        const fnSigs = new Map<string, FunctionSig>();
        for (const [name, builtin] of BUILTIN_FUNCTIONS) {
            fnSigs.set(name, {
                returnType: edictTypeToWasm(builtin.type.returnType),
                paramTypes: builtin.type.params.map(p => edictTypeToWasm(p)),
            });
        }
        for (const irFn of irModule.functions) {
            const wasmParamTypes: binaryen.Type[] = [binaryen.i32];
            for (const p of irFn.params) {
                wasmParamTypes.push(edictTypeToWasm(p.resolvedType));
            }
            const returnType = irFn.body.length === 0
                ? binaryen.none
                : edictTypeToWasm(irFn.resolvedReturnType);
            fnSigs.set(irFn.name, { returnType, paramTypes: wasmParamTypes });
        }

        // Function table mapping
        const userFnNames = new Set(irModule.functions.map(f => f.name));
        const wasmFnNames = new Map<string, string>();
        const tableFunctions: string[] = [];
        const fnTableIndices = new Map<string, number>();
        for (const irFn of irModule.functions) {
            let wasmName = irFn.name;
            if (BUILTIN_FUNCTIONS.has(wasmName)) {
                wasmName = `__user_${irFn.name}`;
                while (userFnNames.has(wasmName) || BUILTIN_FUNCTIONS.has(wasmName)) {
                    wasmName = `_${wasmName}`;
                }
            }
            wasmFnNames.set(irFn.name, wasmName);
            fnTableIndices.set(irFn.name, tableFunctions.length);
            tableFunctions.push(wasmName);
        }

        // Emit ONLY tree-shaken wasi_snapshot_preview1 imports
        const sortedSyscalls = [...neededSyscalls].sort();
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

        // Compile constants
        const constGlobals = new Map<string, binaryen.Type>();
        const cc: CompilationContext = {
            mod,
            strings,
            fnSigs,
            errors,
            constGlobals,
            recordLayouts,
            enumLayouts,
            fnTableIndices,
            tableFunctions,
            provenSafeNodes: options?.provenSafeNodes,
        };
        for (const irConst of irModule.constants) {
            const wasmType = edictTypeToWasm(irConst.resolvedType);
            const tmpCtx = new FunctionContext([]);
            const initExpr = compileIRExpr(irConst.value, cc, tmpCtx);
            mod.addGlobal(irConst.name, wasmType, false, initExpr);
            constGlobals.set(irConst.name, wasmType);
        }

        // Compile all IR functions
        for (const irFn of irModule.functions) {
            compileFunctionFromIR(irFn, irModule.functions, wasmFnNames.get(irFn.name)!, cc);
        }

        // Generate internal WASM runtime helpers
        generateAllocHelper(mod);
        generateStringEqHelper(mod);
        if (usedBuiltins.has("__string_cmp")) {
            generateStringCmp(mod);
        }

        // Generate referenced WASM-native builtins (arrays, strings, JSON, crypto, etc.)
        generateWasmBuiltins(mod, usedBuiltins);
        generateWasmArray64Builtins(mod, usedBuiltins);

        const hasDynamicRegex = Object.keys(REGEX_STATIC_NFA_MAP).some(name => usedBuiltins.has(name));
        const hasStaticRegexNfa = Array.from(WASM_NATIVE_REGEX_NFA_GENERATORS.keys()).some(name => usedBuiltins.has(name));
        if (hasStaticRegexNfa && !hasDynamicRegex) {
            const tier = selectRegexExecTier(staticNfaFeatureMask, false);
            if (tier === 0) generateRegexExecCompiledLean(mod);
            else if (tier === 1) generateRegexExecCompiledCls(mod);
            else if (tier === 2) generateRegexExecCompiledNoLazy(mod);
            else generateRegexExecCompiled(mod);
        }
        for (const [nfaName, genFn] of WASM_NATIVE_REGEX_NFA_GENERATORS) {
            if (usedBuiltins.has(nfaName)) {
                genFn(mod);
            }
        }

        // Generate pure-WASM / WASI implementations for all referenced host-kind builtins
        emitWasiAndRuntimeBuiltins(mod, usedBuiltins, scratchBase, emptyStrPtr, errnoStrs);

        // Build function table if indirect calls or user functions exist
        mod.addTable("__fn_table", tableFunctions.length, tableFunctions.length);
        if (tableFunctions.length > 0) {
            mod.addActiveElementSegment("__fn_table", "__fn_elems", tableFunctions, mod.i32.const(0));
        }

        // Emit WASI Preview 1 command entrypoint: `_start() -> ()`
        emitWasiStartFunction(mod, mainFn, wasmFnNames, mainReturnsInt);

        // Preserve user function exports (`main` and `export: true`) if requested
        if (options?.preserveExports !== false) {
            const exportedNames = new Set<string>(["_start"]);
            for (const irFn of irModule.functions) {
                if (irFn.name !== "main" && irFn.export !== true) continue;
                if (exportedNames.has(irFn.name)) continue;
                exportedNames.add(irFn.name);

                const userParamTypes = irFn.params.map(p => edictTypeToWasm(p.resolvedType));
                const wrapperParamType = userParamTypes.length > 0
                    ? binaryen.createType(userParamTypes)
                    : binaryen.none;
                const returnType = irFn.body.length === 0
                    ? binaryen.none
                    : edictTypeToWasm(irFn.resolvedReturnType);
                const callArgs: binaryen.ExpressionRef[] = [
                    mod.i32.const(0),
                    ...userParamTypes.map((wt, i) => mod.local.get(i, wt)),
                ];
                const wrapperName = `__export_${irFn.name}`;
                const targetWasmName = wasmFnNames.get(irFn.name) ?? irFn.name;
                mod.addFunction(
                    wrapperName,
                    wrapperParamType,
                    returnType,
                    [],
                    mod.call(targetWasmName, callArgs, returnType),
                );
                mod.addFunctionExport(wrapperName, irFn.name);
            }
        }

        if (errors.length > 0) {
            return { ok: false, errors };
        }

        const wat = options?.emitWat ? mod.emitText() : undefined;
        const wasm = mod.emitBinary();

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
// Internal Helpers - Syscall Tree-Shaking, Import Inspection, Shell Quoting
// =============================================================================

function shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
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

// =============================================================================
// _start Entrypoint Emission
// =============================================================================

function emitWasiStartFunction(
    mod: binaryen.Module,
    mainFn: import("../ir/types.js").IRFunction | undefined,
    wasmFnNames: ReadonlyMap<string, string>,
    mainReturnsInt: boolean,
): void {
    if (!mainFn) {
        mod.addFunction("_start", binaryen.none, binaryen.none, [], mod.nop());
        mod.addFunctionExport("_start", "_start");
        return;
    }

    const targetName = wasmFnNames.get("main") ?? "main";
    const returnType = mainFn.body.length === 0
        ? binaryen.none
        : edictTypeToWasm(mainFn.resolvedReturnType);
    const callMain = mod.call(targetName, [mod.i32.const(0)], returnType);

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
    const f64 = binaryen.f64;
    const none = binaryen.none;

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
        // param 0: strPtr (i32)
        const body = mod.call(
            "__wasi_write_all",
            [
                mod.i32.const(1),
                mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)),
                mod.i32.load(0, 0, mod.local.get(0, i32)),
            ],
            i32,
        );
        mod.addFunction("stdout_write", binaryen.createType([i32]), i32, [], body);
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
        mod.addFunction("stderr_write", binaryen.createType([i32]), i32, [], body);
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
        mod.addFunction("print", binaryen.createType([i32]), i32, [], body);
    }

    // ── println(s: String) -> String (single 2-iovec batched fd_write) ─
    if (used.has("println")) {
        // param 0: strPtr; local 1: len; local 2: err; local 3: nwritten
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
                    // Handle rare partial write cleanly without double-writing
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
        mod.addFunction("println", binaryen.createType([i32]), i32, [i32, i32, i32], body);
    }

    // ── stdin_read_all() -> String ────────────────────────────────────
    if (used.has("stdin_read_all")) {
        // Reads fd=0 in 64 KiB chunks with exponential doubling via memory.copy
        const body = mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(65536)], i32);
        mod.addFunction("stdin_read_all", none, i32, [], body);
    }

    // ── cli_args() -> Array<String> ───────────────────────────────────
    if (used.has("cli_args")) {
        emitCliArgs(mod, scratch);
    }

    // ── env_get(name: String) -> Option<String> & env(name) -> String ─
    if (used.has("env_get") || used.has("env")) {
        emitEnvLookupHelper(mod, scratch);
    }
    if (used.has("env_get")) {
        // param 0: namePtr -> returns Option<String> (None: tag 0; Some(s): tag 1, offset 8 = strPtr)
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
        mod.addFunction("env_get", binaryen.createType([i32]), i32, [i32, i32], body);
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
        mod.addFunction("env", binaryen.createType([i32]), i32, [i32], body);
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
        mod.addFunction(fnName, none, i64, [i32], body);
    };
    if (used.has("clock_now_ms")) emitClockMsFn("clock_now_ms");
    if (used.has("now")) emitClockMsFn("now");

    // ── fs_read_file(path) -> Result<String, String> & readFile ───────
    if (used.has("fs_read_file") && errnoStrs) {
        emitFsReadFile(mod, "fs_read_file", scratch);
    }
    if (used.has("readFile") && errnoStrs) {
        emitFsReadFile(mod, "readFile", scratch);
    }

    // ── fs_write_file(path, content) -> Result<Int, String> & writeFile
    if (used.has("fs_write_file") && errnoStrs) {
        emitFsWriteFile(mod, "fs_write_file", scratch, false, errnoStrs.ok);
    }
    if (used.has("writeFile") && errnoStrs) {
        emitFsWriteFile(mod, "writeFile", scratch, true, errnoStrs.ok);
    }

    // ── proc_exit(code: Int) -> Void & exit(code: Int) -> Int ─────────
    if (used.has("proc_exit")) {
        mod.addFunction(
            "proc_exit",
            binaryen.createType([i32]),
            none,
            [],
            mod.call("__wasi_proc_exit", [mod.local.get(0, i32)], none),
        );
    }
    if (used.has("exit")) {
        mod.addFunction(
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
    }
    if (used.has("randomFloat")) {
        emitWasiRandomFloat(mod, scratch);
    }
    if (used.has("randomUuid")) {
        emitWasiRandomUuid(mod, scratch);
    }

    // ── Pure inline WASM replacements for host-kind stdlib builtins ───
    if (used.has("toString")) {
        mod.addFunction("toString", binaryen.createType([i32]), i32, [], mod.local.get(0, i32));
    }
    if (used.has("string_repeat")) {
        emitWasmStringRepeat(mod, emptyStrPtr);
    }
    if (used.has("isSome")) {
        mod.addFunction(
            "isSome",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
        );
    }
    if (used.has("isNone")) {
        mod.addFunction(
            "isNone",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)),
        );
    }
    if (used.has("unwrap")) {
        mod.addFunction(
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
        mod.addFunction(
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
        mod.addFunction(
            "isOk",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)),
        );
    }
    if (used.has("isErr")) {
        mod.addFunction(
            "isErr",
            binaryen.createType([i32]),
            i32,
            [],
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)),
        );
    }
    if (used.has("unwrapOk")) {
        mod.addFunction(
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
        mod.addFunction(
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
        mod.addFunction(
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
        mod.addFunction(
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

    // Keep unused f64 reference clean
    void f64;
}

/**
 * Emit `__wasi_write_all(fd: i32, ptr: i32, len: i32) -> i32`.
 * Writes all `len` bytes in batched single-iovec `fd_write` syscalls (usually 1 syscall).
 * Returns total bytes written (or negative `-errno` on syscall error).
 */
function emitWasiWriteAllHelper(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    // params: 0=fd, 1=ptr, 2=len; locals: 3=written, 4=err, 5=n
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
    // params: 0=fd, 1=initialCap
    // locals: 2=cap, 3=buf, 4=total, 5=err, 6=n, 7=newCap, 8=newBuf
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
                // Grow buffer exponentially when full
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
                // iov = { buf + 4 + total, cap - total }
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
    // locals: 0=err, 1=argc, 2=bufSize, 3=argvPtr, 4=argvBuf, 5=arrBase, 6=arrPtr,
    //         7=userCount, 8=i, 9=cstr, 10=slen, 11=strPtr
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
                    // strlen(cstr)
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
    // param 0: namePtr
    // locals: 1=nameLen, 2=err, 3=count, 4=bufSize, 5=envPtrs, 6=envBuf,
    //         7=i, 8=entry, 9=j, 10=matched, 11=valStart, 12=valLen, 13=result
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
                    // Check entry[0..nameLen-1] == name[0..nameLen-1] and entry[nameLen] == '='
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
    // params: 0=pathPtr, 1=oflags, 2=rightsBase (i64), 3=outFdPtr
    // locals: 4=fd, 5=preErr, 6=preLen, 7=preBuf, 8=pathData, 9=pathLen,
    //         10=relPtr, 11=relLen, 12=openErr, 13=lastErr, 14=isAbs, 15=j, 16=match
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
                // Only consider PREOPENTYPE_DIR (tag == 0)
                mod.if(
                    mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(scratch + OFF_NBYTES)), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(preLen, mod.i32.load(0, 0, mod.i32.const(scratch + OFF_SIZE2))),
                        mod.if(
                            mod.i32.eq(mod.local.get(isAbs, i32), mod.i32.const(0)),
                            // Relative path: strip optional leading "./"
                            mod.block(null, [
                                mod.local.set(relPtr, mod.local.get(pathData, i32)),
                                mod.local.set(relLen, mod.local.get(pathLen, i32)),
                                mod.if(
                                    mod.i32.and(
                                        mod.i32.ge_u(mod.local.get(relLen, i32), mod.i32.const(2)),
                                        mod.i32.and(
                                            mod.i32.eq(mod.i32.load8_u(0, 0, mod.local.get(relPtr, i32)), mod.i32.const(0x2E)), // '.'
                                            mod.i32.eq(mod.i32.load8_u(1, 0, mod.local.get(relPtr, i32)), mod.i32.const(0x2F)), // '/'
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
                                            mod.i32.const(1), // SYMLINK_FOLLOW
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
                            // Absolute path: match against preopen dir name prefix
                            mod.block(null, [
                                mod.local.set(preBuf, mod.call("__alloc", [mod.i32.add(mod.local.get(preLen, i32), mod.i32.const(1))], i32)),
                                mod.drop(
                                    mod.call(
                                        "__wasi_fd_prestat_dir_name",
                                        [mod.local.get(fd, i32), mod.local.get(preBuf, i32), mod.local.get(preLen, i32)],
                                        i32,
                                    ),
                                ),
                                // Strip trailing NUL or '/' (except root "/")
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
                                        // If preopen != "/", next byte in path must be '/'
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
                                        // Skip leading '/'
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
    // param 0: pathPtr
    // locals: 1=err, 2=fd, 3=initCap, 4=strPtr, 5=res, 6=statSize (i64)
    const pathPtr = 0, err = 1, fd = 2, initCap = 3, strPtr = 4, res = 5, statSize = 6;

    // RIGHT_FD_READ (1<<1 = 2) | RIGHT_FD_FILESTAT_GET (1<<21 = 2097152) = 2097154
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
    // params: 0=pathPtr, 1=contentPtr
    // locals: 2=err, 3=fd, 4=written, 5=res
    const pathPtr = 0, contentPtr = 1, err = 2, fd = 3, written = 4, res = 5;

    // oflags: O_CREAT (1) | O_TRUNC (8) = 9; rights: RIGHT_FD_WRITE (1<<6 = 64)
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
    // locals: 0=out, 1=bi, 2=pos, 3=byte, 4=hi, 5=lo
    const out = 0, bi = 1, pos = 2, byte = 3, hi = 4, lo = 5;
    const toHex = (nib: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.if(
            mod.i32.lt_u(nib, mod.i32.const(10)),
            mod.i32.add(nib, mod.i32.const(0x30)),
            mod.i32.add(nib, mod.i32.const(0x57)),
        );

    const body = mod.block(null, [
        mod.drop(mod.call("__wasi_random_get", [mod.i32.const(scratch + OFF_RAND), mod.i32.const(16)], i32)),
        // Set version 4 and RFC 4122 variant bits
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
            // Insert '-' before byte indices 4, 6, 8, 10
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

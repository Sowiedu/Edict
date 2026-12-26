// =============================================================================
// WASI Preview 2 HTTP Components (wasi:http/proxy@0.2.0 + outgoing-handler)
// =============================================================================
// Compiles Edict AST modules into genuine WASI Preview 2 WebAssembly components
// targeting:
//   1. `wasi:http/proxy@0.2.0` (`compileToWasiHttpServer`) — native HTTP server
//      components runnable directly under `wasmtime serve` (and Cranelift AOT
//      `wasmtime serve --allow-precompiled <component.cwasm>`).
//   2. `wasi:cli/run@0.2.0` + `wasi:http/outgoing-handler@0.2.0`
//      (`compileToWasiHttpClient`) — native HTTP client / CLI components
//      runnable directly under `wasmtime run -S http` (and Cranelift AOT
//      `wasmtime run --allow-precompiled -S http <component.cwasm>`).
//
// Zero Node.js, zero JavaScript runtime, and zero TypeScript inside the guest.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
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
import type { IRFunction, IRModule } from "../ir/types.js";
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
import type { RunWasiResult } from "./wasi-target.js";

// =============================================================================
// Public Types
// =============================================================================

/** Common options shared by WASI Preview 2 HTTP component compilation targets. */
export interface WasiHttpComponentBaseOptions {
    /** Maximum WASM memory pages (64 KiB each). Default: 256 (16 MiB). */
    maxMemoryPages?: number;
    /** Optional precomputed type-checker side-table from `check()` or `typeCheck()`. */
    typeInfo?: TypedModuleInfo;
    /** AST node IDs statically proven safe for bounds-check elimination. */
    provenSafeNodes?: ReadonlySet<string>;
    /** Also compile the WASI P2 component into a Cranelift AOT `.cwasm` binary via `wasmtime compile`. Default: false. */
    compileAot?: boolean;
    /** Cranelift optimization level when `compileAot: true` (`0`, `1`, `2`, `s`). Default: `"2"`. */
    optLevel?: "0" | "1" | "2" | "s";
    /** Optional cross-compilation target triple passed to `wasmtime compile --target`. */
    target?: string;
    /** Optional file path to write the validated WASI Preview 2 component `.wasm`. */
    outputPath?: string;
    /** Optional file path to write the precompiled Cranelift AOT `.cwasm` artifact. */
    cwasmOutputPath?: string;
    /** Emit core module WAT text alongside the component binary. Default: false. */
    emitWat?: boolean;
    /** Override path to the `wasm-tools` CLI binary. Default: `"wasm-tools"`. */
    wasmToolsBin?: string;
    /** Override path to the `wasmtime` CLI binary. Default: `"wasmtime"`. */
    wasmtimeBin?: string;
}

/** Options for compiling an Edict HTTP server module into a `wasi:http/proxy@0.2.0` component. */
export interface WasiHttpServerOptions extends WasiHttpComponentBaseOptions {
    /**
     * Name of the Edict handler function to bind to `wasi:http/incoming-handler@0.2.0#handle`.
     * Defaults to the first matching function among `"handle_request"`, `"handle"`, or `"main"`.
     */
    handlerName?: string;
    /** Default HTTP status code when the handler returns a plain `String` or omits `status`. Default: `200`. */
    defaultStatus?: number;
    /** Default `content-type` response header when omitted. Default: `"text/plain; charset=utf-8"`. */
    defaultContentType?: string;
}

/** Successful result from `compileToWasiHttpServer()`. */
export interface WasiHttpServerSuccess {
    ok: true;
    /** Validated WASI Preview 2 `wasi:http/proxy@0.2.0` component binary bytes. */
    component: Uint8Array;
    /** Underlying core WebAssembly module bytes before component wrapping. */
    coreWasm: Uint8Array;
    /** Precompiled Cranelift AOT `.cwasm` bytes when `compileAot: true`. */
    cwasm?: Uint8Array;
    /** Resolved Edict handler function bound to `wasi:http/incoming-handler@0.2.0#handle`. */
    handlerName: string;
    /** Whether the handler returns a plain `String` or an HTTP response record. */
    responseKind: "string" | "record";
    /** Sorted list of WASI Preview 2 interfaces imported by the component. */
    wasiInterfaces: string[];
    /** Deterministic ABI manifest for the Edict module's exported functions. */
    abiManifest: AbiManifest;
    /** Always `true` after `wasm-tools validate --features component-model` passes. */
    validated: true;
    /** Path where the `.wasm` component was written, if requested. */
    outputPath?: string;
    /** Path where the `.cwasm` AOT artifact was written, if requested. */
    cwasmOutputPath?: string;
    /** Wall-clock milliseconds spent in `wasmtime compile`, when `compileAot: true`. */
    aotCompileDurationMs?: number;
    /** Optional core WASM WAT text when `emitWat: true`. */
    wat?: string;
}

/** Failure result from `compileToWasiHttpServer()`. */
export interface WasiHttpServerFailure {
    ok: false;
    /** Structured failure category. */
    error:
        | "compile_failed"
        | "handler_not_found"
        | "invalid_handler_signature"
        | "wasm_tools_not_found"
        | "component_encode_failed"
        | "wasmtime_not_found"
        | "aot_compile_failed";
    /** Diagnostic detail describing the failure. */
    message: string;
    /** Underlying Edict structured errors when `error === "compile_failed"`. */
    errors?: StructuredError[];
}

/** Result of `compileToWasiHttpServer()`. */
export type WasiHttpServerResult = WasiHttpServerSuccess | WasiHttpServerFailure;

/** Options for compiling an Edict module into a WASI Preview 2 HTTP client component (`wasmtime run -S http`). */
export type WasiHttpClientOptions = WasiHttpComponentBaseOptions;

/** Successful result from `compileToWasiHttpClient()`. */
export interface WasiHttpClientSuccess {
    ok: true;
    /** Validated WASI Preview 2 command + `wasi:http/outgoing-handler@0.2.0` component binary bytes. */
    component: Uint8Array;
    /** Underlying core WebAssembly module bytes before component wrapping. */
    coreWasm: Uint8Array;
    /** Precompiled Cranelift AOT `.cwasm` bytes when `compileAot: true`. */
    cwasm?: Uint8Array;
    /** Sorted list of WASI Preview 2 interfaces imported by the component. */
    wasiInterfaces: string[];
    /** Deterministic ABI manifest for the Edict module's exported functions. */
    abiManifest: AbiManifest;
    /** Always `true` after `wasm-tools validate --features component-model` passes. */
    validated: true;
    /** Path where the `.wasm` component was written, if requested. */
    outputPath?: string;
    /** Path where the `.cwasm` AOT artifact was written, if requested. */
    cwasmOutputPath?: string;
    /** Wall-clock milliseconds spent in `wasmtime compile`, when `compileAot: true`. */
    aotCompileDurationMs?: number;
    /** Optional core WASM WAT text when `emitWat: true`. */
    wat?: string;
}

/** Failure result from `compileToWasiHttpClient()`. */
export interface WasiHttpClientFailure {
    ok: false;
    /** Structured failure category. */
    error:
        | "compile_failed"
        | "wasm_tools_not_found"
        | "component_encode_failed"
        | "wasmtime_not_found"
        | "aot_compile_failed";
    /** Diagnostic detail describing the failure. */
    message: string;
    /** Underlying Edict structured errors when `error === "compile_failed"`. */
    errors?: StructuredError[];
}

/** Result of `compileToWasiHttpClient()`. */
export type WasiHttpClientResult = WasiHttpClientSuccess | WasiHttpClientFailure;

/** Options for executing a WASI Preview 2 HTTP client component via `wasmtime run -S http`. */
export interface RunWasiHttpClientOptions {
    /** CLI arguments forwarded to the guest program. */
    args?: string[];
    /** Environment variables exposed to the guest via `--env KEY=VAL`. */
    env?: Record<string, string>;
    /** Standard input payload piped into the guest process. */
    stdin?: string | Uint8Array;
    /** Force `--allow-precompiled` mode. Auto-detected from binary header when omitted. */
    precompiled?: boolean;
    /** Execution timeout in milliseconds. Default: 30_000. */
    timeoutMs?: number;
    /** Override path to the `wasmtime` CLI binary. Default: `"wasmtime"`. */
    wasmtimeBin?: string;
}

/** Options for launching a live `wasmtime serve` instance for a WASI HTTP server component. */
export interface StartWasiHttpServerOptions {
    /** Bind host address. Default: `"127.0.0.1"`. */
    host?: string;
    /** TCP port to bind to. Default: `0` (automatically picks an available ephemeral port). */
    port?: number;
    /** Force `--allow-precompiled` mode for `.cwasm` artifacts. Auto-detected when omitted. */
    precompiled?: boolean;
    /** Environment variables passed via `--env KEY=VAL`. */
    env?: Record<string, string>;
    /** Startup readiness timeout in milliseconds. Default: 10_000. */
    startupTimeoutMs?: number;
    /** Override path to the `wasmtime` CLI binary. Default: `"wasmtime"`. */
    wasmtimeBin?: string;
}

/** Handle to a running `wasmtime serve` HTTP server process. */
export interface WasiHttpServerHandle {
    /** Base URL where `wasmtime serve` is listening (e.g. `"http://127.0.0.1:54321"`). */
    url: string;
    /** Bound host address. */
    host: string;
    /** Bound TCP port. */
    port: number;
    /** Underlying `wasmtime serve` child process. */
    process: ChildProcess;
    /** Gracefully stops `wasmtime serve` and removes temporary files. */
    stop(): Promise<void>;
}

// =============================================================================
// Standard WASI 0.2.0 WIT Package Definitions
// =============================================================================

const WIT_IO_0_2_0 = `package wasi:io@0.2.0;

interface error {
    resource error {
        to-debug-string: func() -> string;
    }
}

interface poll {
    resource pollable {
        ready: func() -> bool;
        block: func();
    }
    poll: func(in: list<borrow<pollable>>) -> list<u32>;
}

interface streams {
    use error.{error};
    use poll.{pollable};

    variant stream-error {
        last-operation-failed(error),
        closed,
    }

    resource input-stream {
        read: func(len: u64) -> result<list<u8>, stream-error>;
        blocking-read: func(len: u64) -> result<list<u8>, stream-error>;
        skip: func(len: u64) -> result<u64, stream-error>;
        blocking-skip: func(len: u64) -> result<u64, stream-error>;
        subscribe: func() -> pollable;
    }

    resource output-stream {
        check-write: func() -> result<u64, stream-error>;
        write: func(contents: list<u8>) -> result<_, stream-error>;
        blocking-write-and-flush: func(contents: list<u8>) -> result<_, stream-error>;
        flush: func() -> result<_, stream-error>;
        blocking-flush: func() -> result<_, stream-error>;
        subscribe: func() -> pollable;
        write-zeroes: func(len: u64) -> result<_, stream-error>;
        blocking-write-zeroes-and-flush: func(len: u64) -> result<_, stream-error>;
        splice: func(src: borrow<input-stream>, len: u64) -> result<u64, stream-error>;
        blocking-splice: func(src: borrow<input-stream>, len: u64) -> result<u64, stream-error>;
    }
}
`;

const WIT_CLOCKS_0_2_0 = `package wasi:clocks@0.2.0;

interface monotonic-clock {
    use wasi:io/poll@0.2.0.{pollable};
    type instant = u64;
    type duration = u64;
    now: func() -> instant;
    resolution: func() -> duration;
    subscribe-instant: func(when: instant) -> pollable;
    subscribe-duration: func(when: duration) -> pollable;
}

interface wall-clock {
    record datetime {
        seconds: u64,
        nanoseconds: u32,
    }
    now: func() -> datetime;
    resolution: func() -> datetime;
}
`;

const WIT_RANDOM_0_2_0 = `package wasi:random@0.2.0;

interface random {
    get-random-bytes: func(len: u64) -> list<u8>;
    get-random-u64: func() -> u64;
}
`;

const WIT_CLI_0_2_0 = `package wasi:cli@0.2.0;

interface environment {
    get-environment: func() -> list<tuple<string, string>>;
    get-arguments: func() -> list<string>;
    initial-cwd: func() -> option<string>;
}

interface exit {
    exit: func(status: result);
}

interface stdin {
    use wasi:io/streams@0.2.0.{input-stream};
    get-stdin: func() -> input-stream;
}

interface stdout {
    use wasi:io/streams@0.2.0.{output-stream};
    get-stdout: func() -> output-stream;
}

interface stderr {
    use wasi:io/streams@0.2.0.{output-stream};
    get-stderr: func() -> output-stream;
}

interface run {
    run: func() -> result;
}
`;

const WIT_HTTP_0_2_0 = `package wasi:http@0.2.0;

interface types {
    use wasi:clocks/monotonic-clock@0.2.0.{duration};
    use wasi:io/streams@0.2.0.{input-stream, output-stream};
    use wasi:io/error@0.2.0.{error as io-error};
    use wasi:io/poll@0.2.0.{pollable};

    variant method {
        get,
        head,
        post,
        put,
        delete,
        connect,
        options,
        trace,
        patch,
        other(string),
    }

    variant scheme {
        HTTP,
        HTTPS,
        other(string),
    }

    record DNS-error-payload {
        rcode: option<string>,
        info-code: option<u16>,
    }

    record TLS-alert-received-payload {
        alert-id: option<u8>,
        alert-message: option<string>,
    }

    record field-size-payload {
        field-name: option<string>,
        field-size: option<u32>,
    }

    variant error-code {
        DNS-timeout,
        DNS-error(DNS-error-payload),
        destination-not-found,
        destination-unavailable,
        destination-IP-prohibited,
        destination-IP-unroutable,
        connection-refused,
        connection-terminated,
        connection-timeout,
        connection-read-timeout,
        connection-write-timeout,
        connection-limit-reached,
        TLS-protocol-error,
        TLS-certificate-error,
        TLS-alert-received(TLS-alert-received-payload),
        HTTP-request-denied,
        HTTP-request-length-required,
        HTTP-request-body-size(option<u64>),
        HTTP-request-method-invalid,
        HTTP-request-URI-invalid,
        HTTP-request-URI-too-long,
        HTTP-request-header-section-size(option<u32>),
        HTTP-request-header-size(option<field-size-payload>),
        HTTP-request-trailer-section-size(option<u32>),
        HTTP-request-trailer-size(field-size-payload),
        HTTP-response-incomplete,
        HTTP-response-header-section-size(option<u32>),
        HTTP-response-header-size(field-size-payload),
        HTTP-response-body-size(option<u64>),
        HTTP-response-trailer-section-size(option<u32>),
        HTTP-response-trailer-size(field-size-payload),
        HTTP-response-transfer-coding(option<string>),
        HTTP-response-content-coding(option<string>),
        HTTP-response-timeout,
        HTTP-upgrade-failed,
        HTTP-protocol-error,
        loop-detected,
        configuration-error,
        internal-error(option<string>),
    }

    variant header-error {
        invalid-syntax,
        forbidden,
        immutable,
    }

    type field-key = string;
    type field-value = list<u8>;

    resource fields {
        constructor();
        from-list: static func(entries: list<tuple<field-key, field-value>>) -> result<fields, header-error>;
        get: func(name: field-key) -> list<field-value>;
        has: func(name: field-key) -> bool;
        set: func(name: field-key, value: list<field-value>) -> result<_, header-error>;
        delete: func(name: field-key) -> result<_, header-error>;
        append: func(name: field-key, value: field-value) -> result<_, header-error>;
        entries: func() -> list<tuple<field-key, field-value>>;
        clone: func() -> fields;
    }

    type headers = fields;
    type trailers = fields;

    resource incoming-request {
        method: func() -> method;
        path-with-query: func() -> option<string>;
        scheme: func() -> option<scheme>;
        authority: func() -> option<string>;
        headers: func() -> headers;
        consume: func() -> result<incoming-body>;
    }

    resource outgoing-request {
        constructor(headers: headers);
        body: func() -> result<outgoing-body>;
        method: func() -> method;
        set-method: func(method: method) -> result;
        path-with-query: func() -> option<string>;
        set-path-with-query: func(path-with-query: option<string>) -> result;
        scheme: func() -> option<scheme>;
        set-scheme: func(scheme: option<scheme>) -> result;
        authority: func() -> option<string>;
        set-authority: func(authority: option<string>) -> result;
        headers: func() -> headers;
    }

    resource request-options {
        constructor();
        connect-timeout: func() -> option<duration>;
        set-connect-timeout: func(duration: option<duration>) -> result;
        first-byte-timeout: func() -> option<duration>;
        set-first-byte-timeout: func(duration: option<duration>) -> result;
        between-bytes-timeout: func() -> option<duration>;
        set-between-bytes-timeout: func(duration: option<duration>) -> result;
    }

    resource response-outparam {
        set: static func(
            param: response-outparam,
            response: result<outgoing-response, error-code>,
        );
    }

    type status-code = u16;

    resource incoming-response {
        status: func() -> status-code;
        headers: func() -> headers;
        consume: func() -> result<incoming-body>;
    }

    resource incoming-body {
        %stream: func() -> result<input-stream>;
        finish: static func(this: incoming-body) -> future-trailers;
    }

    resource future-trailers {
        subscribe: func() -> pollable;
        get: func() -> option<result<result<option<trailers>, error-code>>>;
    }

    resource outgoing-response {
        constructor(headers: headers);
        status-code: func() -> status-code;
        set-status-code: func(status-code: status-code) -> result;
        headers: func() -> headers;
        body: func() -> result<outgoing-body>;
    }

    resource outgoing-body {
        write: func() -> result<output-stream>;
        finish: static func(this: outgoing-body, trailers: option<trailers>) -> result<_, error-code>;
    }

    resource future-incoming-response {
        subscribe: func() -> pollable;
        get: func() -> option<result<result<incoming-response, error-code>>>;
    }

    http-error-code: func(err: borrow<io-error>) -> option<error-code>;
}

interface incoming-handler {
    use types.{incoming-request, response-outparam};
    handle: func(request: incoming-request, response-out: response-outparam);
}

interface outgoing-handler {
    use types.{outgoing-request, request-options, future-incoming-response, error-code};
    handle: func(request: outgoing-request, options: option<request-options>) -> result<future-incoming-response, error-code>;
}

world proxy {
    import wasi:clocks/monotonic-clock@0.2.0;
    import wasi:clocks/wall-clock@0.2.0;
    import wasi:random/random@0.2.0;
    import wasi:io/error@0.2.0;
    import wasi:io/poll@0.2.0;
    import wasi:io/streams@0.2.0;
    import wasi:cli/stdout@0.2.0;
    import wasi:cli/stderr@0.2.0;
    import types;
    import outgoing-handler;
    export incoming-handler;
}
`;

const WIT_HTTP_CLIENT_WORLD = `package edict:http-client@0.1.0;

world http-client {
    import wasi:clocks/monotonic-clock@0.2.0;
    import wasi:clocks/wall-clock@0.2.0;
    import wasi:random/random@0.2.0;
    import wasi:io/error@0.2.0;
    import wasi:io/poll@0.2.0;
    import wasi:io/streams@0.2.0;
    import wasi:cli/environment@0.2.0;
    import wasi:cli/exit@0.2.0;
    import wasi:cli/stdin@0.2.0;
    import wasi:cli/stdout@0.2.0;
    import wasi:cli/stderr@0.2.0;
    import wasi:http/types@0.2.0;
    import wasi:http/outgoing-handler@0.2.0;
    export wasi:cli/run@0.2.0;
}
`;

// =============================================================================
// WASI Preview 2 Canonical ABI Import Registry
// =============================================================================

interface WasiP2ImportDef {
    internalName: string;
    module: string;
    name: string;
    params: binaryen.Type[];
    result: binaryen.Type;
}

const WASI_P2_IMPORTS: Record<string, WasiP2ImportDef> = {
    // wasi:io/error@0.2.0
    io_error_drop: {
        internalName: "__p2_error_drop",
        module: "wasi:io/error@0.2.0",
        name: "[resource-drop]error",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    // wasi:io/poll@0.2.0
    io_pollable_block: {
        internalName: "__p2_pollable_block",
        module: "wasi:io/poll@0.2.0",
        name: "[method]pollable.block",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    io_pollable_drop: {
        internalName: "__p2_pollable_drop",
        module: "wasi:io/poll@0.2.0",
        name: "[resource-drop]pollable",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    // wasi:io/streams@0.2.0
    io_input_blocking_read: {
        internalName: "__p2_input_blocking_read",
        module: "wasi:io/streams@0.2.0",
        name: "[method]input-stream.blocking-read",
        params: [binaryen.i32, binaryen.i64, binaryen.i32],
        result: binaryen.none,
    },
    io_input_drop: {
        internalName: "__p2_input_stream_drop",
        module: "wasi:io/streams@0.2.0",
        name: "[resource-drop]input-stream",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    io_output_blocking_write_and_flush: {
        internalName: "__p2_output_blocking_write_and_flush",
        module: "wasi:io/streams@0.2.0",
        name: "[method]output-stream.blocking-write-and-flush",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    io_output_drop: {
        internalName: "__p2_output_stream_drop",
        module: "wasi:io/streams@0.2.0",
        name: "[resource-drop]output-stream",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    // wasi:clocks/wall-clock@0.2.0
    wall_clock_now: {
        internalName: "__p2_wall_clock_now",
        module: "wasi:clocks/wall-clock@0.2.0",
        name: "now",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    // wasi:random/random@0.2.0
    random_get_u64: {
        internalName: "__p2_random_u64",
        module: "wasi:random/random@0.2.0",
        name: "get-random-u64",
        params: [],
        result: binaryen.i64,
    },
    // wasi:cli/*@0.2.0
    cli_get_stdin: {
        internalName: "__p2_get_stdin",
        module: "wasi:cli/stdin@0.2.0",
        name: "get-stdin",
        params: [],
        result: binaryen.i32,
    },
    cli_get_stdout: {
        internalName: "__p2_get_stdout",
        module: "wasi:cli/stdout@0.2.0",
        name: "get-stdout",
        params: [],
        result: binaryen.i32,
    },
    cli_get_stderr: {
        internalName: "__p2_get_stderr",
        module: "wasi:cli/stderr@0.2.0",
        name: "get-stderr",
        params: [],
        result: binaryen.i32,
    },
    cli_get_arguments: {
        internalName: "__p2_get_arguments",
        module: "wasi:cli/environment@0.2.0",
        name: "get-arguments",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    cli_get_environment: {
        internalName: "__p2_get_environment",
        module: "wasi:cli/environment@0.2.0",
        name: "get-environment",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    cli_exit: {
        internalName: "__p2_cli_exit",
        module: "wasi:cli/exit@0.2.0",
        name: "exit",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    // wasi:http/types@0.2.0
    http_fields_new: {
        internalName: "__p2_fields_new",
        module: "wasi:http/types@0.2.0",
        name: "[constructor]fields",
        params: [],
        result: binaryen.i32,
    },
    http_fields_append: {
        internalName: "__p2_fields_append",
        module: "wasi:http/types@0.2.0",
        name: "[method]fields.append",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_req_method: {
        internalName: "__p2_in_req_method",
        module: "wasi:http/types@0.2.0",
        name: "[method]incoming-request.method",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_req_path: {
        internalName: "__p2_in_req_path",
        module: "wasi:http/types@0.2.0",
        name: "[method]incoming-request.path-with-query",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_req_consume: {
        internalName: "__p2_in_req_consume",
        module: "wasi:http/types@0.2.0",
        name: "[method]incoming-request.consume",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_req_drop: {
        internalName: "__p2_in_req_drop",
        module: "wasi:http/types@0.2.0",
        name: "[resource-drop]incoming-request",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_body_stream: {
        internalName: "__p2_in_body_stream",
        module: "wasi:http/types@0.2.0",
        name: "[method]incoming-body.stream",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_body_drop: {
        internalName: "__p2_in_body_drop",
        module: "wasi:http/types@0.2.0",
        name: "[resource-drop]incoming-body",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    http_outgoing_resp_new: {
        internalName: "__p2_out_resp_new",
        module: "wasi:http/types@0.2.0",
        name: "[constructor]outgoing-response",
        params: [binaryen.i32],
        result: binaryen.i32,
    },
    http_outgoing_resp_set_status: {
        internalName: "__p2_out_resp_set_status",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-response.set-status-code",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    http_outgoing_resp_body: {
        internalName: "__p2_out_resp_body",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-response.body",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_response_outparam_set: {
        internalName: "__p2_resp_outparam_set",
        module: "wasi:http/types@0.2.0",
        name: "[static]response-outparam.set",
        params: [
            binaryen.i32, // param: response-outparam
            binaryen.i32, // result tag (0 = Ok, 1 = Err)
            binaryen.i32, // ok: outgoing-response | err tag
            binaryen.i32, // err payload word 1
            binaryen.i64, // err payload word 2
            binaryen.i32, // err payload word 3
            binaryen.i32, // err payload word 4
            binaryen.i32, // err payload word 5
            binaryen.i32, // err payload word 6
        ],
        result: binaryen.none,
    },
    http_outgoing_body_write: {
        internalName: "__p2_out_body_write",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-body.write",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_outgoing_body_finish: {
        internalName: "__p2_out_body_finish",
        module: "wasi:http/types@0.2.0",
        name: "[static]outgoing-body.finish",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    // Outgoing HTTP client types
    http_outgoing_req_new: {
        internalName: "__p2_out_req_new",
        module: "wasi:http/types@0.2.0",
        name: "[constructor]outgoing-request",
        params: [binaryen.i32],
        result: binaryen.i32,
    },
    http_outgoing_req_set_method: {
        internalName: "__p2_out_req_set_method",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-request.set-method",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    http_outgoing_req_set_scheme: {
        internalName: "__p2_out_req_set_scheme",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-request.set-scheme",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    http_outgoing_req_set_authority: {
        internalName: "__p2_out_req_set_authority",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-request.set-authority",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    http_outgoing_req_set_path: {
        internalName: "__p2_out_req_set_path",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-request.set-path-with-query",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.i32,
    },
    http_outgoing_req_body: {
        internalName: "__p2_out_req_body",
        module: "wasi:http/types@0.2.0",
        name: "[method]outgoing-request.body",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_outgoing_req_drop: {
        internalName: "__p2_out_req_drop",
        module: "wasi:http/types@0.2.0",
        name: "[resource-drop]outgoing-request",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    http_outgoing_handler_handle: {
        internalName: "__p2_outgoing_handle",
        module: "wasi:http/outgoing-handler@0.2.0",
        name: "handle",
        params: [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_future_resp_subscribe: {
        internalName: "__p2_future_resp_subscribe",
        module: "wasi:http/types@0.2.0",
        name: "[method]future-incoming-response.subscribe",
        params: [binaryen.i32],
        result: binaryen.i32,
    },
    http_future_resp_get: {
        internalName: "__p2_future_resp_get",
        module: "wasi:http/types@0.2.0",
        name: "[method]future-incoming-response.get",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_future_resp_drop: {
        internalName: "__p2_future_resp_drop",
        module: "wasi:http/types@0.2.0",
        name: "[resource-drop]future-incoming-response",
        params: [binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_resp_status: {
        internalName: "__p2_in_resp_status",
        module: "wasi:http/types@0.2.0",
        name: "[method]incoming-response.status",
        params: [binaryen.i32],
        result: binaryen.i32,
    },
    http_incoming_resp_consume: {
        internalName: "__p2_in_resp_consume",
        module: "wasi:http/types@0.2.0",
        name: "[method]incoming-response.consume",
        params: [binaryen.i32, binaryen.i32],
        result: binaryen.none,
    },
    http_incoming_resp_drop: {
        internalName: "__p2_in_resp_drop",
        module: "wasi:http/types@0.2.0",
        name: "[resource-drop]incoming-response",
        params: [binaryen.i32],
        result: binaryen.none,
    },
};

type WasiP2ImportKey = keyof typeof WASI_P2_IMPORTS;

/** Supported non-`__wasm` host builtins in WASI Preview 2 HTTP proxy components. */
const PROXY_SUPPORTED_BUILTINS: ReadonlySet<string> = new Set([
    "stdout_write",
    "stderr_write",
    "print",
    "println",
    "clock_now_ms",
    "now",
    "randomInt",
    "randomFloat",
    "randomUuid",
    "httpGet",
    "httpPost",
    "httpPut",
    "httpDelete",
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

/** Supported non-`__wasm` host builtins in WASI Preview 2 HTTP client components. */
const CLIENT_SUPPORTED_BUILTINS: ReadonlySet<string> = new Set([
    ...PROXY_SUPPORTED_BUILTINS,
    "stdin_read_all",
    "cli_args",
    "env_get",
    "env",
    "proc_exit",
    "exit",
]);

/** Fixed 8-byte-aligned scratch region layout (256 bytes). */
const SCRATCH_SIZE = 256;
const OFF_RET = 0;         // 128 bytes: main Canonical ABI retptr (max 56B for future-incoming-response.get)
const OFF_STREAM = 128;    // 64 bytes: stream blocking-read / blocking-write-and-flush retptr
const OFF_MISC = 192;      // 64 bytes: fields.append retptr, newline byte, small scratch
const OFF_NEWLINE = 240;   // 1 byte: '\n'

/** WASI Preview 2 `blocking-write-and-flush` allows at most 4096 bytes per call. */
const WASI_P2_MAX_WRITE_CHUNK = 4096;

interface HandlerBinding {
    irFn: IRFunction;
    arity: 0 | 1 | 2 | 3;
    responseKind: "string" | "record";
    statusFieldOffset?: number;
    contentTypeFieldOffset?: number;
    bodyFieldOffset?: number;
}

interface ServerInternedStrings {
    methods: number[]; // GET, HEAD, POST, PUT, DELETE, CONNECT, OPTIONS, TRACE, PATCH
    slash: number;
    empty: number;
    contentTypeHeader: number;
    defaultContentType: number;
}

interface OutgoingHttpInternedStrings {
    slash: number;
    empty: number;
    invalidUrl: number;
    requestFailed: number;
    responseError: number;
}

// =============================================================================
// 1. WASI Preview 2 HTTP Server Compilation (wasi:http/proxy@0.2.0)
// =============================================================================

/**
 * Compile a validated Edict module AST into a genuine WASI Preview 2
 * `wasi:http/proxy@0.2.0` component (`.wasm`) runnable natively under
 * `wasmtime serve` with zero Node.js, zero JS runtime, and zero TypeScript.
 *
 * Supports handlers with signature:
 * - `(method: String, path: String, body: String) -> String`
 * - `(method: String, path: String, body: String) -> { status?: Int, contentType?: String, body: String }`
 * - Simpler 0-, 1-(`path`), or 2-(`method`, `path`) parameter variants.
 *
 * Optionally compiles the component into a Cranelift AOT native `.cwasm`
 * binary via `wasmtime compile` when `options.compileAot` is `true`.
 *
 * @param module - Validated Edict module AST exporting an HTTP handler function
 * @param options - Optional handler binding, default headers, AOT, and output settings
 * @returns Validated WASI Preview 2 HTTP proxy component or structured failure
 */
export function compileToWasiHttpServer(
    module: EdictModule,
    options?: WasiHttpServerOptions,
): WasiHttpServerResult {
    const defaultStatus = options?.defaultStatus ?? 200;
    const defaultContentType = options?.defaultContentType ?? "text/plain; charset=utf-8";

    const prepared = prepareIrModule(module, options?.typeInfo, PROXY_SUPPORTED_BUILTINS);
    if (!prepared.ok) {
        return {
            ok: false,
            error: "compile_failed",
            message: prepared.message,
            errors: prepared.errors,
        };
    }

    const { irModule, usedBuiltins, abiManifest, recordLayouts, enumLayouts } = prepared;

    // Resolve and validate the HTTP handler function
    const handlerRes = resolveHttpHandler(irModule, recordLayouts, options?.handlerName);
    if (!handlerRes.ok) {
        return handlerRes;
    }
    const handler = handlerRes.binding;

    // Build core WASM module targeting wasi:http/proxy@0.2.0
    const coreRes = emitWasiP2CoreModule({
        mode: "proxy",
        module,
        irModule,
        usedBuiltins,
        recordLayouts,
        enumLayouts,
        handler,
        defaultStatus,
        defaultContentType,
        maxMemoryPages: options?.maxMemoryPages,
        provenSafeNodes: options?.provenSafeNodes,
        emitWat: options?.emitWat,
    });
    if (!coreRes.ok) {
        return {
            ok: false,
            error: "compile_failed",
            message: coreRes.errors[0]?.error ?? "Core WASM generation failed",
            errors: coreRes.errors,
        };
    }

    // Wrap into genuine WASI Preview 2 component and validate with wasm-tools
    const wrapped = encodeAndValidateComponent(
        coreRes.coreWasm,
        "proxy",
        options?.wasmToolsBin ?? "wasm-tools",
    );
    if (!wrapped.ok) {
        return wrapped;
    }

    // Optional Cranelift AOT compilation via wasmtime compile
    let cwasm: Uint8Array | undefined;
    let aotCompileDurationMs: number | undefined;
    if (options?.compileAot) {
        const aot = compileComponentToCwasm(wrapped.component, {
            optLevel: options.optLevel,
            target: options.target,
            wasmtimeBin: options.wasmtimeBin,
        });
        if (!aot.ok) {
            return aot;
        }
        cwasm = aot.cwasm;
        aotCompileDurationMs = aot.compileDurationMs;
    }

    const outputPath = persistIfRequested(wrapped.component, options?.outputPath);
    const cwasmOutputPath = cwasm ? persistIfRequested(cwasm, options?.cwasmOutputPath) : undefined;

    return {
        ok: true,
        component: wrapped.component,
        coreWasm: coreRes.coreWasm,
        ...(cwasm ? { cwasm } : {}),
        handlerName: handler.irFn.name,
        responseKind: handler.responseKind,
        wasiInterfaces: coreRes.wasiInterfaces,
        abiManifest,
        validated: true,
        ...(outputPath ? { outputPath } : {}),
        ...(cwasmOutputPath ? { cwasmOutputPath } : {}),
        ...(aotCompileDurationMs !== undefined ? { aotCompileDurationMs } : {}),
        ...(coreRes.wat ? { wat: coreRes.wat } : {}),
    };
}

// =============================================================================
// 2. WASI Preview 2 HTTP Client Component Compilation (wasmtime run -S http)
// =============================================================================

/**
 * Compile a validated Edict module AST into a genuine WASI Preview 2 command
 * component (`wasi:cli/run@0.2.0` + `wasi:http/outgoing-handler@0.2.0`)
 * runnable natively under `wasmtime run -S http` with zero Node.js and zero JS.
 *
 * Wires Edict's `httpGet`, `httpPost`, `httpPut`, and `httpDelete` builtins
 * directly to WASI Preview 2 `wasi:http/outgoing-handler@0.2.0`, alongside
 * native WASI Preview 2 stdio, CLI args, env, clock, random, and exit builtins.
 *
 * @param module - Validated Edict module AST with a `main` entrypoint
 * @param options - Optional AOT, memory, and output path settings
 * @returns Validated WASI Preview 2 HTTP client component or structured failure
 */
export function compileToWasiHttpClient(
    module: EdictModule,
    options?: WasiHttpClientOptions,
): WasiHttpClientResult {
    const prepared = prepareIrModule(module, options?.typeInfo, CLIENT_SUPPORTED_BUILTINS);
    if (!prepared.ok) {
        return {
            ok: false,
            error: "compile_failed",
            message: prepared.message,
            errors: prepared.errors,
        };
    }

    const { irModule, usedBuiltins, abiManifest, recordLayouts, enumLayouts } = prepared;

    const coreRes = emitWasiP2CoreModule({
        mode: "client",
        module,
        irModule,
        usedBuiltins,
        recordLayouts,
        enumLayouts,
        defaultStatus: 200,
        defaultContentType: "text/plain; charset=utf-8",
        maxMemoryPages: options?.maxMemoryPages,
        provenSafeNodes: options?.provenSafeNodes,
        emitWat: options?.emitWat,
    });
    if (!coreRes.ok) {
        return {
            ok: false,
            error: "compile_failed",
            message: coreRes.errors[0]?.error ?? "Core WASM generation failed",
            errors: coreRes.errors,
        };
    }

    const wrapped = encodeAndValidateComponent(
        coreRes.coreWasm,
        "http-client",
        options?.wasmToolsBin ?? "wasm-tools",
    );
    if (!wrapped.ok) {
        return wrapped;
    }

    let cwasm: Uint8Array | undefined;
    let aotCompileDurationMs: number | undefined;
    if (options?.compileAot) {
        const aot = compileComponentToCwasm(wrapped.component, {
            optLevel: options.optLevel,
            target: options.target,
            wasmtimeBin: options.wasmtimeBin,
        });
        if (!aot.ok) {
            return aot;
        }
        cwasm = aot.cwasm;
        aotCompileDurationMs = aot.compileDurationMs;
    }

    const outputPath = persistIfRequested(wrapped.component, options?.outputPath);
    const cwasmOutputPath = cwasm ? persistIfRequested(cwasm, options?.cwasmOutputPath) : undefined;

    return {
        ok: true,
        component: wrapped.component,
        coreWasm: coreRes.coreWasm,
        ...(cwasm ? { cwasm } : {}),
        wasiInterfaces: coreRes.wasiInterfaces,
        abiManifest,
        validated: true,
        ...(outputPath ? { outputPath } : {}),
        ...(cwasmOutputPath ? { cwasmOutputPath } : {}),
        ...(aotCompileDurationMs !== undefined ? { aotCompileDurationMs } : {}),
        ...(coreRes.wat ? { wat: coreRes.wat } : {}),
    };
}

// =============================================================================
// 3. Native Execution Helpers (wasmtime run -S http & wasmtime serve)
// =============================================================================

/**
 * Execute a compiled WASI Preview 2 HTTP client component (`.wasm` or
 * precompiled `.cwasm`) asynchronously under `wasmtime run -S http`.
 *
 * Uses non-blocking process spawning so local in-process HTTP servers remain
 * responsive while the WASI component executes.
 *
 * @param componentOrCwasm - WASI Preview 2 component or Cranelift AOT `.cwasm` bytes
 * @param options - CLI arguments, environment variables, stdin, and timeout
 * @returns Promise resolving to process exit code, captured stdout/stderr, and duration
 */
export async function runWasiHttpClient(
    componentOrCwasm: Uint8Array,
    options?: RunWasiHttpClientOptions,
): Promise<RunWasiResult> {
    const wasmtimeBin = options?.wasmtimeBin ?? "wasmtime";
    const timeoutMs = options?.timeoutMs ?? 30_000;
    const isPrecompiled = options?.precompiled ?? !isWasmMagicBytes(componentOrCwasm);

    const tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-http-run-"));
    try {
        const fileName = isPrecompiled ? "client.cwasm" : "client.wasm";
        const modulePath = join(tempDir, fileName);
        writeFileSync(modulePath, componentOrCwasm);

        const cliArgs: string[] = ["run", "-S", "http"];
        if (isPrecompiled) {
            cliArgs.push("--allow-precompiled");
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
        return await new Promise<RunWasiResult>(resolveRun => {
            const child = spawn(wasmtimeBin, cliArgs, {
                stdio: ["pipe", "pipe", "pipe"],
            });
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            let settled = false;

            const finish = (result: RunWasiResult): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolveRun(result);
            };

            const timer = setTimeout(() => {
                try {
                    child.kill("SIGKILL");
                } catch {
                    // Ignore already-exited child
                }
                finish({
                    exitCode: 124,
                    stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
                    stderr: Buffer.concat(stderrChunks).toString("utf-8") || "execution_timeout",
                    durationMs: performance.now() - t0,
                    error: "execution_timeout",
                });
            }, timeoutMs);

            child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
            child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

            child.once("error", (err: NodeJS.ErrnoException) => {
                const durationMs = performance.now() - t0;
                if (err.code === "ENOENT") {
                    finish({
                        exitCode: 127,
                        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
                        stderr: `wasmtime binary "${wasmtimeBin}" not found on PATH`,
                        durationMs,
                        error: "wasmtime_not_found",
                    });
                    return;
                }
                finish({
                    exitCode: 1,
                    stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
                    stderr: err.message,
                    durationMs,
                    error: "spawn_error",
                });
            });

            child.once("close", (code, signal) => {
                finish({
                    exitCode: code ?? (signal ? 1 : 0),
                    stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
                    stderr: Buffer.concat(stderrChunks).toString("utf-8"),
                    durationMs: performance.now() - t0,
                });
            });

            if (options?.stdin !== undefined) {
                child.stdin?.end(options.stdin);
            } else {
                child.stdin?.end();
            }
        });
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

/**
 * Start a live `wasmtime serve` HTTP server for a compiled `wasi:http/proxy@0.2.0`
 * component (`.wasm` or Cranelift AOT `.cwasm`), deterministically waiting for
 * Wasmtime's ready banner before resolving.
 *
 * Always call `await handle.stop()` in a `finally` block to terminate the
 * server process cleanly and delete temporary files.
 *
 * @param componentOrCwasm - WASI Preview 2 proxy component or `.cwasm` bytes
 * @param options - Bind address, port (0 for ephemeral), env, and readiness timeout
 * @returns Handle containing the bound URL, port, child process, and `stop()` cleanup method
 */
export async function startWasiHttpServer(
    componentOrCwasm: Uint8Array,
    options?: StartWasiHttpServerOptions,
): Promise<WasiHttpServerHandle> {
    const wasmtimeBin = options?.wasmtimeBin ?? "wasmtime";
    const host = options?.host ?? "127.0.0.1";
    const port = options?.port && options.port > 0 ? options.port : await allocateEphemeralPort(host);
    const startupTimeoutMs = options?.startupTimeoutMs ?? 10_000;
    const isPrecompiled = options?.precompiled ?? !isWasmMagicBytes(componentOrCwasm);

    const tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-serve-"));
    const modulePath = join(tempDir, isPrecompiled ? "server.cwasm" : "server.wasm");
    writeFileSync(modulePath, componentOrCwasm);

    const cliArgs: string[] = ["serve", "--addr", `${host}:${port}`];
    if (isPrecompiled) {
        cliArgs.push("--allow-precompiled");
    }
    if (options?.env) {
        for (const [k, v] of Object.entries(options.env)) {
            cliArgs.push("--env", `${k}=${v}`);
        }
    }
    cliArgs.push(modulePath);

    const child = spawn(wasmtimeBin, cliArgs, {
        stdio: ["ignore", "pipe", "pipe"],
    });

    const cleanupTemp = (): void => {
        rmSync(tempDir, { recursive: true, force: true });
    };

    const stop = async (): Promise<void> => {
        if (child.exitCode === null && !child.killed) {
            await new Promise<void>(resolveStop => {
                const forceTimer = setTimeout(() => {
                    try {
                        child.kill("SIGKILL");
                    } catch {
                        // Ignore already-exited child
                    }
                    resolveStop();
                }, 3000);
                child.once("exit", () => {
                    clearTimeout(forceTimer);
                    resolveStop();
                });
                try {
                    child.kill("SIGTERM");
                } catch {
                    clearTimeout(forceTimer);
                    resolveStop();
                }
            });
        }
        cleanupTemp();
    };

    try {
        await new Promise<void>((resolveReady, rejectReady) => {
            let output = "";
            let settled = false;

            const finish = (err?: Error): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                child.stdout?.off("data", onData);
                child.stderr?.off("data", onData);
                child.off("error", onError);
                child.off("exit", onExit);
                if (err) rejectReady(err);
                else resolveReady();
            };

            const onData = (chunk: Buffer | string): void => {
                output += chunk.toString();
                if (output.includes("Serving HTTP on")) {
                    finish();
                }
            };

            const onError = (err: Error): void => {
                finish(new Error(`Failed to start wasmtime serve: ${err.message}`));
            };

            const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
                finish(
                    new Error(
                        `wasmtime serve exited before becoming ready (code=${code}, signal=${signal}): ${output.trim()}`,
                    ),
                );
            };

            const timer = setTimeout(() => {
                finish(
                    new Error(
                        `Timed out after ${startupTimeoutMs}ms waiting for wasmtime serve readiness. Output: ${output.trim()}`,
                    ),
                );
            }, startupTimeoutMs);

            child.stdout?.on("data", onData);
            child.stderr?.on("data", onData);
            child.once("error", onError);
            child.once("exit", onExit);
        });
    } catch (err) {
        await stop();
        throw err;
    }

    return {
        url: `http://${host}:${port}`,
        host,
        port,
        process: child,
        stop,
    };
}

// =============================================================================
// IR Preparation & Handler Signature Validation
// =============================================================================

interface PreparedModule {
    ok: true;
    irModule: IRModule;
    usedBuiltins: Set<string>;
    abiManifest: AbiManifest;
    recordLayouts: Map<string, RecordLayout>;
    enumLayouts: Map<string, EnumLayout>;
}

function prepareIrModule(
    module: EdictModule,
    providedTypeInfo: TypedModuleInfo | undefined,
    supportedBuiltins: ReadonlySet<string>,
): PreparedModule | { ok: false; message: string; errors: StructuredError[] } {
    const errors: StructuredError[] = [];
    const abiManifest = buildAbiManifest(module);

    let typeInfo = providedTypeInfo;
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
    const usedBuiltins = collectUsedWasmBuiltins(irModule);

    const unsupported: string[] = [];
    for (const name of usedBuiltins) {
        const b = BUILTIN_FUNCTIONS.get(name);
        if (!b) continue;
        if (b.wasmImport[0] === "__wasm") continue;
        if (!supportedBuiltins.has(name)) {
            unsupported.push(name);
        }
    }
    if (unsupported.length > 0) {
        unsupported.sort();
        const msg = `WASI Preview 2 HTTP target does not support host-only builtin(s): ${unsupported.join(", ")}`;
        errors.push(wasmValidationError(msg));
        return { ok: false, message: msg, errors };
    }

    for (const imp of module.imports) {
        const nonBuiltins = imp.names.filter(n => !BUILTIN_FUNCTIONS.has(n));
        if (nonBuiltins.length > 0) {
            const msg = `WASI Preview 2 HTTP target cannot import external JS module "${imp.module}": ${nonBuiltins.join(", ")}`;
            errors.push(wasmValidationError(msg));
            return { ok: false, message: msg, errors };
        }
    }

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

    return { ok: true, irModule, usedBuiltins, abiManifest, recordLayouts, enumLayouts };
}

function resolveHttpHandler(
    irModule: IRModule,
    recordLayouts: ReadonlyMap<string, RecordLayout>,
    requestedName?: string,
): { ok: true; binding: HandlerBinding } | WasiHttpServerFailure {
    let fn: IRFunction | undefined;
    if (requestedName) {
        fn = irModule.functions.find(f => f.name === requestedName);
        if (!fn) {
            return {
                ok: false,
                error: "handler_not_found",
                message: `HTTP handler function "${requestedName}" was not found in module "${irModule.name}"`,
            };
        }
    } else {
        fn =
            irModule.functions.find(f => f.name === "handle_request")
            ?? irModule.functions.find(f => f.name === "handle")
            ?? irModule.functions.find(f => f.name === "main");
        if (!fn) {
            return {
                ok: false,
                error: "handler_not_found",
                message: `Module "${irModule.name}" must define "handle_request", "handle", or "main" (or specify options.handlerName)`,
            };
        }
    }

    if (fn.params.length > 3) {
        return {
            ok: false,
            error: "invalid_handler_signature",
            message: `HTTP handler "${fn.name}" accepts ${fn.params.length} parameters; expected 0 to 3 String parameters (method, path, body)`,
        };
    }

    for (const p of fn.params) {
        if (p.resolvedType.kind !== "basic" || p.resolvedType.name !== "String") {
            return {
                ok: false,
                error: "invalid_handler_signature",
                message: `HTTP handler "${fn.name}" parameter "${p.name}" must have type String`,
            };
        }
    }

    const arity = fn.params.length as 0 | 1 | 2 | 3;
    const ret = fn.resolvedReturnType;

    if (ret.kind === "basic" && ret.name === "String") {
        return {
            ok: true,
            binding: { irFn: fn, arity, responseKind: "string" },
        };
    }

    if (ret.kind === "named") {
        const layout = recordLayouts.get(ret.name);
        const recDef = irModule.records.find(r => r.name === ret.name);
        if (!layout || !recDef) {
            return {
                ok: false,
                error: "invalid_handler_signature",
                message: `HTTP handler "${fn.name}" return type "${ret.name}" is not a known record layout`,
            };
        }
        const bodyField = layout.fields.find(f => f.name === "body");
        const bodyDef = recDef.fields.find(f => f.name === "body");
        if (!bodyField || !bodyDef || bodyDef.resolvedType.kind !== "basic" || bodyDef.resolvedType.name !== "String") {
            return {
                ok: false,
                error: "invalid_handler_signature",
                message: `HTTP response record "${ret.name}" must contain a "body: String" field`,
            };
        }
        const statusField = layout.fields.find(f => f.name === "status");
        const statusDef = recDef.fields.find(f => f.name === "status");
        if (statusField && statusDef && (statusDef.resolvedType.kind !== "basic" || statusDef.resolvedType.name !== "Int")) {
            return {
                ok: false,
                error: "invalid_handler_signature",
                message: `HTTP response record "${ret.name}" field "status" must have type Int`,
            };
        }
        const ctField =
            layout.fields.find(f => f.name === "contentType")
            ?? layout.fields.find(f => f.name === "content_type");
        const ctDef =
            recDef.fields.find(f => f.name === "contentType")
            ?? recDef.fields.find(f => f.name === "content_type");
        if (ctField && ctDef && (ctDef.resolvedType.kind !== "basic" || ctDef.resolvedType.name !== "String")) {
            return {
                ok: false,
                error: "invalid_handler_signature",
                message: `HTTP response record "${ret.name}" content-type field must have type String`,
            };
        }
        return {
            ok: true,
            binding: {
                irFn: fn,
                arity,
                responseKind: "record",
                statusFieldOffset: statusField?.offset,
                contentTypeFieldOffset: ctField?.offset,
                bodyFieldOffset: bodyField.offset,
            },
        };
    }

    return {
        ok: false,
        error: "invalid_handler_signature",
        message: `HTTP handler "${fn.name}" must return String or a response record containing { body: String, status?: Int, contentType?: String }`,
    };
}

// =============================================================================
// Core WASM Module Emission (WASI Preview 2 Canonical ABI)
// =============================================================================

interface EmitCoreParams {
    mode: "proxy" | "client";
    module: EdictModule;
    irModule: IRModule;
    usedBuiltins: Set<string>;
    recordLayouts: Map<string, RecordLayout>;
    enumLayouts: Map<string, EnumLayout>;
    handler?: HandlerBinding;
    defaultStatus: number;
    defaultContentType: string;
    maxMemoryPages?: number;
    provenSafeNodes?: ReadonlySet<string>;
    emitWat?: boolean;
}

function emitWasiP2CoreModule(
    params: EmitCoreParams,
): { ok: true; coreWasm: Uint8Array; wasiInterfaces: string[]; wat?: string } | { ok: false; errors: StructuredError[] } {
    const {
        mode,
        module,
        irModule,
        usedBuiltins,
        recordLayouts,
        enumLayouts,
        handler,
        defaultStatus,
        defaultContentType,
    } = params;

    const mod = new binaryen.Module();
    const strings = new StringTable();
    const errors: StructuredError[] = [];
    const requestedMaxPages = normalizeMaxMemoryPages(params.maxMemoryPages);

    try {
        // Pre-scan string literals from AST and optimized IR
        for (const def of module.definitions) {
            if (def.kind === "fn") collectStrings(def.body, strings);
            if (def.kind === "const") collectStrings([def.value], strings);
        }
        const staticNfaFeatureMask = collectIRStrings(irModule, strings);

        // Determine whether outgoing HTTP builtins are used
        const usesOutgoingHttp =
            usedBuiltins.has("httpGet")
            || usedBuiltins.has("httpPost")
            || usedBuiltins.has("httpPut")
            || usedBuiltins.has("httpDelete");

        // Intern required static strings
        let serverStrs: ServerInternedStrings | undefined;
        if (mode === "proxy") {
            serverStrs = {
                methods: [
                    strings.intern("GET").offset,
                    strings.intern("HEAD").offset,
                    strings.intern("POST").offset,
                    strings.intern("PUT").offset,
                    strings.intern("DELETE").offset,
                    strings.intern("CONNECT").offset,
                    strings.intern("OPTIONS").offset,
                    strings.intern("TRACE").offset,
                    strings.intern("PATCH").offset,
                ],
                slash: strings.intern("/").offset,
                empty: strings.intern("").offset,
                contentTypeHeader: strings.intern("content-type").offset,
                defaultContentType: strings.intern(defaultContentType).offset,
            };
        }

        let outgoingStrs: OutgoingHttpInternedStrings | undefined;
        if (usesOutgoingHttp) {
            outgoingStrs = {
                slash: strings.intern("/").offset,
                empty: strings.intern("").offset,
                invalidUrl: strings.intern("invalid_url").offset,
                requestFailed: strings.intern("http_request_failed").offset,
                responseError: strings.intern("http_response_error").offset,
            };
        }

        const emptyStrPtr =
            serverStrs?.empty
            ?? outgoingStrs?.empty
            ?? strings.intern("").offset;

        // Compute minimal tree-shaken set of WASI Preview 2 Canonical ABI imports
        const mainFn = mode === "client" ? irModule.functions.find(f => f.name === "main") : undefined;
        const mainReturnsInt =
            mainFn !== undefined
            && mainFn.body.length > 0
            && mainFn.resolvedReturnType.kind === "basic"
            && mainFn.resolvedReturnType.name === "Int";

        const neededImports = computeNeededP2Imports(mode, usedBuiltins, usesOutgoingHttp, handler, mainReturnsInt);

        // Reserve 256-byte 8-byte-aligned scratch region right after static strings
        const scratchBase = Math.max(8, Math.ceil(strings.totalBytes / 8) * 8);
        const heapStart = scratchBase + SCRATCH_SIZE;

        // Linear memory with string segments (exported as "memory")
        const segments = strings.toMemorySegments(mod);
        const pages = Math.max(1, Math.ceil(heapStart / 65536));
        const maxPages = Math.max(pages, requestedMaxPages);
        mod.setMemory(pages, maxPages, "memory", segments);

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

        // Emit ONLY tree-shaken WASI Preview 2 imports
        const sortedKeys = [...neededImports].sort();
        const interfaceSet = new Set<string>();
        for (const key of sortedKeys) {
            const def = WASI_P2_IMPORTS[key]!;
            interfaceSet.add(def.module);
            mod.addFunctionImport(
                def.internalName,
                def.module,
                def.name,
                def.params.length > 0 ? binaryen.createType(def.params) : binaryen.none,
                def.result,
            );
        }

        // Compile module constants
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
            provenSafeNodes: params.provenSafeNodes,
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

        // Core runtime helpers
        generateAllocHelper(mod);
        generateStringEqHelper(mod);
        if (usedBuiltins.has("__string_cmp")) {
            generateStringCmp(mod);
        }

        // Canonical ABI allocator export: cabi_realloc
        emitCabiRealloc(mod);

        // Referenced WASM-native builtins (arrays, strings, JSON DOM, crypto, regex)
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
            if (usedBuiltins.has(nfaName)) genFn(mod);
        }

        // Shared WASI P2 stream helpers
        const needsReadStream =
            (mode === "proxy" && handler !== undefined && handler.arity === 3)
            || usesOutgoingHttp
            || usedBuiltins.has("stdin_read_all");
        const needsWriteStream =
            mode === "proxy"
            || usesOutgoingHttp
            || usedBuiltins.has("stdout_write")
            || usedBuiltins.has("stderr_write")
            || usedBuiltins.has("print")
            || usedBuiltins.has("println");

        if (needsReadStream) {
            emitWasiP2ReadInputStream(mod, scratchBase);
        }
        if (needsWriteStream) {
            emitWasiP2WriteOutputStream(mod, scratchBase);
        }

        // Outgoing HTTP client builtin implementation (works in both proxy & client worlds!)
        if (usesOutgoingHttp && outgoingStrs) {
            emitWasiP2OutgoingHttp(mod, usedBuiltins, scratchBase, outgoingStrs);
        }

        // WASI P2 CLI/clock/random/inline-host builtins
        emitWasiP2Builtins(mod, usedBuiltins, scratchBase, emptyStrPtr);

        // Function table
        mod.addTable("__fn_table", tableFunctions.length, tableFunctions.length);
        if (tableFunctions.length > 0) {
            mod.addActiveElementSegment("__fn_table", "__fn_elems", tableFunctions, mod.i32.const(0));
        }

        // Component entrypoint export
        if (mode === "proxy" && handler && serverStrs) {
            emitWasiHttpIncomingHandler(
                mod,
                handler,
                wasmFnNames.get(handler.irFn.name)!,
                scratchBase,
                serverStrs,
                defaultStatus,
            );
        } else if (mode === "client") {
            emitWasiCliRunEntrypoint(mod, mainFn, wasmFnNames, mainReturnsInt);
        }

        if (errors.length > 0) {
            return { ok: false, errors };
        }

        const wat = params.emitWat ? mod.emitText() : undefined;
        const coreWasm = mod.emitBinary();

        return {
            ok: true,
            coreWasm,
            wasiInterfaces: [...interfaceSet].sort(),
            ...(wat ? { wat } : {}),
        };
    } catch (e) {
        errors.push(wasmValidationError(e instanceof Error ? e.message : String(e)));
        return { ok: false, errors };
    }
}

function computeNeededP2Imports(
    mode: "proxy" | "client",
    used: ReadonlySet<string>,
    usesOutgoingHttp: boolean,
    handler: HandlerBinding | undefined,
    mainReturnsInt: boolean,
): Set<WasiP2ImportKey> {
    const imps = new Set<WasiP2ImportKey>();

    if (mode === "proxy") {
        // Incoming request extraction + outgoing response writing
        imps.add("http_incoming_req_drop");
        if (handler && handler.arity >= 2) {
            imps.add("http_incoming_req_method");
        }
        if (handler && handler.arity >= 1) {
            imps.add("http_incoming_req_path");
        }
        if (handler && handler.arity === 3) {
            imps.add("http_incoming_req_consume");
            imps.add("http_incoming_body_stream");
            imps.add("http_incoming_body_drop");
            imps.add("io_input_blocking_read");
            imps.add("io_input_drop");
            imps.add("io_error_drop");
        }
        imps.add("http_fields_new");
        imps.add("http_fields_append");
        imps.add("http_outgoing_resp_new");
        imps.add("http_outgoing_resp_set_status");
        imps.add("http_outgoing_resp_body");
        imps.add("http_response_outparam_set");
        imps.add("http_outgoing_body_write");
        imps.add("http_outgoing_body_finish");
        imps.add("io_output_blocking_write_and_flush");
        imps.add("io_output_drop");
        imps.add("io_error_drop");
    }

    if (usesOutgoingHttp) {
        imps.add("http_fields_new");
        imps.add("http_outgoing_req_new");
        imps.add("http_outgoing_req_set_method");
        imps.add("http_outgoing_req_set_scheme");
        imps.add("http_outgoing_req_set_authority");
        imps.add("http_outgoing_req_set_path");
        imps.add("http_outgoing_req_body");
        imps.add("http_outgoing_req_drop");
        imps.add("http_outgoing_body_write");
        imps.add("http_outgoing_body_finish");
        imps.add("http_outgoing_handler_handle");
        imps.add("http_future_resp_subscribe");
        imps.add("http_future_resp_get");
        imps.add("http_future_resp_drop");
        imps.add("io_pollable_block");
        imps.add("io_pollable_drop");
        imps.add("http_incoming_resp_status");
        imps.add("http_incoming_resp_consume");
        imps.add("http_incoming_resp_drop");
        imps.add("http_incoming_body_stream");
        imps.add("http_incoming_body_drop");
        imps.add("io_input_blocking_read");
        imps.add("io_input_drop");
        imps.add("io_output_blocking_write_and_flush");
        imps.add("io_output_drop");
        imps.add("io_error_drop");
    }

    if (used.has("stdout_write") || used.has("print") || used.has("println")) {
        imps.add("cli_get_stdout");
        imps.add("io_output_blocking_write_and_flush");
        imps.add("io_output_drop");
        imps.add("io_error_drop");
    }
    if (used.has("stderr_write")) {
        imps.add("cli_get_stderr");
        imps.add("io_output_blocking_write_and_flush");
        imps.add("io_output_drop");
        imps.add("io_error_drop");
    }
    if (used.has("stdin_read_all")) {
        imps.add("cli_get_stdin");
        imps.add("io_input_blocking_read");
        imps.add("io_input_drop");
        imps.add("io_error_drop");
    }
    if (used.has("cli_args")) {
        imps.add("cli_get_arguments");
    }
    if (used.has("env_get") || used.has("env")) {
        imps.add("cli_get_environment");
    }
    if (used.has("clock_now_ms") || used.has("now")) {
        imps.add("wall_clock_now");
    }
    if (used.has("randomInt") || used.has("randomFloat") || used.has("randomUuid")) {
        imps.add("random_get_u64");
    }
    if (used.has("proc_exit") || used.has("exit") || (mode === "client" && mainReturnsInt)) {
        imps.add("cli_exit");
    }

    return imps;
}

// =============================================================================
// Canonical ABI Allocator (cabi_realloc)
// =============================================================================

/**
 * Emit `cabi_realloc(oldPtr: i32, oldSize: i32, align: i32, newSize: i32) -> i32`.
 * Allocates `newSize` bytes aligned to `max(align, 8)` on the bump heap with
 * overflow-safe `memory.grow`, copying existing bytes when `oldPtr != 0`.
 */
function emitCabiRealloc(mod: binaryen.Module): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    // params: 0=oldPtr, 1=oldSize, 2=align, 3=newSize
    // locals: 4=effAlign, 5=ptr, 6=newPtr, 7=curPages, 8=pagesNeeded, 9=copyLen
    const oldPtr = 0, oldSize = 1, align = 2, newSize = 3;
    const effAlign = 4, ptr = 5, newPtr = 6, curPages = 7, pagesNeeded = 8, copyLen = 9;

    const body = mod.block(null, [
        mod.local.set(
            effAlign,
            mod.if(
                mod.i32.lt_u(mod.local.get(align, i32), mod.i32.const(8)),
                mod.i32.const(8),
                mod.local.get(align, i32),
            ),
        ),
        // Zero-size canonical allocation returns valid aligned pointer
        mod.if(
            mod.i32.eq(mod.local.get(newSize, i32), mod.i32.const(0)),
            mod.local.get(effAlign, i32),
            mod.block(null, [
                mod.local.set(
                    ptr,
                    mod.i32.and(
                        mod.i32.add(
                            mod.global.get("__heap_ptr", i32),
                            mod.i32.sub(mod.local.get(effAlign, i32), mod.i32.const(1)),
                        ),
                        mod.i32.sub(mod.i32.const(0), mod.local.get(effAlign, i32)),
                    ),
                ),
                mod.local.set(newPtr, mod.i32.add(mod.local.get(ptr, i32), mod.local.get(newSize, i32))),
                mod.if(mod.i32.lt_u(mod.local.get(newPtr, i32), mod.local.get(ptr, i32)), mod.unreachable()),
                mod.local.set(curPages, mod.mem.size()),
                mod.if(
                    mod.i32.and(
                        mod.i32.lt_u(mod.local.get(curPages, i32), mod.i32.const(65536)),
                        mod.i32.gt_u(
                            mod.local.get(newPtr, i32),
                            mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
                        ),
                    ),
                    mod.block(null, [
                        mod.local.set(
                            pagesNeeded,
                            mod.i32.add(
                                mod.i32.shr_u(
                                    mod.i32.sub(
                                        mod.i32.sub(
                                            mod.local.get(newPtr, i32),
                                            mod.i32.shl(mod.local.get(curPages, i32), mod.i32.const(16)),
                                        ),
                                        mod.i32.const(1),
                                    ),
                                    mod.i32.const(16),
                                ),
                                mod.i32.const(1),
                            ),
                        ),
                        mod.if(
                            mod.i32.eq(mod.mem.grow(mod.local.get(pagesNeeded, i32)), mod.i32.const(-1)),
                            mod.unreachable(),
                        ),
                    ], none),
                ),
                mod.global.set("__heap_ptr", mod.local.get(newPtr, i32)),
                mod.if(
                    mod.i32.and(
                        mod.i32.ne(mod.local.get(oldPtr, i32), mod.i32.const(0)),
                        mod.i32.gt_u(mod.local.get(oldSize, i32), mod.i32.const(0)),
                    ),
                    mod.block(null, [
                        mod.local.set(
                            copyLen,
                            mod.if(
                                mod.i32.lt_u(mod.local.get(oldSize, i32), mod.local.get(newSize, i32)),
                                mod.local.get(oldSize, i32),
                                mod.local.get(newSize, i32),
                            ),
                        ),
                        mod.mem.copy(mod.local.get(ptr, i32), mod.local.get(oldPtr, i32), mod.local.get(copyLen, i32)),
                    ], none),
                ),
                mod.local.get(ptr, i32),
            ], i32),
        ),
    ], i32);

    mod.addFunction("cabi_realloc", binaryen.createType([i32, i32, i32, i32]), i32, [i32, i32, i32, i32, i32, i32], body);
    mod.addFunctionExport("cabi_realloc", "cabi_realloc");
}

// =============================================================================
// WASI Preview 2 Stream Helpers (input-stream & output-stream)
// =============================================================================

/**
 * Emit `__wasi_p2_read_input_stream(stream: i32) -> i32`.
 * Reads an entire `wasi:io/streams@0.2.0` `input-stream` until `stream-error::closed`
 * into a single length-prefixed Edict String `[len: i32][utf8 bytes]`.
 */
function emitWasiP2ReadInputStream(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const retPtr = scratch + OFF_STREAM;
    // param: 0=stream
    // locals: 1=cap, 2=buf, 3=total, 4=chunkPtr, 5=chunkLen, 6=needed, 7=newCap, 8=newBuf
    const stream = 0, cap = 1, buf = 2, total = 3;
    const chunkPtr = 4, chunkLen = 5, needed = 6, newCap = 7, newBuf = 8;

    const body = mod.block(null, [
        // Start lean (256B) for fast empty/small HTTP GETs; double geometrically for large bodies
        mod.local.set(cap, mod.i32.const(256)),
        mod.local.set(buf, mod.call("__alloc", [mod.i32.add(mod.local.get(cap, i32), mod.i32.const(4))], i32)),
        mod.local.set(total, mod.i32.const(0)),
        mod.block("__p2_rd_done", [
            mod.loop("__p2_rd_loop", mod.block(null, [
                mod.call(
                    "__p2_input_blocking_read",
                    [mod.local.get(stream, i32), mod.i64.const(65536, 0), mod.i32.const(retPtr)],
                    none,
                ),
                // result<list<u8>, stream-error>: offset 0 = tag (0=Ok, 1=Err)
                mod.if(
                    mod.i32.ne(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                    mod.block(null, [
                        // Err: offset 4 = stream-error tag (0=last-operation-failed(error), 1=closed)
                        mod.if(
                            mod.i32.eq(mod.i32.load8_u(4, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                            mod.call("__p2_error_drop", [mod.i32.load(8, 0, mod.i32.const(retPtr))], none),
                        ),
                        mod.br("__p2_rd_done"),
                    ], none),
                ),
                mod.local.set(chunkPtr, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                mod.local.set(chunkLen, mod.i32.load(8, 0, mod.i32.const(retPtr))),
                mod.if(
                    mod.i32.gt_u(mod.local.get(chunkLen, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(needed, mod.i32.add(mod.local.get(total, i32), mod.local.get(chunkLen, i32))),
                        mod.if(
                            mod.i32.gt_u(mod.local.get(needed, i32), mod.local.get(cap, i32)),
                            mod.block(null, [
                                mod.local.set(newCap, mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1))),
                                mod.if(
                                    mod.i32.lt_u(mod.local.get(newCap, i32), mod.local.get(needed, i32)),
                                    mod.local.set(newCap, mod.local.get(needed, i32)),
                                ),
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
                        mod.mem.copy(
                            mod.i32.add(mod.i32.add(mod.local.get(buf, i32), mod.i32.const(4)), mod.local.get(total, i32)),
                            mod.local.get(chunkPtr, i32),
                            mod.local.get(chunkLen, i32),
                        ),
                        mod.local.set(total, mod.local.get(needed, i32)),
                    ], none),
                ),
                mod.br("__p2_rd_loop"),
            ], none)),
        ], none),
        mod.i32.store(0, 0, mod.local.get(buf, i32), mod.local.get(total, i32)),
        mod.local.get(buf, i32),
    ], i32);

    mod.addFunction(
        "__wasi_p2_read_input_stream",
        binaryen.createType([i32]),
        i32,
        new Array(8).fill(i32),
        body,
    );
}

/**
 * Emit `__wasi_p2_write_output_stream(stream: i32, ptr: i32, len: i32) -> i32`.
 * Writes all `len` bytes in chunks of at most 4096 bytes (the WASI Preview 2
 * `blocking-write-and-flush` limit). Returns `0` on success, `1` on stream error.
 */
function emitWasiP2WriteOutputStream(mod: binaryen.Module, scratch: number): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const retPtr = scratch + OFF_STREAM;
    // params: 0=stream, 1=ptr, 2=len
    // locals: 3=offset, 4=rem, 5=chunk, 6=status
    const stream = 0, ptr = 1, len = 2, offset = 3, rem = 4, chunk = 5, status = 6;

    const body = mod.block(null, [
        mod.local.set(offset, mod.i32.const(0)),
        mod.local.set(status, mod.i32.const(0)),
        mod.block("__p2_wr_done", [
            mod.loop("__p2_wr_loop", mod.block(null, [
                mod.br("__p2_wr_done", mod.i32.ge_u(mod.local.get(offset, i32), mod.local.get(len, i32))),
                mod.local.set(rem, mod.i32.sub(mod.local.get(len, i32), mod.local.get(offset, i32))),
                mod.local.set(
                    chunk,
                    mod.if(
                        mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(WASI_P2_MAX_WRITE_CHUNK)),
                        mod.i32.const(WASI_P2_MAX_WRITE_CHUNK),
                        mod.local.get(rem, i32),
                    ),
                ),
                mod.call(
                    "__p2_output_blocking_write_and_flush",
                    [
                        mod.local.get(stream, i32),
                        mod.i32.add(mod.local.get(ptr, i32), mod.local.get(offset, i32)),
                        mod.local.get(chunk, i32),
                        mod.i32.const(retPtr),
                    ],
                    none,
                ),
                mod.if(
                    mod.i32.ne(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                    mod.block(null, [
                        mod.if(
                            mod.i32.eq(mod.i32.load8_u(4, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                            mod.call("__p2_error_drop", [mod.i32.load(8, 0, mod.i32.const(retPtr))], none),
                        ),
                        mod.local.set(status, mod.i32.const(1)),
                        mod.br("__p2_wr_done"),
                    ], none),
                ),
                mod.local.set(offset, mod.i32.add(mod.local.get(offset, i32), mod.local.get(chunk, i32))),
                mod.br("__p2_wr_loop"),
            ], none)),
        ], none),
        mod.local.get(status, i32),
    ], i32);

    mod.addFunction(
        "__wasi_p2_write_output_stream",
        binaryen.createType([i32, i32, i32]),
        i32,
        [i32, i32, i32, i32],
        body,
    );
}

// =============================================================================
// WASI Preview 2 Incoming HTTP Handler (wasi:http/incoming-handler@0.2.0#handle)
// =============================================================================

function emitWasiHttpIncomingHandler(
    mod: binaryen.Module,
    handler: HandlerBinding,
    targetWasmName: string,
    scratch: number,
    strs: ServerInternedStrings,
    defaultStatus: number,
): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const retPtr = scratch + OFF_RET;
    const miscPtr = scratch + OFF_MISC;

    // params: 0=reqHandle, 1=respOutHandle
    // locals:
    //   2=methodStr, 3=pathStr, 4=bodyStr, 5=tmpPtr, 6=tmpLen, 7=tag
    //   8=inBody, 9=inStream, 10=handlerRet
    //   11=respStatus, 12=respCtStr, 13=respBodyStr
    //   14=headersHandle, 15=outRespHandle, 16=outBodyHandle, 17=outStreamHandle
    const reqHandle = 0, respOutHandle = 1;
    const methodStr = 2, pathStr = 3, bodyStr = 4, tmpPtr = 5, tmpLen = 6, tag = 7;
    const inBody = 8, inStream = 9, handlerRet = 10;
    const respStatus = 11, respCtStr = 12, respBodyStr = 13;
    const headersHandle = 14, outRespHandle = 15, outBodyHandle = 16, outStreamHandle = 17;

    const stmts: binaryen.ExpressionRef[] = [];

    // 1. Read HTTP method (when handler takes method: arity >= 2)
    if (handler.arity >= 2) {
        // variant method: tag 0..8 standard methods, tag 9 = other(string at +4,+8)
        const methodSelect = (idx: number): binaryen.ExpressionRef => {
            if (idx >= strs.methods.length) {
                return mod.block(null, [
                    mod.local.set(tmpPtr, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                    mod.local.set(tmpLen, mod.i32.load(8, 0, mod.i32.const(retPtr))),
                    mod.local.set(
                        methodStr,
                        mod.call("__alloc", [mod.i32.add(mod.local.get(tmpLen, i32), mod.i32.const(4))], i32),
                    ),
                    mod.i32.store(0, 0, mod.local.get(methodStr, i32), mod.local.get(tmpLen, i32)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(methodStr, i32), mod.i32.const(4)),
                        mod.local.get(tmpPtr, i32),
                        mod.local.get(tmpLen, i32),
                    ),
                    mod.local.get(methodStr, i32),
                ], i32);
            }
            return mod.if(
                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(idx)),
                mod.i32.const(strs.methods[idx]!),
                methodSelect(idx + 1),
            );
        };

        stmts.push(
            mod.call("__p2_in_req_method", [mod.local.get(reqHandle, i32), mod.i32.const(retPtr)], none),
            mod.local.set(tag, mod.i32.load8_u(0, 0, mod.i32.const(retPtr))),
            mod.local.set(methodStr, methodSelect(0)),
        );
    }

    // 2. Read path-with-query (when handler takes path: arity >= 1)
    if (handler.arity >= 1) {
        stmts.push(
            mod.call("__p2_in_req_path", [mod.local.get(reqHandle, i32), mod.i32.const(retPtr)], none),
            mod.if(
                mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(1)),
                mod.block(null, [
                    mod.local.set(tmpPtr, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                    mod.local.set(tmpLen, mod.i32.load(8, 0, mod.i32.const(retPtr))),
                    mod.local.set(
                        pathStr,
                        mod.call("__alloc", [mod.i32.add(mod.local.get(tmpLen, i32), mod.i32.const(4))], i32),
                    ),
                    mod.i32.store(0, 0, mod.local.get(pathStr, i32), mod.local.get(tmpLen, i32)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(pathStr, i32), mod.i32.const(4)),
                        mod.local.get(tmpPtr, i32),
                        mod.local.get(tmpLen, i32),
                    ),
                ], none),
                mod.local.set(pathStr, mod.i32.const(strs.slash)),
            ),
        );
    }

    // 3. Consume and read request body (when handler takes body: arity === 3)
    if (handler.arity === 3) {
        stmts.push(
            mod.local.set(bodyStr, mod.i32.const(strs.empty)),
            mod.call("__p2_in_req_consume", [mod.local.get(reqHandle, i32), mod.i32.const(retPtr)], none),
            mod.if(
                mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                mod.block(null, [
                    mod.local.set(inBody, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                    mod.call("__p2_in_body_stream", [mod.local.get(inBody, i32), mod.i32.const(retPtr)], none),
                    mod.if(
                        mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                        mod.block(null, [
                            mod.local.set(inStream, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                            mod.local.set(
                                bodyStr,
                                mod.call("__wasi_p2_read_input_stream", [mod.local.get(inStream, i32)], i32),
                            ),
                            mod.call("__p2_input_stream_drop", [mod.local.get(inStream, i32)], none),
                        ], none),
                    ),
                    mod.call("__p2_in_body_drop", [mod.local.get(inBody, i32)], none),
                ], none),
            ),
        );
    }

    // Drop incoming-request resource now that all fields/body have been extracted
    stmts.push(mod.call("__p2_in_req_drop", [mod.local.get(reqHandle, i32)], none));

    // 4. Invoke the compiled Edict handler function (param 0 is implicit envPtr = 0)
    const callArgs: binaryen.ExpressionRef[] = [mod.i32.const(0)];
    if (handler.arity === 1) {
        callArgs.push(mod.local.get(pathStr, i32));
    } else if (handler.arity === 2) {
        callArgs.push(mod.local.get(methodStr, i32), mod.local.get(pathStr, i32));
    } else if (handler.arity === 3) {
        callArgs.push(
            mod.local.get(methodStr, i32),
            mod.local.get(pathStr, i32),
            mod.local.get(bodyStr, i32),
        );
    }
    stmts.push(mod.local.set(handlerRet, mod.call(targetWasmName, callArgs, i32)));

    // 5. Extract status, content-type, and body from handler return value
    if (handler.responseKind === "string") {
        stmts.push(
            mod.local.set(respStatus, mod.i32.const(defaultStatus)),
            mod.local.set(respCtStr, mod.i32.const(strs.defaultContentType)),
            mod.local.set(respBodyStr, mod.local.get(handlerRet, i32)),
        );
    } else {
        stmts.push(
            mod.local.set(
                respStatus,
                handler.statusFieldOffset !== undefined
                    ? mod.i32.load(handler.statusFieldOffset, 0, mod.local.get(handlerRet, i32))
                    : mod.i32.const(defaultStatus),
            ),
            mod.local.set(
                respCtStr,
                handler.contentTypeFieldOffset !== undefined
                    ? mod.i32.load(handler.contentTypeFieldOffset, 0, mod.local.get(handlerRet, i32))
                    : mod.i32.const(strs.defaultContentType),
            ),
            mod.local.set(
                respBodyStr,
                mod.i32.load(handler.bodyFieldOffset!, 0, mod.local.get(handlerRet, i32)),
            ),
        );
    }

    // Clamp invalid status codes safely into HTTP valid range [100, 599]
    stmts.push(
        mod.if(
            mod.i32.or(
                mod.i32.lt_s(mod.local.get(respStatus, i32), mod.i32.const(100)),
                mod.i32.gt_s(mod.local.get(respStatus, i32), mod.i32.const(599)),
            ),
            mod.local.set(respStatus, mod.i32.const(500)),
        ),
        // Fallback to default content-type if empty string
        mod.if(
            mod.i32.eq(mod.i32.load(0, 0, mod.local.get(respCtStr, i32)), mod.i32.const(0)),
            mod.local.set(respCtStr, mod.i32.const(strs.defaultContentType)),
        ),
    );

    // 6. Build outgoing-response headers & status, send via response-outparam.set, stream body & finish
    stmts.push(
        mod.local.set(headersHandle, mod.call("__p2_fields_new", [], i32)),
        mod.call(
            "__p2_fields_append",
            [
                mod.local.get(headersHandle, i32),
                mod.i32.const(strs.contentTypeHeader + 4),
                mod.i32.const(12), // "content-type"
                mod.i32.add(mod.local.get(respCtStr, i32), mod.i32.const(4)),
                mod.i32.load(0, 0, mod.local.get(respCtStr, i32)),
                mod.i32.const(miscPtr),
            ],
            none,
        ),
        // outgoing-response constructor consumes headersHandle
        mod.local.set(outRespHandle, mod.call("__p2_out_resp_new", [mod.local.get(headersHandle, i32)], i32)),
        mod.drop(
            mod.call(
                "__p2_out_resp_set_status",
                [mod.local.get(outRespHandle, i32), mod.local.get(respStatus, i32)],
                i32,
            ),
        ),
        // Acquire outgoing-body BEFORE response-outparam.set consumes outRespHandle
        mod.call("__p2_out_resp_body", [mod.local.get(outRespHandle, i32), mod.i32.const(retPtr)], none),
        mod.local.set(outBodyHandle, mod.i32.load(4, 0, mod.i32.const(retPtr))),
        // Acquire output-stream from outgoing-body
        mod.call("__p2_out_body_write", [mod.local.get(outBodyHandle, i32), mod.i32.const(retPtr)], none),
        mod.local.set(outStreamHandle, mod.i32.load(4, 0, mod.i32.const(retPtr))),
        // Publish response headers + status via response-outparam.set(param, Ok(outRespHandle))
        mod.call(
            "__p2_resp_outparam_set",
            [
                mod.local.get(respOutHandle, i32),
                mod.i32.const(0), // Ok
                mod.local.get(outRespHandle, i32),
                mod.i32.const(0),
                mod.i64.const(0, 0),
                mod.i32.const(0),
                mod.i32.const(0),
                mod.i32.const(0),
                mod.i32.const(0),
            ],
            none,
        ),
        // Stream response body bytes (chunked <= 4096B per blocking-write-and-flush)
        mod.drop(
            mod.call(
                "__wasi_p2_write_output_stream",
                [
                    mod.local.get(outStreamHandle, i32),
                    mod.i32.add(mod.local.get(respBodyStr, i32), mod.i32.const(4)),
                    mod.i32.load(0, 0, mod.local.get(respBodyStr, i32)),
                ],
                i32,
            ),
        ),
        // Drop output-stream BEFORE outgoing-body.finish (required by WASI HTTP spec)
        mod.call("__p2_output_stream_drop", [mod.local.get(outStreamHandle, i32)], none),
        // Finish outgoing-body (consumes outBodyHandle; trailers = None)
        mod.call(
            "__p2_out_body_finish",
            [mod.local.get(outBodyHandle, i32), mod.i32.const(0), mod.i32.const(0), mod.i32.const(retPtr)],
            none,
        ),
    );

    const body = mod.block(null, stmts, none);
    mod.addFunction(
        "__wasi_http_handle",
        binaryen.createType([i32, i32]),
        none,
        new Array(16).fill(i32),
        body,
    );
    mod.addFunctionExport("__wasi_http_handle", "wasi:http/incoming-handler@0.2.0#handle");
}

// =============================================================================
// WASI Preview 2 Outgoing HTTP Client (httpGet / httpPost / httpPut / httpDelete)
// =============================================================================

function emitWasiP2OutgoingHttp(
    mod: binaryen.Module,
    used: ReadonlySet<string>,
    scratch: number,
    strs: OutgoingHttpInternedStrings,
): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;
    const retPtr = scratch + OFF_RET;

    // Emit shared `__wasi_p2_http_fetch(methodTag: i32, urlPtr: i32, hasBody: i32, bodyPtr: i32) -> i32`
    // Returns Edict Result<String, String> (16 bytes: offset 0 = 0(Ok)|1(Err), offset 8 = strPtr).
    // params: 0=methodTag, 1=urlPtr, 2=hasBody, 3=bodyPtr
    // locals:
    //   4=urlData, 5=urlLen, 6=schemeTag, 7=afterScheme, 8=pos, 9=ch
    //   10=authPtr, 11=authLen, 12=pathPtr, 13=pathLen
    //   14=headers, 15=req, 16=outBody, 17=outStream, 18=bodyLen
    //   19=future, 20=pollable, 21=resp, 22=status, 23=inBody, 24=inStream
    //   25=respBodyStr, 26=errStr, 27=res, 28=d0, 29=d1, 30=d2
    const methodTag = 0, urlPtr = 1, hasBody = 2, bodyPtr = 3;
    const urlData = 4, urlLen = 5, schemeTag = 6, afterScheme = 7, pos = 8, ch = 9;
    const authPtr = 10, authLen = 11, pathPtr = 12, pathLen = 13;
    const headers = 14, req = 15, outBody = 16, outStream = 17, bodyLen = 18;
    const future = 19, pollable = 20, resp = 21, status = 22, inBody = 23, inStream = 24;
    const respBodyStr = 25, errStr = 26, res = 27, d0 = 28, d1 = 29, d2 = 30;

    const makeErrReturn = (strExpr: binaryen.ExpressionRef): binaryen.ExpressionRef =>
        mod.block(null, [
            mod.local.set(res, mod.call("__alloc", [mod.i32.const(16)], i32)),
            mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(1)),
            mod.i32.store(8, 0, mod.local.get(res, i32), strExpr),
            mod.br("__http_done"),
        ], none);

    const checkPrefix = (prefix: string): binaryen.ExpressionRef => {
        let cond: binaryen.ExpressionRef = mod.i32.ge_u(mod.local.get(urlLen, i32), mod.i32.const(prefix.length));
        for (let i = 0; i < prefix.length; i++) {
            cond = mod.i32.and(
                cond,
                mod.i32.eq(
                    mod.i32.load8_u(i, 0, mod.local.get(urlData, i32)),
                    mod.i32.const(prefix.charCodeAt(i)),
                ),
            );
        }
        return cond;
    };

    const body = mod.block(null, [
        mod.block("__http_done", [
            mod.local.set(urlData, mod.i32.add(mod.local.get(urlPtr, i32), mod.i32.const(4))),
        mod.local.set(urlLen, mod.i32.load(0, 0, mod.local.get(urlPtr, i32))),
        // 1. Parse scheme ("http://" -> 0, "https://" -> 1)
        mod.if(
            checkPrefix("http://"),
            mod.block(null, [
                mod.local.set(schemeTag, mod.i32.const(0)),
                mod.local.set(afterScheme, mod.i32.const(7)),
            ], none),
            mod.if(
                checkPrefix("https://"),
                mod.block(null, [
                    mod.local.set(schemeTag, mod.i32.const(1)),
                    mod.local.set(afterScheme, mod.i32.const(8)),
                ], none),
                makeErrReturn(mod.i32.const(strs.invalidUrl)),
            ),
        ),
        // 2. Split authority and path-with-query
        mod.local.set(pos, mod.local.get(afterScheme, i32)),
        mod.block("__url_scan_done", [
            mod.loop("__url_scan_loop", mod.block(null, [
                mod.br("__url_scan_done", mod.i32.ge_u(mod.local.get(pos, i32), mod.local.get(urlLen, i32))),
                mod.local.set(ch, mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(urlData, i32), mod.local.get(pos, i32)))),
                mod.br(
                    "__url_scan_done",
                    mod.i32.or(
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x2F)), // '/'
                        mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(0x3F)), // '?'
                    ),
                ),
                mod.local.set(pos, mod.i32.add(mod.local.get(pos, i32), mod.i32.const(1))),
                mod.br("__url_scan_loop"),
            ], none)),
        ], none),
        mod.local.set(authPtr, mod.i32.add(mod.local.get(urlData, i32), mod.local.get(afterScheme, i32))),
        mod.local.set(authLen, mod.i32.sub(mod.local.get(pos, i32), mod.local.get(afterScheme, i32))),
        mod.if(
            mod.i32.eq(mod.local.get(authLen, i32), mod.i32.const(0)),
            makeErrReturn(mod.i32.const(strs.invalidUrl)),
        ),
        mod.if(
            mod.i32.ge_u(mod.local.get(pos, i32), mod.local.get(urlLen, i32)),
            mod.block(null, [
                mod.local.set(pathPtr, mod.i32.const(strs.slash + 4)),
                mod.local.set(pathLen, mod.i32.const(1)),
            ], none),
            mod.if(
                mod.i32.eq(
                    mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(urlData, i32), mod.local.get(pos, i32))),
                    mod.i32.const(0x2F),
                ),
                mod.block(null, [
                    mod.local.set(pathPtr, mod.i32.add(mod.local.get(urlData, i32), mod.local.get(pos, i32))),
                    mod.local.set(pathLen, mod.i32.sub(mod.local.get(urlLen, i32), mod.local.get(pos, i32))),
                ], none),
                // Query without leading '/': prepend '/'
                mod.block(null, [
                    mod.local.set(
                        pathLen,
                        mod.i32.add(mod.i32.sub(mod.local.get(urlLen, i32), mod.local.get(pos, i32)), mod.i32.const(1)),
                    ),
                    mod.local.set(pathPtr, mod.call("__alloc", [mod.local.get(pathLen, i32)], i32)),
                    mod.i32.store8(0, 0, mod.local.get(pathPtr, i32), mod.i32.const(0x2F)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(pathPtr, i32), mod.i32.const(1)),
                        mod.i32.add(mod.local.get(urlData, i32), mod.local.get(pos, i32)),
                        mod.i32.sub(mod.local.get(urlLen, i32), mod.local.get(pos, i32)),
                    ),
                ], none),
            ),
        ),
        // 3. Construct outgoing-request
        mod.local.set(headers, mod.call("__p2_fields_new", [], i32)),
        mod.local.set(req, mod.call("__p2_out_req_new", [mod.local.get(headers, i32)], i32)),
        mod.if(
            mod.i32.or(
                mod.i32.or(
                    mod.i32.ne(
                        mod.call(
                            "__p2_out_req_set_method",
                            [mod.local.get(req, i32), mod.local.get(methodTag, i32), mod.i32.const(0), mod.i32.const(0)],
                            i32,
                        ),
                        mod.i32.const(0),
                    ),
                    mod.i32.ne(
                        mod.call(
                            "__p2_out_req_set_scheme",
                            [
                                mod.local.get(req, i32),
                                mod.i32.const(1), // Some
                                mod.local.get(schemeTag, i32),
                                mod.i32.const(0),
                                mod.i32.const(0),
                            ],
                            i32,
                        ),
                        mod.i32.const(0),
                    ),
                ),
                mod.i32.or(
                    mod.i32.ne(
                        mod.call(
                            "__p2_out_req_set_authority",
                            [mod.local.get(req, i32), mod.i32.const(1), mod.local.get(authPtr, i32), mod.local.get(authLen, i32)],
                            i32,
                        ),
                        mod.i32.const(0),
                    ),
                    mod.i32.ne(
                        mod.call(
                            "__p2_out_req_set_path",
                            [mod.local.get(req, i32), mod.i32.const(1), mod.local.get(pathPtr, i32), mod.local.get(pathLen, i32)],
                            i32,
                        ),
                        mod.i32.const(0),
                    ),
                ),
            ),
            mod.block(null, [
                mod.call("__p2_out_req_drop", [mod.local.get(req, i32)], none),
                makeErrReturn(mod.i32.const(strs.invalidUrl)),
            ], none),
        ),
        // 4. Acquire outgoing-body & output-stream BEFORE outgoing-handler.handle
        //    (so large POST/PUT bodies > 4096 bytes stream while the host drains them)
        mod.local.set(outBody, mod.i32.const(0)),
        mod.local.set(outStream, mod.i32.const(0)),
        mod.local.set(bodyLen, mod.i32.const(0)),
        mod.if(
            mod.local.get(hasBody, i32),
            mod.block(null, [
                mod.local.set(bodyLen, mod.i32.load(0, 0, mod.local.get(bodyPtr, i32))),
                mod.if(
                    mod.i32.gt_u(mod.local.get(bodyLen, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.call("__p2_out_req_body", [mod.local.get(req, i32), mod.i32.const(retPtr)], none),
                        mod.if(
                            mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                            mod.block(null, [
                                mod.local.set(outBody, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                                mod.call("__p2_out_body_write", [mod.local.get(outBody, i32), mod.i32.const(retPtr)], none),
                                mod.if(
                                    mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                                    mod.local.set(outStream, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                                ),
                            ], none),
                        ),
                    ], none),
                ),
            ], none),
        ),
        // 5. Send via wasi:http/outgoing-handler@0.2.0#handle (consumes req; starts request & body drain)
        // result<future-incoming-response, error-code>: align 8 -> tag at +0, future handle at +8
        mod.call(
            "__p2_outgoing_handle",
            [mod.local.get(req, i32), mod.i32.const(0), mod.i32.const(0), mod.i32.const(retPtr)],
            none,
        ),
        mod.if(
            mod.i32.ne(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
            mod.block(null, [
                mod.if(
                    mod.i32.ne(mod.local.get(outStream, i32), mod.i32.const(0)),
                    mod.call("__p2_output_stream_drop", [mod.local.get(outStream, i32)], none),
                ),
                mod.if(
                    mod.i32.ne(mod.local.get(outBody, i32), mod.i32.const(0)),
                    mod.call(
                        "__p2_out_body_finish",
                        [mod.local.get(outBody, i32), mod.i32.const(0), mod.i32.const(0), mod.i32.const(retPtr)],
                        none,
                    ),
                ),
                makeErrReturn(mod.i32.const(strs.requestFailed)),
            ], none),
        ),
        mod.local.set(future, mod.i32.load(8, 0, mod.i32.const(retPtr))),
        // 5b. Stream outgoing request body bytes (handles arbitrarily large payloads > 4096B) & finish body
        mod.if(
            mod.i32.ne(mod.local.get(outStream, i32), mod.i32.const(0)),
            mod.block(null, [
                mod.drop(
                    mod.call(
                        "__wasi_p2_write_output_stream",
                        [
                            mod.local.get(outStream, i32),
                            mod.i32.add(mod.local.get(bodyPtr, i32), mod.i32.const(4)),
                            mod.local.get(bodyLen, i32),
                        ],
                        i32,
                    ),
                ),
                mod.call("__p2_output_stream_drop", [mod.local.get(outStream, i32)], none),
            ], none),
        ),
        mod.if(
            mod.i32.ne(mod.local.get(outBody, i32), mod.i32.const(0)),
            mod.call(
                "__p2_out_body_finish",
                [mod.local.get(outBody, i32), mod.i32.const(0), mod.i32.const(0), mod.i32.const(retPtr)],
                none,
            ),
        ),
        // 6. Block on pollable until future-incoming-response.get returns Some(...)
        // option<result<result<incoming-response, error-code>>>:
        //   +0 = option tag (1=Some), +8 = outer result tag (0=Ok), +16 = inner result tag (0=Ok), +24 = resp handle
        mod.block("__poll_done", [
            mod.loop("__poll_loop", mod.block(null, [
                mod.call("__p2_future_resp_get", [mod.local.get(future, i32), mod.i32.const(retPtr)], none),
                mod.br("__poll_done", mod.i32.ne(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0))),
                mod.local.set(pollable, mod.call("__p2_future_resp_subscribe", [mod.local.get(future, i32)], i32)),
                mod.call("__p2_pollable_block", [mod.local.get(pollable, i32)], none),
                mod.call("__p2_pollable_drop", [mod.local.get(pollable, i32)], none),
                mod.br("__poll_loop"),
            ], none)),
        ], none),
        mod.call("__p2_future_resp_drop", [mod.local.get(future, i32)], none),
        mod.if(
            mod.i32.or(
                mod.i32.ne(mod.i32.load8_u(8, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                mod.i32.ne(mod.i32.load8_u(16, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
            ),
            makeErrReturn(mod.i32.const(strs.responseError)),
        ),
        mod.local.set(resp, mod.i32.load(24, 0, mod.i32.const(retPtr))),
        // 7. Read HTTP status and response body
        mod.local.set(status, mod.call("__p2_in_resp_status", [mod.local.get(resp, i32)], i32)),
        mod.local.set(respBodyStr, mod.i32.const(strs.empty)),
        mod.call("__p2_in_resp_consume", [mod.local.get(resp, i32), mod.i32.const(retPtr)], none),
        mod.if(
            mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
            mod.block(null, [
                mod.local.set(inBody, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                mod.call("__p2_in_body_stream", [mod.local.get(inBody, i32), mod.i32.const(retPtr)], none),
                mod.if(
                    mod.i32.eq(mod.i32.load8_u(0, 0, mod.i32.const(retPtr)), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(inStream, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                        mod.local.set(
                            respBodyStr,
                            mod.call("__wasi_p2_read_input_stream", [mod.local.get(inStream, i32)], i32),
                        ),
                        mod.call("__p2_input_stream_drop", [mod.local.get(inStream, i32)], none),
                    ], none),
                ),
                mod.call("__p2_in_body_drop", [mod.local.get(inBody, i32)], none),
            ], none),
        ),
        mod.call("__p2_in_resp_drop", [mod.local.get(resp, i32)], none),
        // 8. Return Ok(body) for 2xx, or Err("<status> <body>") for non-2xx (matching NodeHostAdapter)
        mod.local.set(res, mod.call("__alloc", [mod.i32.const(16)], i32)),
        mod.if(
            mod.i32.and(
                mod.i32.ge_s(mod.local.get(status, i32), mod.i32.const(200)),
                mod.i32.lt_s(mod.local.get(status, i32), mod.i32.const(300)),
            ),
            mod.block(null, [
                mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(0)),
                mod.i32.store(8, 0, mod.local.get(res, i32), mod.local.get(respBodyStr, i32)),
            ], none),
            mod.block(null, [
                // Format 3-digit HTTP status + ' ' + respBodyStr
                mod.local.set(bodyLen, mod.i32.load(0, 0, mod.local.get(respBodyStr, i32))),
                mod.local.set(errStr, mod.call("__alloc", [mod.i32.add(mod.local.get(bodyLen, i32), mod.i32.const(8))], i32)),
                mod.i32.store(0, 0, mod.local.get(errStr, i32), mod.i32.add(mod.local.get(bodyLen, i32), mod.i32.const(4))),
                mod.local.set(d0, mod.i32.div_s(mod.local.get(status, i32), mod.i32.const(100))),
                mod.local.set(d1, mod.i32.rem_s(mod.i32.div_s(mod.local.get(status, i32), mod.i32.const(10)), mod.i32.const(10))),
                mod.local.set(d2, mod.i32.rem_s(mod.local.get(status, i32), mod.i32.const(10))),
                mod.i32.store8(4, 0, mod.local.get(errStr, i32), mod.i32.add(mod.local.get(d0, i32), mod.i32.const(48))),
                mod.i32.store8(5, 0, mod.local.get(errStr, i32), mod.i32.add(mod.local.get(d1, i32), mod.i32.const(48))),
                mod.i32.store8(6, 0, mod.local.get(errStr, i32), mod.i32.add(mod.local.get(d2, i32), mod.i32.const(48))),
                mod.i32.store8(7, 0, mod.local.get(errStr, i32), mod.i32.const(32)), // ' '
                mod.mem.copy(
                    mod.i32.add(mod.local.get(errStr, i32), mod.i32.const(8)),
                    mod.i32.add(mod.local.get(respBodyStr, i32), mod.i32.const(4)),
                    mod.local.get(bodyLen, i32),
                ),
                mod.i32.store(0, 0, mod.local.get(res, i32), mod.i32.const(1)),
                mod.i32.store(8, 0, mod.local.get(res, i32), mod.local.get(errStr, i32)),
            ], none),
        ),
        ], none),
        mod.local.get(res, i32),
    ], i32);

    mod.addFunction(
        "__wasi_p2_http_fetch",
        binaryen.createType([i32, i32, i32, i32]),
        i32,
        new Array(27).fill(i32),
        body,
    );

    if (used.has("httpGet")) {
        mod.addFunction(
            "httpGet",
            binaryen.createType([i32]),
            i32,
            [],
            mod.call("__wasi_p2_http_fetch", [mod.i32.const(0), mod.local.get(0, i32), mod.i32.const(0), mod.i32.const(0)], i32),
        );
    }
    if (used.has("httpPost")) {
        mod.addFunction(
            "httpPost",
            binaryen.createType([i32, i32]),
            i32,
            [],
            mod.call("__wasi_p2_http_fetch", [mod.i32.const(2), mod.local.get(0, i32), mod.i32.const(1), mod.local.get(1, i32)], i32),
        );
    }
    if (used.has("httpPut")) {
        mod.addFunction(
            "httpPut",
            binaryen.createType([i32, i32]),
            i32,
            [],
            mod.call("__wasi_p2_http_fetch", [mod.i32.const(3), mod.local.get(0, i32), mod.i32.const(1), mod.local.get(1, i32)], i32),
        );
    }
    if (used.has("httpDelete")) {
        mod.addFunction(
            "httpDelete",
            binaryen.createType([i32]),
            i32,
            [],
            mod.call("__wasi_p2_http_fetch", [mod.i32.const(4), mod.local.get(0, i32), mod.i32.const(0), mod.i32.const(0)], i32),
        );
    }
}

// =============================================================================
// WASI Preview 2 CLI / Clock / Random / Inline Host Builtins
// =============================================================================

function emitWasiP2Builtins(
    mod: binaryen.Module,
    used: ReadonlySet<string>,
    scratch: number,
    emptyStrPtr: number,
): void {
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;
    const none = binaryen.none;
    const retPtr = scratch + OFF_RET;

    // stdout_write / stderr_write / print / println
    if (used.has("stdout_write")) {
        const out = 1, len = 2, err = 3;
        mod.addFunction(
            "stdout_write",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32],
            mod.block(null, [
                mod.local.set(len, mod.i32.load(0, 0, mod.local.get(0, i32))),
                mod.local.set(out, mod.call("__p2_get_stdout", [], i32)),
                mod.local.set(
                    err,
                    mod.call(
                        "__wasi_p2_write_output_stream",
                        [mod.local.get(out, i32), mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)), mod.local.get(len, i32)],
                        i32,
                    ),
                ),
                mod.call("__p2_output_stream_drop", [mod.local.get(out, i32)], none),
                mod.if(mod.i32.eq(mod.local.get(err, i32), mod.i32.const(0)), mod.local.get(len, i32), mod.i32.const(-1)),
            ], i32),
        );
    }

    if (used.has("stderr_write")) {
        const out = 1, len = 2, err = 3;
        mod.addFunction(
            "stderr_write",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32],
            mod.block(null, [
                mod.local.set(len, mod.i32.load(0, 0, mod.local.get(0, i32))),
                mod.local.set(out, mod.call("__p2_get_stderr", [], i32)),
                mod.local.set(
                    err,
                    mod.call(
                        "__wasi_p2_write_output_stream",
                        [mod.local.get(out, i32), mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)), mod.local.get(len, i32)],
                        i32,
                    ),
                ),
                mod.call("__p2_output_stream_drop", [mod.local.get(out, i32)], none),
                mod.if(mod.i32.eq(mod.local.get(err, i32), mod.i32.const(0)), mod.local.get(len, i32), mod.i32.const(-1)),
            ], i32),
        );
    }

    if (used.has("print")) {
        const out = 1;
        mod.addFunction(
            "print",
            binaryen.createType([i32]),
            i32,
            [i32],
            mod.block(null, [
                mod.local.set(out, mod.call("__p2_get_stdout", [], i32)),
                mod.drop(
                    mod.call(
                        "__wasi_p2_write_output_stream",
                        [
                            mod.local.get(out, i32),
                            mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)),
                            mod.i32.load(0, 0, mod.local.get(0, i32)),
                        ],
                        i32,
                    ),
                ),
                mod.call("__p2_output_stream_drop", [mod.local.get(out, i32)], none),
                mod.local.get(0, i32),
            ], i32),
        );
    }

    if (used.has("println")) {
        const out = 1;
        mod.addFunction(
            "println",
            binaryen.createType([i32]),
            i32,
            [i32],
            mod.block(null, [
                mod.local.set(out, mod.call("__p2_get_stdout", [], i32)),
                mod.drop(
                    mod.call(
                        "__wasi_p2_write_output_stream",
                        [
                            mod.local.get(out, i32),
                            mod.i32.add(mod.local.get(0, i32), mod.i32.const(4)),
                            mod.i32.load(0, 0, mod.local.get(0, i32)),
                        ],
                        i32,
                    ),
                ),
                mod.i32.store8(0, 0, mod.i32.const(scratch + OFF_NEWLINE), mod.i32.const(0x0A)),
                mod.drop(
                    mod.call(
                        "__wasi_p2_write_output_stream",
                        [mod.local.get(out, i32), mod.i32.const(scratch + OFF_NEWLINE), mod.i32.const(1)],
                        i32,
                    ),
                ),
                mod.call("__p2_output_stream_drop", [mod.local.get(out, i32)], none),
                mod.local.get(0, i32),
            ], i32),
        );
    }

    if (used.has("stdin_read_all")) {
        const inp = 0, str = 1;
        mod.addFunction(
            "stdin_read_all",
            none,
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(inp, mod.call("__p2_get_stdin", [], i32)),
                mod.local.set(str, mod.call("__wasi_p2_read_input_stream", [mod.local.get(inp, i32)], i32)),
                mod.call("__p2_input_stream_drop", [mod.local.get(inp, i32)], none),
                mod.local.get(str, i32),
            ], i32),
        );
    }

    // cli_args() -> Array<String> (skipping argv[0] to match Edict / Node convention)
    if (used.has("cli_args")) {
        const listPtr = 0, count = 1, userCount = 2, arrBase = 3, arrPtr = 4, i = 5, sPtr = 6, sLen = 7, edictStr = 8;
        const makeEmpty = mod.block(null, [
            mod.local.set(arrBase, mod.call("__alloc", [mod.i32.const(12)], i32)),
            mod.i32.store(0, 0, mod.local.get(arrBase, i32), mod.i32.const(ARRAY_MAGIC)),
            mod.i32.store(4, 0, mod.local.get(arrBase, i32), mod.i32.const(0)),
            mod.i32.store(8, 0, mod.local.get(arrBase, i32), mod.i32.const(0)),
            mod.i32.add(mod.local.get(arrBase, i32), mod.i32.const(8)),
        ], i32);

        mod.addFunction(
            "cli_args",
            none,
            i32,
            new Array(9).fill(i32),
            mod.block(null, [
                mod.call("__p2_get_arguments", [mod.i32.const(retPtr)], none),
                mod.local.set(listPtr, mod.i32.load(0, 0, mod.i32.const(retPtr))),
                mod.local.set(count, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                mod.if(
                    mod.i32.le_u(mod.local.get(count, i32), mod.i32.const(1)),
                    makeEmpty,
                    mod.block(null, [
                        mod.local.set(userCount, mod.i32.sub(mod.local.get(count, i32), mod.i32.const(1))),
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
                        mod.loop("__p2_args_loop", mod.block(null, [
                            mod.local.set(
                                sPtr,
                                mod.i32.load(
                                    0, 0,
                                    mod.i32.add(
                                        mod.local.get(listPtr, i32),
                                        mod.i32.shl(mod.i32.add(mod.local.get(i, i32), mod.i32.const(1)), mod.i32.const(3)),
                                    ),
                                ),
                            ),
                            mod.local.set(
                                sLen,
                                mod.i32.load(
                                    4, 0,
                                    mod.i32.add(
                                        mod.local.get(listPtr, i32),
                                        mod.i32.shl(mod.i32.add(mod.local.get(i, i32), mod.i32.const(1)), mod.i32.const(3)),
                                    ),
                                ),
                            ),
                            mod.local.set(
                                edictStr,
                                mod.call("__alloc", [mod.i32.add(mod.local.get(sLen, i32), mod.i32.const(4))], i32),
                            ),
                            mod.i32.store(0, 0, mod.local.get(edictStr, i32), mod.local.get(sLen, i32)),
                            mod.mem.copy(
                                mod.i32.add(mod.local.get(edictStr, i32), mod.i32.const(4)),
                                mod.local.get(sPtr, i32),
                                mod.local.get(sLen, i32),
                            ),
                            mod.i32.store(
                                4, 0,
                                mod.i32.add(mod.local.get(arrPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                                mod.local.get(edictStr, i32),
                            ),
                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            mod.br("__p2_args_loop", mod.i32.lt_u(mod.local.get(i, i32), mod.local.get(userCount, i32))),
                        ], none)),
                        mod.local.get(arrPtr, i32),
                    ], i32),
                ),
            ], i32),
        );
    }

    // env_get / env
    if (used.has("env_get") || used.has("env")) {
        // __p2_env_find(namePtr: i32) -> i32 (Edict String ptr or 0)
        const namePtr = 0, nameLen = 1, listPtr = 2, count = 3, i = 4, entry = 5;
        const kPtr = 6, kLen = 7, vPtr = 8, vLen = 9, j = 10, matched = 11, result = 12;
        mod.addFunction(
            "__p2_env_find",
            binaryen.createType([i32]),
            i32,
            new Array(12).fill(i32),
            mod.block(null, [
                mod.local.set(result, mod.i32.const(0)),
                mod.local.set(nameLen, mod.i32.load(0, 0, mod.local.get(namePtr, i32))),
                mod.call("__p2_get_environment", [mod.i32.const(retPtr)], none),
                mod.local.set(listPtr, mod.i32.load(0, 0, mod.i32.const(retPtr))),
                mod.local.set(count, mod.i32.load(4, 0, mod.i32.const(retPtr))),
                mod.if(
                    mod.i32.gt_u(mod.local.get(count, i32), mod.i32.const(0)),
                    mod.block("__p2_env_done", [
                        mod.local.set(i, mod.i32.const(0)),
                        mod.loop("__p2_env_loop", mod.block(null, [
                            mod.local.set(
                                entry,
                                mod.i32.add(mod.local.get(listPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(4))),
                            ),
                            mod.local.set(kPtr, mod.i32.load(0, 0, mod.local.get(entry, i32))),
                            mod.local.set(kLen, mod.i32.load(4, 0, mod.local.get(entry, i32))),
                            mod.if(
                                mod.i32.eq(mod.local.get(kLen, i32), mod.local.get(nameLen, i32)),
                                mod.block(null, [
                                    mod.local.set(matched, mod.i32.const(1)),
                                    mod.local.set(j, mod.i32.const(0)),
                                    mod.block("__p2_ecmp_done", [
                                        mod.loop("__p2_ecmp_loop", mod.block(null, [
                                            mod.br("__p2_ecmp_done", mod.i32.ge_u(mod.local.get(j, i32), mod.local.get(nameLen, i32))),
                                            mod.if(
                                                mod.i32.ne(
                                                    mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(kPtr, i32), mod.local.get(j, i32))),
                                                    mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(namePtr, i32), mod.local.get(j, i32))),
                                                ),
                                                mod.block(null, [
                                                    mod.local.set(matched, mod.i32.const(0)),
                                                    mod.br("__p2_ecmp_done"),
                                                ], none),
                                            ),
                                            mod.local.set(j, mod.i32.add(mod.local.get(j, i32), mod.i32.const(1))),
                                            mod.br("__p2_ecmp_loop"),
                                        ], none)),
                                    ], none),
                                    mod.if(
                                        mod.local.get(matched, i32),
                                        mod.block(null, [
                                            mod.local.set(vPtr, mod.i32.load(8, 0, mod.local.get(entry, i32))),
                                            mod.local.set(vLen, mod.i32.load(12, 0, mod.local.get(entry, i32))),
                                            mod.local.set(
                                                result,
                                                mod.call("__alloc", [mod.i32.add(mod.local.get(vLen, i32), mod.i32.const(4))], i32),
                                            ),
                                            mod.i32.store(0, 0, mod.local.get(result, i32), mod.local.get(vLen, i32)),
                                            mod.mem.copy(
                                                mod.i32.add(mod.local.get(result, i32), mod.i32.const(4)),
                                                mod.local.get(vPtr, i32),
                                                mod.local.get(vLen, i32),
                                            ),
                                            mod.br("__p2_env_done"),
                                        ], none),
                                    ),
                                ], none),
                            ),
                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            mod.br("__p2_env_loop", mod.i32.lt_u(mod.local.get(i, i32), mod.local.get(count, i32))),
                        ], none)),
                    ], none),
                ),
                mod.local.get(result, i32),
            ], i32),
        );
    }

    if (used.has("env_get")) {
        const s = 1, opt = 2;
        mod.addFunction(
            "env_get",
            binaryen.createType([i32]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(s, mod.call("__p2_env_find", [mod.local.get(0, i32)], i32)),
                mod.local.set(opt, mod.call("__alloc", [mod.i32.const(16)], i32)),
                mod.if(
                    mod.i32.eq(mod.local.get(s, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(opt, i32), mod.i32.const(0)),
                        mod.i32.store(8, 0, mod.local.get(opt, i32), mod.i32.const(0)),
                    ], none),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(opt, i32), mod.i32.const(1)),
                        mod.i32.store(8, 0, mod.local.get(opt, i32), mod.local.get(s, i32)),
                    ], none),
                ),
                mod.local.get(opt, i32),
            ], i32),
        );
    }

    if (used.has("env")) {
        const s = 1;
        mod.addFunction(
            "env",
            binaryen.createType([i32]),
            i32,
            [i32],
            mod.block(null, [
                mod.local.set(s, mod.call("__p2_env_find", [mod.local.get(0, i32)], i32)),
                mod.if(mod.i32.eq(mod.local.get(s, i32), mod.i32.const(0)), mod.i32.const(emptyStrPtr), mod.local.get(s, i32)),
            ], i32),
        );
    }

    // clock_now_ms / now via wasi:clocks/wall-clock@0.2.0#now
    const emitClock = (fnName: string): void => {
        mod.addFunction(
            fnName,
            none,
            i64,
            [],
            mod.block(null, [
                mod.call("__p2_wall_clock_now", [mod.i32.const(retPtr)], none),
                mod.i64.add(
                    mod.i64.mul(mod.i64.load(0, 0, mod.i32.const(retPtr)), mod.i64.const(1000, 0)),
                    mod.i64.div_u(
                        mod.i64.extend_u.i32(mod.i32.load(8, 0, mod.i32.const(retPtr))),
                        mod.i64.const(1_000_000, 0),
                    ),
                ),
            ], i64),
        );
    };
    if (used.has("clock_now_ms")) emitClock("clock_now_ms");
    if (used.has("now")) emitClock("now");

    // proc_exit / exit via wasi:cli/exit@0.2.0#exit
    if (used.has("proc_exit")) {
        mod.addFunction(
            "proc_exit",
            binaryen.createType([i32]),
            none,
            [],
            mod.call("__p2_cli_exit", [mod.i32.ne(mod.local.get(0, i32), mod.i32.const(0))], none),
        );
    }
    if (used.has("exit")) {
        mod.addFunction(
            "exit",
            binaryen.createType([i32]),
            i32,
            [],
            mod.block(null, [
                mod.call("__p2_cli_exit", [mod.i32.ne(mod.local.get(0, i32), mod.i32.const(0))], none),
                mod.local.get(0, i32),
            ], i32),
        );
    }

    // randomInt / randomFloat / randomUuid via wasi:random/random@0.2.0#get-random-u64
    if (used.has("randomInt")) {
        const min = 0, max = 1, span = 2, r = 3;
        mod.addFunction(
            "randomInt",
            binaryen.createType([i32, i32]),
            i32,
            [i64, i64],
            mod.if(
                mod.i32.le_s(mod.local.get(max, i32), mod.local.get(min, i32)),
                mod.local.get(min, i32),
                mod.block(null, [
                    mod.local.set(
                        span,
                        mod.i64.add(
                            mod.i64.sub(
                                mod.i64.extend_s.i32(mod.local.get(max, i32)),
                                mod.i64.extend_s.i32(mod.local.get(min, i32)),
                            ),
                            mod.i64.const(1, 0),
                        ),
                    ),
                    mod.local.set(r, mod.call("__p2_random_u64", [], i64)),
                    mod.i32.add(
                        mod.local.get(min, i32),
                        mod.i32.wrap.i64(mod.i64.rem_u(mod.local.get(r, i64), mod.local.get(span, i64))),
                    ),
                ], i32),
            ),
        );
    }

    if (used.has("randomFloat")) {
        mod.addFunction(
            "randomFloat",
            none,
            f64,
            [],
            mod.f64.div(
                mod.f64.convert_s.i64(mod.i64.shr_u(mod.call("__p2_random_u64", [], i64), mod.i64.const(11, 0))),
                mod.f64.const(9007199254740992),
            ),
        );
    }

    if (used.has("randomUuid")) {
        const r0 = 0, r1 = 1, strPtr = 2, outPos = 3, idx = 4, bVal = 5, hi = 6, lo = 7;
        const hexDigit = (nib: binaryen.ExpressionRef): binaryen.ExpressionRef =>
            mod.if(
                mod.i32.lt_u(nib, mod.i32.const(10)),
                mod.i32.add(nib, mod.i32.const(48)),
                mod.i32.add(nib, mod.i32.const(87)),
            );
        mod.addFunction(
            "randomUuid",
            none,
            i32,
            [i64, i64, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(r0, mod.call("__p2_random_u64", [], i64)),
                mod.local.set(r1, mod.call("__p2_random_u64", [], i64)),
                mod.i64.store(0, 0, mod.i32.const(scratch + OFF_MISC), mod.local.get(r0, i64)),
                mod.i64.store(8, 0, mod.i32.const(scratch + OFF_MISC), mod.local.get(r1, i64)),
                // Set RFC 4122 v4 version & variant bits
                mod.i32.store8(
                    6, 0, mod.i32.const(scratch + OFF_MISC),
                    mod.i32.or(
                        mod.i32.and(mod.i32.load8_u(6, 0, mod.i32.const(scratch + OFF_MISC)), mod.i32.const(0x0F)),
                        mod.i32.const(0x40),
                    ),
                ),
                mod.i32.store8(
                    8, 0, mod.i32.const(scratch + OFF_MISC),
                    mod.i32.or(
                        mod.i32.and(mod.i32.load8_u(8, 0, mod.i32.const(scratch + OFF_MISC)), mod.i32.const(0x3F)),
                        mod.i32.const(0x80),
                    ),
                ),
                mod.local.set(strPtr, mod.call("__alloc", [mod.i32.const(40)], i32)),
                mod.i32.store(0, 0, mod.local.get(strPtr, i32), mod.i32.const(36)),
                mod.local.set(outPos, mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4))),
                mod.local.set(idx, mod.i32.const(0)),
                mod.loop("__p2_uuid_loop", mod.block(null, [
                    mod.if(
                        mod.i32.or(
                            mod.i32.or(
                                mod.i32.eq(mod.local.get(idx, i32), mod.i32.const(4)),
                                mod.i32.eq(mod.local.get(idx, i32), mod.i32.const(6)),
                            ),
                            mod.i32.or(
                                mod.i32.eq(mod.local.get(idx, i32), mod.i32.const(8)),
                                mod.i32.eq(mod.local.get(idx, i32), mod.i32.const(10)),
                            ),
                        ),
                        mod.block(null, [
                            mod.i32.store8(0, 0, mod.local.get(outPos, i32), mod.i32.const(45)),
                            mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(1))),
                        ], none),
                    ),
                    mod.local.set(bVal, mod.i32.load8_u(0, 0, mod.i32.add(mod.i32.const(scratch + OFF_MISC), mod.local.get(idx, i32)))),
                    mod.local.set(hi, mod.i32.shr_u(mod.local.get(bVal, i32), mod.i32.const(4))),
                    mod.local.set(lo, mod.i32.and(mod.local.get(bVal, i32), mod.i32.const(0x0F))),
                    mod.i32.store8(0, 0, mod.local.get(outPos, i32), hexDigit(mod.local.get(hi, i32))),
                    mod.i32.store8(1, 0, mod.local.get(outPos, i32), hexDigit(mod.local.get(lo, i32))),
                    mod.local.set(outPos, mod.i32.add(mod.local.get(outPos, i32), mod.i32.const(2))),
                    mod.local.set(idx, mod.i32.add(mod.local.get(idx, i32), mod.i32.const(1))),
                    mod.br("__p2_uuid_loop", mod.i32.lt_u(mod.local.get(idx, i32), mod.i32.const(16))),
                ], none)),
                mod.local.get(strPtr, i32),
            ], i32),
        );
    }

    // Pure inline WASM host-kind stdlib builtins
    if (used.has("toString")) {
        mod.addFunction("toString", binaryen.createType([i32]), i32, [], mod.local.get(0, i32));
    }
    if (used.has("string_repeat")) {
        const s = 0, count = 1, slen = 2, total = 3, dst = 4, i = 5;
        mod.addFunction(
            "string_repeat",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32],
            mod.if(
                mod.i32.le_s(mod.local.get(count, i32), mod.i32.const(0)),
                mod.i32.const(emptyStrPtr),
                mod.block(null, [
                    mod.local.set(slen, mod.i32.load(0, 0, mod.local.get(s, i32))),
                    mod.if(
                        mod.i32.eq(mod.local.get(slen, i32), mod.i32.const(0)),
                        mod.i32.const(emptyStrPtr),
                        mod.block(null, [
                            mod.local.set(total, mod.i32.mul(mod.local.get(slen, i32), mod.local.get(count, i32))),
                            mod.local.set(dst, mod.call("__alloc", [mod.i32.add(mod.local.get(total, i32), mod.i32.const(4))], i32)),
                            mod.i32.store(0, 0, mod.local.get(dst, i32), mod.local.get(total, i32)),
                            mod.local.set(i, mod.i32.const(0)),
                            mod.loop("__p2_rep_loop", mod.block(null, [
                                mod.mem.copy(
                                    mod.i32.add(
                                        mod.i32.add(mod.local.get(dst, i32), mod.i32.const(4)),
                                        mod.i32.mul(mod.local.get(i, i32), mod.local.get(slen, i32)),
                                    ),
                                    mod.i32.add(mod.local.get(s, i32), mod.i32.const(4)),
                                    mod.local.get(slen, i32),
                                ),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br("__p2_rep_loop", mod.i32.lt_s(mod.local.get(i, i32), mod.local.get(count, i32))),
                            ], none)),
                            mod.local.get(dst, i32),
                        ], i32),
                    ),
                ], i32),
            ),
        );
    }
    if (used.has("isSome")) {
        mod.addFunction("isSome", binaryen.createType([i32]), i32, [], mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)));
    }
    if (used.has("isNone")) {
        mod.addFunction("isNone", binaryen.createType([i32]), i32, [], mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)));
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
        mod.addFunction("isOk", binaryen.createType([i32]), i32, [], mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)));
    }
    if (used.has("isErr")) {
        mod.addFunction("isErr", binaryen.createType([i32]), i32, [], mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)));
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
}

// =============================================================================
// WASI Preview 2 Command Entrypoint (wasi:cli/run@0.2.0#run)
// =============================================================================

function emitWasiCliRunEntrypoint(
    mod: binaryen.Module,
    mainFn: IRFunction | undefined,
    wasmFnNames: ReadonlyMap<string, string>,
    mainReturnsInt: boolean,
): void {
    const i32 = binaryen.i32;
    const none = binaryen.none;

    if (!mainFn) {
        mod.addFunction("__wasi_cli_run", none, i32, [], mod.i32.const(0));
        mod.addFunctionExport("__wasi_cli_run", "wasi:cli/run@0.2.0#run");
        return;
    }

    const targetName = wasmFnNames.get("main") ?? "main";
    const returnType = mainFn.body.length === 0 ? none : edictTypeToWasm(mainFn.resolvedReturnType);
    const callMain = mod.call(targetName, [mod.i32.const(0)], returnType);

    if (returnType === none) {
        mod.addFunction(
            "__wasi_cli_run",
            none,
            i32,
            [],
            mod.block(null, [callMain, mod.i32.const(0)], i32),
        );
    } else if (mainReturnsInt) {
        const ret = 0;
        mod.addFunction(
            "__wasi_cli_run",
            none,
            i32,
            [i32],
            mod.block(null, [
                mod.local.set(ret, callMain),
                mod.i32.ne(mod.local.get(ret, i32), mod.i32.const(0)),
            ], i32),
        );
    } else {
        mod.addFunction(
            "__wasi_cli_run",
            none,
            i32,
            [],
            mod.block(null, [mod.drop(callMain), mod.i32.const(0)], i32),
        );
    }

    mod.addFunctionExport("__wasi_cli_run", "wasi:cli/run@0.2.0#run");
}

// =============================================================================
// Component Encoding & Validation via wasm-tools + Cranelift AOT via wasmtime
// =============================================================================

function encodeAndValidateComponent(
    coreWasm: Uint8Array,
    world: "proxy" | "http-client",
    wasmToolsBin: string,
):
    | { ok: true; component: Uint8Array }
    | { ok: false; error: "wasm_tools_not_found" | "component_encode_failed"; message: string } {
    const tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-http-comp-"));
    try {
        const witDir = join(tempDir, "wit");
        mkdirSync(join(witDir, "deps", "io"), { recursive: true });
        mkdirSync(join(witDir, "deps", "clocks"), { recursive: true });
        mkdirSync(join(witDir, "deps", "random"), { recursive: true });
        mkdirSync(join(witDir, "deps", "cli"), { recursive: true });

        writeFileSync(join(witDir, "deps", "io", "io.wit"), WIT_IO_0_2_0, "utf-8");
        writeFileSync(join(witDir, "deps", "clocks", "clocks.wit"), WIT_CLOCKS_0_2_0, "utf-8");
        writeFileSync(join(witDir, "deps", "random", "random.wit"), WIT_RANDOM_0_2_0, "utf-8");
        writeFileSync(join(witDir, "deps", "cli", "cli.wit"), WIT_CLI_0_2_0, "utf-8");

        if (world === "proxy") {
            writeFileSync(join(witDir, "http.wit"), WIT_HTTP_0_2_0, "utf-8");
        } else {
            mkdirSync(join(witDir, "deps", "http"), { recursive: true });
            writeFileSync(join(witDir, "deps", "http", "http.wit"), WIT_HTTP_0_2_0, "utf-8");
            writeFileSync(join(witDir, "client.wit"), WIT_HTTP_CLIENT_WORLD, "utf-8");
        }

        const corePath = join(tempDir, "core.wasm");
        const embeddedPath = join(tempDir, "embedded.wasm");
        const compPath = join(tempDir, "component.wasm");
        writeFileSync(corePath, coreWasm);

        const runWasmTools = (args: string[]): { ok: true } | { ok: false; notFound: boolean; message: string } => {
            try {
                execFileSync(wasmToolsBin, args, {
                    encoding: "utf-8",
                    stdio: ["ignore", "pipe", "pipe"],
                });
                return { ok: true };
            } catch (err: unknown) {
                const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
                if (e.code === "ENOENT") {
                    return {
                        ok: false,
                        notFound: true,
                        message: `wasm-tools binary "${wasmToolsBin}" not found on PATH`,
                    };
                }
                const stderr = typeof e.stderr === "string"
                    ? e.stderr.trim()
                    : e.stderr
                        ? e.stderr.toString("utf-8").trim()
                        : e.message;
                return { ok: false, notFound: false, message: stderr || `wasm-tools ${args[0]} failed` };
            }
        };

        const embedRes = runWasmTools([
            "component",
            "embed",
            witDir,
            "--world",
            world,
            corePath,
            "-o",
            embeddedPath,
        ]);
        if (!embedRes.ok) {
            return {
                ok: false,
                error: embedRes.notFound ? "wasm_tools_not_found" : "component_encode_failed",
                message: embedRes.message,
            };
        }

        const newRes = runWasmTools(["component", "new", embeddedPath, "-o", compPath]);
        if (!newRes.ok) {
            return {
                ok: false,
                error: newRes.notFound ? "wasm_tools_not_found" : "component_encode_failed",
                message: newRes.message,
            };
        }

        const valRes = runWasmTools(["validate", "--features", "component-model", compPath]);
        if (!valRes.ok) {
            return {
                ok: false,
                error: valRes.notFound ? "wasm_tools_not_found" : "component_encode_failed",
                message: valRes.message,
            };
        }

        return { ok: true, component: new Uint8Array(readFileSync(compPath)) };
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

function compileComponentToCwasm(
    component: Uint8Array,
    options: { optLevel?: "0" | "1" | "2" | "s"; target?: string; wasmtimeBin?: string },
):
    | { ok: true; cwasm: Uint8Array; compileDurationMs: number }
    | { ok: false; error: "wasmtime_not_found" | "aot_compile_failed"; message: string } {
    const wasmtimeBin = options.wasmtimeBin ?? "wasmtime";
    const optLevel = options.optLevel ?? "2";
    const tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-http-aot-"));
    try {
        const compPath = join(tempDir, "component.wasm");
        const cwasmPath = join(tempDir, "component.cwasm");
        writeFileSync(compPath, component);

        const cliArgs = ["compile", "-O", `opt-level=${optLevel}`];
        if (options.target) {
            cliArgs.push("--target", options.target);
        }
        cliArgs.push("-o", cwasmPath, compPath);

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
        return { ok: true, cwasm: new Uint8Array(readFileSync(cwasmPath)), compileDurationMs };
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
}

function persistIfRequested(bytes: Uint8Array, outputPath?: string): string | undefined {
    if (!outputPath) return undefined;
    const abs = resolve(outputPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
    return abs;
}

function isWasmMagicBytes(bytes: Uint8Array): boolean {
    return (
        bytes.length >= 4
        && bytes[0] === 0x00
        && bytes[1] === 0x61
        && bytes[2] === 0x73
        && bytes[3] === 0x6D
    );
}

function allocateEphemeralPort(host: string): Promise<number> {
    return new Promise<number>((resolvePort, rejectPort) => {
        const srv = createServer();
        srv.unref();
        srv.once("error", rejectPort);
        srv.listen(0, host, () => {
            const addr = srv.address();
            if (!addr || typeof addr === "string") {
                srv.close(() => rejectPort(new Error("Could not determine ephemeral port")));
                return;
            }
            const port = addr.port;
            srv.close(err => {
                if (err) rejectPort(err);
                else resolvePort(port);
            });
        });
    });
}

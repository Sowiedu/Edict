// =============================================================================
// WASI I/O domain - general-purpose OS/CLI I/O builtins
// =============================================================================
// First-class composable OS/CLI I/O primitives backed by:
// - NodeHostAdapter (and compatible EdictHostAdapter implementations) under JS runtimes
// - Pure wasi_snapshot_preview1 syscalls when compiled via compileToWasi()

import type { BuiltinDef } from "../builtin-types.js";
import type { TypeExpr } from "../../ast/types.js";
import {
    INT_TYPE,
    INT64_TYPE,
    STRING_TYPE,
    VOID_TYPE,
    ARRAY_STRING_TYPE,
    RESULT_STRING_TYPE,
    RESULT_INT_STRING_TYPE,
} from "../../ast/type-constants.js";
import {
    readString,
    writeStringResult,
    writeArrayResult,
    writeResultValue,
    type HostContext,
} from "../host-helpers.js";

const OPTION_STRING_TYPE: TypeExpr = { kind: "option", inner: STRING_TYPE };

/**
 * Allocate an Option<T> value on the WASM heap matching EnumLayout("Option"):
 * None -> tag=0, Some(v) -> tag=1 with payload at offset 8.
 */
function writeOptionValue(ctx: HostContext, isSome: boolean, value: number): number {
    return writeResultValue(ctx.state, isSome ? 1 : 0, value);
}

/** First-class WASI / OS CLI I/O builtins. */
export const WASI_BUILTINS: BuiltinDef[] = [
    {
        name: "stdout_write",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE],
            effects: ["io"],
            returnType: INT_TYPE,
        },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (strPtr: number): number => {
                const text = readString(ctx.state, strPtr, ctx.decoder);
                ctx.state.outputParts.push(text);
                if (ctx.adapter.writeStdout) {
                    return ctx.adapter.writeStdout(text);
                }
                return ctx.encoder.encode(text).length;
            },
        },
    },
    {
        name: "stderr_write",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE],
            effects: ["io"],
            returnType: INT_TYPE,
        },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (strPtr: number): number => {
                const text = readString(ctx.state, strPtr, ctx.decoder);
                if (ctx.adapter.writeStderr) {
                    return ctx.adapter.writeStderr(text);
                }
                return ctx.encoder.encode(text).length;
            },
        },
    },
    {
        name: "stdin_read_all",
        type: {
            kind: "fn_type",
            params: [],
            effects: ["io"],
            returnType: STRING_TYPE,
        },
        nondeterministic: true,
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (): number => {
                const text = ctx.adapter.readStdin ? ctx.adapter.readStdin() : "";
                return writeStringResult(ctx.state, text, ctx.encoder);
            },
        },
    },
    {
        name: "cli_args",
        type: {
            kind: "fn_type",
            params: [],
            effects: ["reads"],
            returnType: ARRAY_STRING_TYPE,
        },
        nondeterministic: true,
        provenance: "io:env",
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (): number => {
                const rawArgs = ctx.adapter.args();
                const ptrs = rawArgs.map(arg => writeStringResult(ctx.state, arg, ctx.encoder));
                return writeArrayResult(ctx.state, ptrs);
            },
        },
    },
    {
        name: "env_get",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE],
            effects: ["reads"],
            returnType: OPTION_STRING_TYPE,
        },
        nondeterministic: true,
        provenance: "io:env",
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (namePtr: number): number => {
                const name = readString(ctx.state, namePtr, ctx.decoder);
                if (ctx.adapter.envGet) {
                    const val = ctx.adapter.envGet(name);
                    if (val === undefined) {
                        return writeOptionValue(ctx, false, 0);
                    }
                    const valPtr = writeStringResult(ctx.state, val, ctx.encoder);
                    return writeOptionValue(ctx, true, valPtr);
                }
                const fallback = ctx.adapter.env(name);
                if (fallback === "") {
                    return writeOptionValue(ctx, false, 0);
                }
                const valPtr = writeStringResult(ctx.state, fallback, ctx.encoder);
                return writeOptionValue(ctx, true, valPtr);
            },
        },
    },
    {
        name: "clock_now_ms",
        type: {
            kind: "fn_type",
            params: [],
            effects: ["reads"],
            returnType: INT64_TYPE,
        },
        nondeterministic: true,
        provenance: "io:clock",
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (): bigint => {
                return ctx.adapter.clockNowMs ? ctx.adapter.clockNowMs() : BigInt(Date.now());
            },
        },
    },
    {
        name: "fs_read_file",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE],
            effects: ["reads"],
            returnType: RESULT_STRING_TYPE,
        },
        nondeterministic: true,
        provenance: "io:file",
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (pathPtr: number): number => {
                const result = ctx.adapter.readFile(readString(ctx.state, pathPtr, ctx.decoder));
                if (result.ok) {
                    const strPtr = writeStringResult(ctx.state, result.data, ctx.encoder);
                    return writeResultValue(ctx.state, 0, strPtr);
                }
                const errPtr = writeStringResult(ctx.state, result.error, ctx.encoder);
                return writeResultValue(ctx.state, 1, errPtr);
            },
        },
    },
    {
        name: "fs_write_file",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, STRING_TYPE],
            effects: ["writes"],
            returnType: RESULT_INT_STRING_TYPE,
        },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (pathPtr: number, contentPtr: number): number => {
                const path = readString(ctx.state, pathPtr, ctx.decoder);
                const content = readString(ctx.state, contentPtr, ctx.decoder);
                const result = ctx.adapter.writeFile(path, content);
                if (result.ok) {
                    const byteLen = ctx.encoder.encode(content).length;
                    return writeResultValue(ctx.state, 0, byteLen);
                }
                const errPtr = writeStringResult(ctx.state, result.error, ctx.encoder);
                return writeResultValue(ctx.state, 1, errPtr);
            },
        },
    },
    {
        name: "proc_exit",
        type: {
            kind: "fn_type",
            params: [INT_TYPE],
            effects: ["io"],
            returnType: VOID_TYPE,
        },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (code: number): void => {
                ctx.adapter.exit(code);
            },
        },
    },
];

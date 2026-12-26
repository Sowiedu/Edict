// =============================================================================
// Builtin Registry — runtime concerns (host imports + WASM generators)
// =============================================================================
// Re-exports type metadata from builtin-meta.ts (Node-free) and adds
// runtime-specific code: createHostImports (needs NodeHostAdapter) and
// generateWasmBuiltins (needs binaryen). Only codegen should import this.
//
// For type metadata only (resolver, checker, effects), import from
// builtin-meta.ts or builtins.ts instead.

import type { EdictHostAdapter } from "../codegen/host-adapter.js";
import { NodeHostAdapter } from "../codegen/node-host-adapter.js";
import { readString, writeStringResult, type RuntimeState, type HostContext } from "./host-helpers.js";
import type * as binaryen from "../codegen/wasm-encoder.js";
import type { BuiltinDef } from "./builtin-types.js";

import type { ReplayEntry } from "../codegen/replay-types.js";
import {
    generateArrayPushCowHelper,
    generateArraySetCowHelper,
    generateArrayPopCowHelper,
    generateStringConcatCowHelper,
} from "../codegen/wasm-runtime-builtins.js";

// Re-export types so consumers can import from registry or builtin-types
export type { BuiltinDef, BuiltinImpl } from "./builtin-types.js";

// Re-export all metadata from builtin-meta (the Node-free source of truth)
export { ALL_BUILTINS, BUILTIN_FUNCTIONS, isBuiltin, getBuiltin } from "./builtin-meta.js";
export type { BuiltinFunction } from "./builtin-meta.js";

// Import ALL_BUILTINS locally for use in createHostImports/generateWasmBuiltins
import { ALL_BUILTINS } from "./builtin-meta.js";

// =============================================================================
// Replay log mode — controls record/replay behavior for nondeterministic builtins
// =============================================================================

/** Record mode: log nondeterministic host calls. */
export type ReplayLogRecord = { mode: "record"; entries: ReplayEntry[] };
/** Replay mode: return pre-recorded values. */
export type ReplayLogReplay = { mode: "replay"; entries: ReplayEntry[]; cursor: { i: number } };
/** Combined replay log type. */
export type ReplayLog = ReplayLogRecord | ReplayLogReplay;

/**
 * Host method kinds recorded/replayed at the EdictHostAdapter boundary.
 * Builtins delegating to these adapter methods (e.g., env, args) must NOT
 * also be wrapped in `wrapForReplay`, otherwise they get double-recorded
 * and fail replay with `replay_token_exhausted`.
 */
export const ADAPTER_RECORDED_KINDS: ReadonlySet<string> = new Set([
    "fetch",
    "readFile",
    "writeFile",
    "env",
    "envGet",
    "args",
    "sha256",
    "md5",
    "hmac",
    "exit",
    "cli_args",
    "env_get",
    "fs_read_file",
    "readStdin",
    "stdin_read_all",
]);

/**
 * Wrap a non-adapter nondeterministic host function for record or replay mode.
 * - String-returning builtins (e.g., `randomUuid`) record/replay the decoded JS
 *   string and allocate fresh WASM heap memory on replay via `writeStringResult`.
 * - Int64/BigInt-returning builtins (e.g., `now`) serialize BigInt as a decimal
 *   string so `JSON.stringify(replayToken)` never throws, and restore `BigInt`
 *   on replay.
 */
function wrapForReplay(
    def: BuiltinDef,
    fn: Function,
    log: ReplayLog,
    ctx: HostContext,
): Function {
    const retType = def.type.returnType;
    const returnsString = retType.kind === "basic" && retType.name === "String";
    const returnsInt64 = retType.kind === "basic" && retType.name === "Int64";

    if (log.mode === "record") {
        return (...args: unknown[]) => {
            const rawResult = fn(...args);
            const serializedArgs = args.map(a => (typeof a === "bigint" ? a.toString() : a));
            let recordedResult: unknown;
            if (returnsString) {
                recordedResult = readString(ctx.state, rawResult as number, ctx.decoder);
            } else if (returnsInt64 || typeof rawResult === "bigint") {
                recordedResult = (rawResult as bigint).toString();
            } else {
                recordedResult = rawResult;
            }
            log.entries.push({ kind: def.name, args: serializedArgs, result: recordedResult });
            return rawResult;
        };
    } else {
        return (..._args: unknown[]) => {
            if (log.cursor.i >= log.entries.length) {
                throw new Error(`replay_token_exhausted: expected "${def.name}" at position ${log.cursor.i}`);
            }
            const entry = log.entries[log.cursor.i]!;
            log.cursor.i++;
            if (returnsString) {
                return writeStringResult(ctx.state, String(entry.result), ctx.encoder);
            }
            if (returnsInt64) {
                return BigInt(entry.result as string | number | bigint);
            }
            return entry.result;
        };
    }
}

// =============================================================================
// Host import factory — derives host imports from registry
// =============================================================================

/**
 * Create the complete host import object for WASM instantiation.
 * Iterates all host-kind builtins in the registry and builds a single
 * flat { host: { ... } } object.
 *
 * When a replayLog is provided, builtins tagged `nondeterministic: true`
 * are automatically wrapped to record or replay their calls.
 *
 * @param state — mutable runtime state shared across all host functions.
 *                `state.instance` must be set after `WebAssembly.instantiate()`
 *                but before calling any exported WASM function.
 * @param adapter — optional platform-specific adapter. Defaults to NodeHostAdapter.
 * @param replayLog — optional record/replay log for nondeterministic builtins.
 */
export function createHostImports(
    state: RuntimeState,
    adapter?: EdictHostAdapter,
    replayLog?: ReplayLog,
): Record<string, Record<string, unknown>> {
    const hostAdapter = adapter ?? new NodeHostAdapter(state.sandboxDir);
    const ctx: HostContext = {
        state,
        adapter: hostAdapter,
        encoder: new TextEncoder(),
        decoder: new TextDecoder(),
    };

    const hostFunctions: Record<string, unknown> = {};
    for (const def of ALL_BUILTINS) {
        if (def.impl.kind === "host") {
            let fn = def.impl.factory(ctx);
            // Auto-wrap nondeterministic builtins for record/replay, skipping
            // adapter-delegated builtins (env, args) already handled by the adapter.
            if (def.nondeterministic && replayLog && !ADAPTER_RECORDED_KINDS.has(def.name)) {
                fn = wrapForReplay(def, fn, replayLog, ctx);
            }
            hostFunctions[def.name] = fn;
        }
    }

    return { host: hostFunctions };
}

// =============================================================================
// WASM builtin generator — runs all WASM-native generators from registry
// =============================================================================

/**
 * Generate WASM-native builtin functions (arrays, strings, HOFs) from the registry.
 * When `usedBuiltins` is provided, only referenced builtins and their COW helpers
 * are emitted to keep compiled WASM modules compact.
 */
export function generateWasmBuiltins(mod: binaryen.Module, usedBuiltins?: ReadonlySet<string>): void {
    const need = (name: string): boolean => !usedBuiltins || usedBuiltins.has(name);

    if (need("array_push") || need("__array_push_cow")) generateArrayPushCowHelper(mod);
    if (need("array_set") || need("__array_set_cow")) generateArraySetCowHelper(mod);
    if (need("array_pop") || need("__array_pop_cow")) generateArrayPopCowHelper(mod);
    if (need("string_concat") || need("__string_concat_cow")) generateStringConcatCowHelper(mod);

    for (const def of ALL_BUILTINS) {
        if (def.impl.kind === "wasm" && need(def.name)) {
            def.impl.generator(mod);
        }
    }
}

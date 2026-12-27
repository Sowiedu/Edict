// =============================================================================
// Build Standalone Zero-Node WASI & Cranelift AOT Self-Hosted Edict Compiler
// =============================================================================
// Statically links the fixed-point Stage 2 self-hosted compiler binary
// (`dist/compiler.wasm`) with a pure-WASM linear-memory runtime + WASI Preview 1
// `_start` command wrapper so the emitted binary (`dist/edict-wasi.wasm`) has:
//   - ZERO JavaScript / `host.*` imports
//   - ONLY `wasi_snapshot_preview1` imports (`fd_read`, `fd_write`, `proc_exit`,
//     `args_sizes_get`, `args_get`)
//   - Native Cranelift AOT precompiled machine code (`dist/edict-wasi.cwasm`)
//     via `wasmtime compile -O opt-level=2`
//
// Usage:
//   npx tsx scripts/build-wasi-compiler.ts
//
// Running the resulting binary (zero Node.js, zero TypeScript):
//   wasmtime run dist/edict-wasi.wasm < examples/fibonacci.edict.json
//   wasmtime run dist/edict-wasi.wasm --raw-wasm < examples/fibonacci.edict.json > fib.wasm
//   wasmtime run --allow-precompiled dist/edict-wasi.cwasm --raw-wasm < examples/fibonacci.edict.json > fib.wasm

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as binaryen from "../src/codegen/wasm-encoder.js";

// =============================================================================
// 1. Pure-WASM Linear-Memory Bytes Rope + WASI Preview 1 Runtime Builder
// =============================================================================
// Persistent rope node layout (16 bytes on linear memory heap via `__core.__alloc`):
//   offset  0: tag  (i32) — 0=empty (handle 0), 1=leaf, 2=push, 3=concat
//   offset  4: len  (i32) — total byte length
//   offset  8: a    (i32) — leaf: dataPtr; push: prevHandle; concat: leftHandle
//   offset 12: b    (i32) — leaf: 0;       push: byte (0..255); concat: rightHandle

const SCRATCH_BYTES = 128;
const OFF_IOV_PTR = 0;
const OFF_IOV_LEN = 4;
const OFF_NBYTES = 8;
const OFF_SIZE2 = 12;
const OFF_JSON_PREFIX = 32; // `{"ok":true,"wasm":"` (19 bytes)
const OFF_JSON_SUFFIX = 64; // `"}` (2 bytes)

function emitStoreAscii(
    mod: binaryen.Module,
    baseExpr: () => binaryen.ExpressionRef,
    baseOffset: number,
    text: string,
): binaryen.ExpressionRef[] {
    const stmts: binaryen.ExpressionRef[] = [];
    for (let i = 0; i < text.length; i++) {
        stmts.push(
            mod.i32.store8(baseOffset + i, 0, baseExpr(), mod.i32.const(text.charCodeAt(i))),
        );
    }
    return stmts;
}

function emitCheckCstrEq(
    mod: binaryen.Module,
    cstrLocal: number,
    expected: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    let cond = mod.i32.eq(
        mod.i32.load8_u(expected.length, 0, mod.local.get(cstrLocal, i32)),
        mod.i32.const(0),
    );
    for (let i = expected.length - 1; i >= 0; i--) {
        const byteMatch = mod.i32.eq(
            mod.i32.load8_u(i, 0, mod.local.get(cstrLocal, i32)),
            mod.i32.const(expected.charCodeAt(i)),
        );
        cond = mod.if(byteMatch, cond, mod.i32.const(0));
    }
    return cond;
}

/**
 * Emit the pure-WASM runtime + WASI `_start` helper module that implements all
 * 15 `host.*` imports of `dist/compiler.wasm` using only linear memory and
 * `wasi_snapshot_preview1` syscalls.
 */
export function buildWasiRuntimeWasm(): Uint8Array {
    const mod = new binaryen.Module();
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;
    const none = binaryen.none;

    // Placeholder linear memory (replaced by Stage 2's memory during static link)
    mod.setMemory(1, 4096);

    // ── WASI Preview 1 syscall imports (kept in final linked binary) ────
    mod.addFunctionImport(
        "__wasi_fd_read",
        "wasi_snapshot_preview1",
        "fd_read",
        binaryen.createType([i32, i32, i32, i32]),
        i32,
    );
    mod.addFunctionImport(
        "__wasi_fd_write",
        "wasi_snapshot_preview1",
        "fd_write",
        binaryen.createType([i32, i32, i32, i32]),
        i32,
    );
    mod.addFunctionImport(
        "__wasi_proc_exit",
        "wasi_snapshot_preview1",
        "proc_exit",
        binaryen.createType([i32]),
        none,
    );
    mod.addFunctionImport(
        "__wasi_args_sizes_get",
        "wasi_snapshot_preview1",
        "args_sizes_get",
        binaryen.createType([i32, i32]),
        i32,
    );
    mod.addFunctionImport(
        "__wasi_args_get",
        "wasi_snapshot_preview1",
        "args_get",
        binaryen.createType([i32, i32]),
        i32,
    );

    // ── Internal imports from Stage 2 (resolved & eliminated at link time) ──
    mod.addFunctionImport("__core_alloc", "__core", "__alloc", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__core_main", "__core", "main", none, i32);
    mod.addFunctionImport("__core_compile_checked", "__core", "compile_checked", none, i32);

    // ── Runtime globals (appended after Stage 2's __heap_start/__heap_ptr) ──
    mod.addGlobal("__rt_scratch", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_stdin_str", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_raw_mode", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_checked_mode", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_wasm_handle", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_print_str", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_empty_str", i32, true, mod.i32.const(0));

    // ── __rt_ensure_scratch() -> i32 ────────────────────────────────────
    mod.addFunction(
        "__rt_ensure_scratch",
        none,
        i32,
        [i32],
        mod.block(null, [
            mod.local.set(0, mod.global.get("__rt_scratch", i32)),
            mod.if(
                mod.i32.eqz(mod.local.get(0, i32)),
                mod.block(null, [
                    mod.local.set(0, mod.call("__core_alloc", [mod.i32.const(SCRATCH_BYTES)], i32)),
                    mod.global.set("__rt_scratch", mod.local.get(0, i32)),
                ], none),
            ),
            mod.local.get(0, i32),
        ], i32),
    );

    // ── __rt_get_empty_str() -> i32 ─────────────────────────────────────
    mod.addFunction(
        "__rt_get_empty_str",
        none,
        i32,
        [i32],
        mod.block(null, [
            mod.local.set(0, mod.global.get("__rt_empty_str", i32)),
            mod.if(
                mod.i32.eqz(mod.local.get(0, i32)),
                mod.block(null, [
                    mod.local.set(0, mod.call("__core_alloc", [mod.i32.const(4)], i32)),
                    mod.i32.store(0, 0, mod.local.get(0, i32), mod.i32.const(0)),
                    mod.global.set("__rt_empty_str", mod.local.get(0, i32)),
                ], none),
            ),
            mod.local.get(0, i32),
        ], i32),
    );

    // ── __wasi_write_all(fd: i32, ptr: i32, len: i32) -> i32 ────────────
    {
        const fd = 0, ptr = 1, len = 2, written = 3, err = 4, n = 5, sc = 6;
        mod.addFunction(
            "__wasi_write_all",
            binaryen.createType([i32, i32, i32]),
            i32,
            [i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.local.set(written, mod.i32.const(0)),
                mod.block("__w_done", [
                    mod.loop("__w_loop", mod.block(null, [
                        mod.br("__w_done", mod.i32.ge_u(mod.local.get(written, i32), mod.local.get(len, i32))),
                        mod.i32.store(
                            OFF_IOV_PTR, 0,
                            mod.local.get(sc, i32),
                            mod.i32.add(mod.local.get(ptr, i32), mod.local.get(written, i32)),
                        ),
                        mod.i32.store(
                            OFF_IOV_LEN, 0,
                            mod.local.get(sc, i32),
                            mod.i32.sub(mod.local.get(len, i32), mod.local.get(written, i32)),
                        ),
                        mod.local.set(
                            err,
                            mod.call(
                                "__wasi_fd_write",
                                [
                                    mod.local.get(fd, i32),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_IOV_PTR)),
                                    mod.i32.const(1),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_NBYTES)),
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
                        mod.local.set(n, mod.i32.load(OFF_NBYTES, 0, mod.local.get(sc, i32))),
                        mod.br("__w_done", mod.i32.eqz(mod.local.get(n, i32))),
                        mod.local.set(written, mod.i32.add(mod.local.get(written, i32), mod.local.get(n, i32))),
                        mod.br("__w_loop"),
                    ], none)),
                ], none),
                mod.local.get(written, i32),
            ], i32),
        );
    }

    // ── __wasi_read_fd_all(fd: i32, initCap: i32) -> i32 (Edict String) ─
    {
        const fd = 0, initCap = 1, cap = 2, buf = 3, total = 4, err = 5, n = 6, newCap = 7, newBuf = 8, sc = 9;
        mod.addFunction(
            "__wasi_read_fd_all",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.local.set(cap, mod.local.get(initCap, i32)),
                mod.local.set(buf, mod.call("__core_alloc", [mod.i32.add(mod.local.get(cap, i32), mod.i32.const(4))], i32)),
                mod.local.set(total, mod.i32.const(0)),
                mod.block("__r_done", [
                    mod.loop("__r_loop", mod.block(null, [
                        mod.if(
                            mod.i32.ge_u(mod.local.get(total, i32), mod.local.get(cap, i32)),
                            mod.block(null, [
                                mod.local.set(newCap, mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1))),
                                mod.local.set(
                                    newBuf,
                                    mod.call("__core_alloc", [mod.i32.add(mod.local.get(newCap, i32), mod.i32.const(4))], i32),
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
                            OFF_IOV_PTR, 0,
                            mod.local.get(sc, i32),
                            mod.i32.add(mod.i32.add(mod.local.get(buf, i32), mod.i32.const(4)), mod.local.get(total, i32)),
                        ),
                        mod.i32.store(
                            OFF_IOV_LEN, 0,
                            mod.local.get(sc, i32),
                            mod.i32.sub(mod.local.get(cap, i32), mod.local.get(total, i32)),
                        ),
                        mod.local.set(
                            err,
                            mod.call(
                                "__wasi_fd_read",
                                [
                                    mod.local.get(fd, i32),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_IOV_PTR)),
                                    mod.i32.const(1),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_NBYTES)),
                                ],
                                i32,
                            ),
                        ),
                        mod.br("__r_done", mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0))),
                        mod.local.set(n, mod.i32.load(OFF_NBYTES, 0, mod.local.get(sc, i32))),
                        mod.br("__r_done", mod.i32.eqz(mod.local.get(n, i32))),
                        mod.local.set(total, mod.i32.add(mod.local.get(total, i32), mod.local.get(n, i32))),
                        mod.br("__r_loop"),
                    ], none)),
                ], none),
                mod.i32.store(0, 0, mod.local.get(buf, i32), mod.local.get(total, i32)),
                mod.local.get(buf, i32),
            ], i32),
        );
    }

    // ── __b64_val(ch: i32) -> i32 (0..63 or -1) ─────────────────────────
    {
        const ch = 0;
        const g = () => mod.local.get(ch, i32);
        mod.addFunction(
            "__b64_val",
            binaryen.createType([i32]),
            i32,
            [],
            mod.if(
                mod.i32.and(mod.i32.ge_u(g(), mod.i32.const(65)), mod.i32.le_u(g(), mod.i32.const(90))),
                mod.i32.sub(g(), mod.i32.const(65)),
                mod.if(
                    mod.i32.and(mod.i32.ge_u(g(), mod.i32.const(97)), mod.i32.le_u(g(), mod.i32.const(122))),
                    mod.i32.sub(g(), mod.i32.const(71)),
                    mod.if(
                        mod.i32.and(mod.i32.ge_u(g(), mod.i32.const(48)), mod.i32.le_u(g(), mod.i32.const(57))),
                        mod.i32.add(g(), mod.i32.const(4)),
                        mod.if(
                            mod.i32.eq(g(), mod.i32.const(43)),
                            mod.i32.const(62),
                            mod.if(
                                mod.i32.eq(g(), mod.i32.const(47)),
                                mod.i32.const(63),
                                mod.i32.const(-1),
                            ),
                        ),
                    ),
                ),
            ),
        );
    }

    // ── __b64_char(idx: i32) -> i32 (ASCII byte) ────────────────────────
    {
        const idx = 0;
        const g = () => mod.local.get(idx, i32);
        mod.addFunction(
            "__b64_char",
            binaryen.createType([i32]),
            i32,
            [],
            mod.if(
                mod.i32.lt_u(g(), mod.i32.const(26)),
                mod.i32.add(g(), mod.i32.const(65)),
                mod.if(
                    mod.i32.lt_u(g(), mod.i32.const(52)),
                    mod.i32.add(g(), mod.i32.const(71)),
                    mod.if(
                        mod.i32.lt_u(g(), mod.i32.const(62)),
                        mod.i32.sub(g(), mod.i32.const(4)),
                        mod.if(
                            mod.i32.eq(g(), mod.i32.const(62)),
                            mod.i32.const(43),
                            mod.i32.const(47),
                        ),
                    ),
                ),
            ),
        );
    }

    // ── __bytes_flatten(h: i32) -> i32 (`[len: i32][raw bytes...]`) ─────
    // Iterative backwards flatten with growable explicit stack and tight
    // unrolled inner loop over PUSH chains (0 recursion, O(N) time).
    {
        const h = 0, total = 1, out = 2, stack = 3, stackCap = 4, sp = 5;
        const pos = 6, node = 7, tag = 8, nlen = 9, newCap = 10, newStack = 11;
        mod.addFunction(
            "__bytes_flatten",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(
                    total,
                    mod.if(
                        mod.i32.eqz(mod.local.get(h, i32)),
                        mod.i32.const(0),
                        mod.i32.load(4, 0, mod.local.get(h, i32)),
                    ),
                ),
                mod.local.set(out, mod.call("__core_alloc", [mod.i32.add(mod.local.get(total, i32), mod.i32.const(4))], i32)),
                mod.i32.store(0, 0, mod.local.get(out, i32), mod.local.get(total, i32)),
                mod.if(
                    mod.i32.gt_u(mod.local.get(total, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(stackCap, mod.i32.const(1024)),
                        mod.local.set(stack, mod.call("__core_alloc", [mod.i32.const(4096)], i32)),
                        mod.i32.store(0, 0, mod.local.get(stack, i32), mod.local.get(h, i32)),
                        mod.local.set(sp, mod.i32.const(1)),
                        mod.local.set(pos, mod.local.get(total, i32)),
                        mod.block("__fl_done", [
                            mod.loop("__fl_loop", mod.block(null, [
                                mod.br("__fl_done", mod.i32.eqz(mod.local.get(sp, i32))),
                                mod.local.set(sp, mod.i32.sub(mod.local.get(sp, i32), mod.i32.const(1))),
                                mod.local.set(
                                    node,
                                    mod.i32.load(
                                        0, 0,
                                        mod.i32.add(mod.local.get(stack, i32), mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2))),
                                    ),
                                ),
                                // Unroll PUSH chains without touching the explicit stack
                                mod.block("__push_done", [
                                    mod.loop("__push_loop", mod.block(null, [
                                        mod.br("__push_done", mod.i32.eqz(mod.local.get(node, i32))),
                                        mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(node, i32))),
                                        mod.br("__push_done", mod.i32.ne(mod.local.get(tag, i32), mod.i32.const(2))),
                                        mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.i32.const(1))),
                                        mod.i32.store8(
                                            4, 0,
                                            mod.i32.add(mod.local.get(out, i32), mod.local.get(pos, i32)),
                                            mod.i32.load(12, 0, mod.local.get(node, i32)),
                                        ),
                                        mod.local.set(node, mod.i32.load(8, 0, mod.local.get(node, i32))),
                                        mod.br("__push_loop"),
                                    ], none)),
                                ], none),
                                mod.if(
                                    mod.i32.ne(mod.local.get(node, i32), mod.i32.const(0)),
                                    mod.block(null, [
                                        mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(node, i32))),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(1)),
                                            // LEAF: bulk memory.copy
                                            mod.block(null, [
                                                mod.local.set(nlen, mod.i32.load(4, 0, mod.local.get(node, i32))),
                                                mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.local.get(nlen, i32))),
                                                mod.mem.copy(
                                                    mod.i32.add(mod.i32.add(mod.local.get(out, i32), mod.i32.const(4)), mod.local.get(pos, i32)),
                                                    mod.i32.load(8, 0, mod.local.get(node, i32)),
                                                    mod.local.get(nlen, i32),
                                                ),
                                            ], none),
                                            mod.if(
                                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(3)),
                                                // CONCAT: push left then right (LIFO -> right written first at tail)
                                                mod.block(null, [
                                                    mod.if(
                                                        mod.i32.gt_u(
                                                            mod.i32.add(mod.local.get(sp, i32), mod.i32.const(2)),
                                                            mod.local.get(stackCap, i32),
                                                        ),
                                                        mod.block(null, [
                                                            mod.local.set(newCap, mod.i32.shl(mod.local.get(stackCap, i32), mod.i32.const(1))),
                                                            mod.local.set(
                                                                newStack,
                                                                mod.call("__core_alloc", [mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(2))], i32),
                                                            ),
                                                            mod.mem.copy(
                                                                mod.local.get(newStack, i32),
                                                                mod.local.get(stack, i32),
                                                                mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2)),
                                                            ),
                                                            mod.local.set(stack, mod.local.get(newStack, i32)),
                                                            mod.local.set(stackCap, mod.local.get(newCap, i32)),
                                                        ], none),
                                                    ),
                                                    mod.i32.store(
                                                        0, 0,
                                                        mod.i32.add(mod.local.get(stack, i32), mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2))),
                                                        mod.i32.load(8, 0, mod.local.get(node, i32)),
                                                    ),
                                                    mod.i32.store(
                                                        4, 0,
                                                        mod.i32.add(mod.local.get(stack, i32), mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2))),
                                                        mod.i32.load(12, 0, mod.local.get(node, i32)),
                                                    ),
                                                    mod.local.set(sp, mod.i32.add(mod.local.get(sp, i32), mod.i32.const(2))),
                                                ], none),
                                            ),
                                        ),
                                    ], none),
                                ),
                                mod.br("__fl_loop"),
                            ], none)),
                        ], none),
                    ], none),
                ),
                mod.local.get(out, i32),
            ], i32),
        );
    }

    // =========================================================================
    // Replacement functions for all 15 `host.*` imports of `dist/compiler.wasm`
    // =========================================================================

    const exportHostReplacement = (
        name: string,
        params: binaryen.Type,
        result: binaryen.Type,
        vars: binaryen.Type[],
        body: binaryen.ExpressionRef,
    ): void => {
        mod.addFunction(name, params, result, vars, body);
        mod.addFunctionExport(name, name);
    };

    // 1. isOk(resPtr: i32) -> i32
    exportHostReplacement(
        "isOk",
        binaryen.createType([i32]),
        i32,
        [],
        mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)),
    );

    // 2. unwrapOkOr(resPtr: i32, fallback: i32) -> i32
    exportHostReplacement(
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

    // 3. unwrapErrOr(resPtr: i32, fallback: i32) -> i32
    exportHostReplacement(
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

    // 4. readFile(pathPtr: i32) -> Result<String, String> (returns Ok(__rt_stdin_str))
    exportHostReplacement(
        "readFile",
        binaryen.createType([i32]),
        i32,
        [i32],
        mod.block(null, [
            mod.local.set(1, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
            mod.i32.store(0, 0, mod.local.get(1, i32), mod.i32.const(0)),
            mod.i32.store(8, 0, mod.local.get(1, i32), mod.global.get("__rt_stdin_str", i32)),
            mod.local.get(1, i32),
        ], i32),
    );

    // 5. print(strPtr: i32) -> i32 (captures output string for _start routing)
    exportHostReplacement(
        "print",
        binaryen.createType([i32]),
        i32,
        [],
        mod.block(null, [
            mod.global.set("__rt_last_print_str", mod.local.get(0, i32)),
            mod.local.get(0, i32),
        ], i32),
    );

    // 6. bytes_new() -> i32 (handle 0 = empty rope)
    exportHostReplacement("bytes_new", none, i32, [], mod.i32.const(0));

    // 7. bytes_len(h: i32) -> i32
    exportHostReplacement(
        "bytes_len",
        binaryen.createType([i32]),
        i32,
        [],
        mod.if(
            mod.i32.eqz(mod.local.get(0, i32)),
            mod.i32.const(0),
            mod.i32.load(4, 0, mod.local.get(0, i32)),
        ),
    );

    // 8. bytes_push(prev: i32, byte: i32) -> i32
    {
        const prev = 0, byte = 1, p = 2, prevLen = 3;
        exportHostReplacement(
            "bytes_push",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(
                    prevLen,
                    mod.if(
                        mod.i32.eqz(mod.local.get(prev, i32)),
                        mod.i32.const(0),
                        mod.i32.load(4, 0, mod.local.get(prev, i32)),
                    ),
                ),
                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(2)),
                mod.i32.store(4, 0, mod.local.get(p, i32), mod.i32.add(mod.local.get(prevLen, i32), mod.i32.const(1))),
                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(prev, i32)),
                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.and(mod.local.get(byte, i32), mod.i32.const(0xFF))),
                mod.local.get(p, i32),
            ], i32),
        );
    }

    // 9. bytes_concat(a: i32, b: i32) -> i32
    {
        const a = 0, b = 1, lenA = 2, lenB = 3, p = 4;
        exportHostReplacement(
            "bytes_concat",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32],
            mod.block(null, [
                mod.local.set(
                    lenA,
                    mod.if(
                        mod.i32.eqz(mod.local.get(a, i32)),
                        mod.i32.const(0),
                        mod.i32.load(4, 0, mod.local.get(a, i32)),
                    ),
                ),
                mod.if(
                    mod.i32.eqz(mod.local.get(lenA, i32)),
                    mod.local.get(b, i32),
                    mod.block(null, [
                        mod.local.set(
                            lenB,
                            mod.if(
                                mod.i32.eqz(mod.local.get(b, i32)),
                                mod.i32.const(0),
                                mod.i32.load(4, 0, mod.local.get(b, i32)),
                            ),
                        ),
                        mod.if(
                            mod.i32.eqz(mod.local.get(lenB, i32)),
                            mod.local.get(a, i32),
                            mod.block(null, [
                                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(3)),
                                mod.i32.store(4, 0, mod.local.get(p, i32), mod.i32.add(mod.local.get(lenA, i32), mod.local.get(lenB, i32))),
                                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(a, i32)),
                                mod.i32.store(12, 0, mod.local.get(p, i32), mod.local.get(b, i32)),
                                mod.local.get(p, i32),
                            ], i32),
                        ),
                    ], i32),
                ),
            ], i32),
        );
    }

    // 10. bytes_get(h: i32, idx: i32) -> i32 (0-alloc iterative rope descent)
    {
        const h = 0, idx = 1, cur = 2, tag = 3, left = 4, leftLen = 5, result = 6;
        exportHostReplacement(
            "bytes_get",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(result, mod.i32.const(-1)),
                mod.if(
                    mod.i32.and(
                        mod.i32.ne(mod.local.get(h, i32), mod.i32.const(0)),
                        mod.i32.and(
                            mod.i32.ge_s(mod.local.get(idx, i32), mod.i32.const(0)),
                            mod.i32.lt_s(mod.local.get(idx, i32), mod.i32.load(4, 0, mod.local.get(h, i32))),
                        ),
                    ),
                    mod.block("__bg_done", [
                        mod.local.set(cur, mod.local.get(h, i32)),
                        mod.loop("__bg_loop", mod.block(null, [
                            mod.br("__bg_done", mod.i32.eqz(mod.local.get(cur, i32))),
                            mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(cur, i32))),
                            mod.if(
                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(1)),
                                mod.block(null, [
                                    mod.local.set(
                                        result,
                                        mod.i32.load8_u(
                                            0, 0,
                                            mod.i32.add(mod.i32.load(8, 0, mod.local.get(cur, i32)), mod.local.get(idx, i32)),
                                        ),
                                    ),
                                    mod.br("__bg_done"),
                                ], none),
                            ),
                            mod.if(
                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(2)),
                                mod.block(null, [
                                    mod.if(
                                        mod.i32.eq(
                                            mod.local.get(idx, i32),
                                            mod.i32.sub(mod.i32.load(4, 0, mod.local.get(cur, i32)), mod.i32.const(1)),
                                        ),
                                        mod.block(null, [
                                            mod.local.set(result, mod.i32.load(12, 0, mod.local.get(cur, i32))),
                                            mod.br("__bg_done"),
                                        ], none),
                                    ),
                                    mod.local.set(cur, mod.i32.load(8, 0, mod.local.get(cur, i32))),
                                    mod.br("__bg_loop"),
                                ], none),
                            ),
                            mod.if(
                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(3)),
                                mod.block(null, [
                                    mod.local.set(left, mod.i32.load(8, 0, mod.local.get(cur, i32))),
                                    mod.local.set(
                                        leftLen,
                                        mod.if(
                                            mod.i32.eqz(mod.local.get(left, i32)),
                                            mod.i32.const(0),
                                            mod.i32.load(4, 0, mod.local.get(left, i32)),
                                        ),
                                    ),
                                    mod.if(
                                        mod.i32.lt_s(mod.local.get(idx, i32), mod.local.get(leftLen, i32)),
                                        mod.local.set(cur, mod.local.get(left, i32)),
                                        mod.block(null, [
                                            mod.local.set(idx, mod.i32.sub(mod.local.get(idx, i32), mod.local.get(leftLen, i32))),
                                            mod.local.set(cur, mod.i32.load(12, 0, mod.local.get(cur, i32))),
                                        ], none),
                                    ),
                                    mod.br("__bg_loop"),
                                ], none),
                            ),
                            mod.br("__bg_done"),
                        ], none)),
                    ], none),
                ),
                mod.local.get(result, i32),
            ], i32),
        );
    }

    // 11. bytes_from_string(strPtr: i32) -> i32 (zero-copy immutable slice)
    {
        const strPtr = 0, len = 1, p = 2;
        exportHostReplacement(
            "bytes_from_string",
            binaryen.createType([i32]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(len, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
                mod.if(
                    mod.i32.eqz(mod.local.get(len, i32)),
                    mod.i32.const(0),
                    mod.block(null, [
                        mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                        mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                        mod.i32.store(4, 0, mod.local.get(p, i32), mod.local.get(len, i32)),
                        mod.i32.store(8, 0, mod.local.get(p, i32), mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4))),
                        mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                        mod.local.get(p, i32),
                    ], i32),
                ),
            ], i32),
        );
    }

    // 12. bytes_from_f64_le(val: f64) -> i32 (IEEE 754 little-endian store)
    {
        const val = 0, buf = 1, p = 2;
        exportHostReplacement(
            "bytes_from_f64_le",
            binaryen.createType([f64]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(buf, mod.call("__core_alloc", [mod.i32.const(8)], i32)),
                mod.f64.store(0, 0, mod.local.get(buf, i32), mod.local.get(val, f64)),
                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                mod.i32.store(4, 0, mod.local.get(p, i32), mod.i32.const(8)),
                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(buf, i32)),
                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                mod.local.get(p, i32),
            ], i32),
        );
    }

    // 13. bytes_from_i64_leb(strPtr: i32) -> i32 (signed 64-bit SLEB128)
    {
        const strPtr = 0, slen = 1, i = 2, ch = 3, neg = 4, hasDig = 5;
        const buf = 6, outLen = 7, byte = 8, signBit = 9, p = 10;
        const uval = 11, val = 12; // i64 locals
        exportHostReplacement(
            "bytes_from_i64_leb",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i64, i64],
            mod.block(null, [
                mod.local.set(slen, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
                mod.local.set(i, mod.i32.const(0)),
                // Skip leading ASCII whitespace
                mod.block("__ws_done", [
                    mod.loop("__ws_loop", mod.block(null, [
                        mod.br("__ws_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(slen, i32))),
                        mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                        mod.br("__ws_done", mod.i32.gt_u(mod.local.get(ch, i32), mod.i32.const(32))),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                        mod.br("__ws_loop"),
                    ], none)),
                ], none),
                // Optional sign
                mod.local.set(neg, mod.i32.const(0)),
                mod.if(
                    mod.i32.lt_u(mod.local.get(i, i32), mod.local.get(slen, i32)),
                    mod.block(null, [
                        mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                        mod.if(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(45)), // '-'
                            mod.block(null, [
                                mod.local.set(neg, mod.i32.const(1)),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            ], none),
                            mod.if(
                                mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), // '+'
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            ),
                        ),
                    ], none),
                ),
                // Parse decimal digits until '.' or non-digit
                mod.local.set(uval, mod.i64.const(0, 0)),
                mod.local.set(hasDig, mod.i32.const(0)),
                mod.block("__dig_done", [
                    mod.loop("__dig_loop", mod.block(null, [
                        mod.br("__dig_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(slen, i32))),
                        mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                        mod.br("__dig_done", mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(46))), // '.'
                        mod.if(
                            mod.i32.and(
                                mod.i32.ge_u(mod.local.get(ch, i32), mod.i32.const(48)),
                                mod.i32.le_u(mod.local.get(ch, i32), mod.i32.const(57)),
                            ),
                            mod.block(null, [
                                mod.local.set(
                                    uval,
                                    mod.i64.add(
                                        mod.i64.mul(mod.local.get(uval, i64), mod.i64.const(10, 0)),
                                        mod.i64.extend_u.i32(mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(48))),
                                    ),
                                ),
                                mod.local.set(hasDig, mod.i32.const(1)),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br("__dig_loop"),
                            ], none),
                            mod.block(null, [
                                mod.if(
                                    mod.i32.gt_u(mod.local.get(ch, i32), mod.i32.const(32)),
                                    mod.local.set(hasDig, mod.i32.const(0)),
                                ),
                                mod.br("__dig_done"),
                            ], none),
                        ),
                    ], none)),
                ], none),
                mod.local.set(
                    val,
                    mod.if(
                        mod.i32.eqz(mod.local.get(hasDig, i32)),
                        mod.i64.const(0, 0),
                        mod.if(
                            mod.local.get(neg, i32),
                            mod.i64.sub(mod.i64.const(0, 0), mod.local.get(uval, i64)),
                            mod.local.get(uval, i64),
                        ),
                    ),
                ),
                // Signed SLEB128 encoding (max 10 bytes)
                mod.local.set(buf, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.local.set(outLen, mod.i32.const(0)),
                mod.block("__leb_done", [
                    mod.loop("__leb_loop", mod.block(null, [
                        mod.local.set(
                            byte,
                            mod.i32.wrap.i64(mod.i64.and(mod.local.get(val, i64), mod.i64.const(0x7F, 0))),
                        ),
                        mod.local.set(val, mod.i64.shr_s(mod.local.get(val, i64), mod.i64.const(7, 0))),
                        mod.local.set(signBit, mod.i32.and(mod.local.get(byte, i32), mod.i32.const(0x40))),
                        mod.if(
                            mod.i32.or(
                                mod.i32.and(mod.i64.eqz(mod.local.get(val, i64)), mod.i32.eqz(mod.local.get(signBit, i32))),
                                mod.i32.and(
                                    mod.i64.eq(mod.local.get(val, i64), mod.i64.const(-1, -1)),
                                    mod.i32.ne(mod.local.get(signBit, i32), mod.i32.const(0)),
                                ),
                            ),
                            mod.block(null, [
                                mod.i32.store8(0, 0, mod.i32.add(mod.local.get(buf, i32), mod.local.get(outLen, i32)), mod.local.get(byte, i32)),
                                mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))),
                                mod.br("__leb_done"),
                            ], none),
                            mod.block(null, [
                                mod.i32.store8(
                                    0, 0,
                                    mod.i32.add(mod.local.get(buf, i32), mod.local.get(outLen, i32)),
                                    mod.i32.or(mod.local.get(byte, i32), mod.i32.const(0x80)),
                                ),
                                mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))),
                                mod.br("__leb_loop"),
                            ], none),
                        ),
                    ], none)),
                ], none),
                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                mod.i32.store(4, 0, mod.local.get(p, i32), mod.local.get(outLen, i32)),
                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(buf, i32)),
                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                mod.local.get(p, i32),
            ], i32),
        );
    }

    // 14. bytes_from_base64(strPtr: i32) -> i32 (RFC 4648 streaming bit decoder)
    {
        const strPtr = 0, slen = 1, maxOut = 2, buf = 3, outLen = 4;
        const acc = 5, bits = 6, i = 7, ch = 8, v = 9, p = 10;
        exportHostReplacement(
            "bytes_from_base64",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(slen, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
                mod.if(
                    mod.i32.eqz(mod.local.get(slen, i32)),
                    mod.i32.const(0),
                    mod.block(null, [
                        mod.local.set(
                            maxOut,
                            mod.i32.add(
                                mod.i32.shr_u(mod.i32.mul(mod.local.get(slen, i32), mod.i32.const(3)), mod.i32.const(2)),
                                mod.i32.const(4),
                            ),
                        ),
                        mod.local.set(buf, mod.call("__core_alloc", [mod.local.get(maxOut, i32)], i32)),
                        mod.local.set(outLen, mod.i32.const(0)),
                        mod.local.set(acc, mod.i32.const(0)),
                        mod.local.set(bits, mod.i32.const(0)),
                        mod.local.set(i, mod.i32.const(0)),
                        mod.block("__b64d_done", [
                            mod.loop("__b64d_loop", mod.block(null, [
                                mod.br("__b64d_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(slen, i32))),
                                mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br("__b64d_done", mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(61))), // '='
                                mod.local.set(v, mod.call("__b64_val", [mod.local.get(ch, i32)], i32)),
                                mod.br("__b64d_loop", mod.i32.lt_s(mod.local.get(v, i32), mod.i32.const(0))),
                                mod.local.set(acc, mod.i32.or(mod.i32.shl(mod.local.get(acc, i32), mod.i32.const(6)), mod.local.get(v, i32))),
                                mod.local.set(bits, mod.i32.add(mod.local.get(bits, i32), mod.i32.const(6))),
                                mod.if(
                                    mod.i32.ge_u(mod.local.get(bits, i32), mod.i32.const(8)),
                                    mod.block(null, [
                                        mod.local.set(bits, mod.i32.sub(mod.local.get(bits, i32), mod.i32.const(8))),
                                        mod.i32.store8(
                                            0, 0,
                                            mod.i32.add(mod.local.get(buf, i32), mod.local.get(outLen, i32)),
                                            mod.i32.and(mod.i32.shr_u(mod.local.get(acc, i32), mod.local.get(bits, i32)), mod.i32.const(0xFF)),
                                        ),
                                        mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))),
                                    ], none),
                                ),
                                mod.br("__b64d_loop"),
                            ], none)),
                        ], none),
                        mod.if(
                            mod.i32.eqz(mod.local.get(outLen, i32)),
                            mod.i32.const(0),
                            mod.block(null, [
                                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                                mod.i32.store(4, 0, mod.local.get(p, i32), mod.local.get(outLen, i32)),
                                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(buf, i32)),
                                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                                mod.local.get(p, i32),
                            ], i32),
                        ),
                    ], i32),
                ),
            ], i32),
        );
    }

    // 15. bytes_to_base64(h: i32) -> String (saves raw handle; skips b64 in --raw-wasm mode)
    {
        const h = 0, flat = 1, n = 2, b64Len = 3, out = 4, i = 5, o = 6;
        const b0 = 7, b1 = 8, b2 = 9, rem = 10;
        exportHostReplacement(
            "bytes_to_base64",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.global.set("__rt_last_wasm_handle", mod.local.get(h, i32)),
                mod.if(
                    mod.i32.ne(mod.global.get("__rt_raw_mode", i32), mod.i32.const(0)),
                    mod.call("__rt_get_empty_str", [], i32),
                    mod.block(null, [
                        mod.local.set(flat, mod.call("__bytes_flatten", [mod.local.get(h, i32)], i32)),
                        mod.local.set(n, mod.i32.load(0, 0, mod.local.get(flat, i32))),
                        mod.if(
                            mod.i32.eqz(mod.local.get(n, i32)),
                            mod.call("__rt_get_empty_str", [], i32),
                            mod.block(null, [
                                mod.local.set(
                                    b64Len,
                                    mod.i32.shl(
                                        mod.i32.div_s(mod.i32.add(mod.local.get(n, i32), mod.i32.const(2)), mod.i32.const(3)),
                                        mod.i32.const(2),
                                    ),
                                ),
                                mod.local.set(out, mod.call("__core_alloc", [mod.i32.add(mod.local.get(b64Len, i32), mod.i32.const(4))], i32)),
                                mod.i32.store(0, 0, mod.local.get(out, i32), mod.local.get(b64Len, i32)),
                                mod.local.set(i, mod.i32.const(0)),
                                mod.local.set(o, mod.i32.const(0)),
                                mod.block("__b64e_done", [
                                    mod.loop("__b64e_loop", mod.block(null, [
                                        mod.br("__b64e_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(n, i32))),
                                        mod.local.set(rem, mod.i32.sub(mod.local.get(n, i32), mod.local.get(i, i32))),
                                        mod.local.set(b0, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(flat, i32), mod.local.get(i, i32)))),
                                        mod.local.set(
                                            b1,
                                            mod.if(
                                                mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(1)),
                                                mod.i32.load8_u(5, 0, mod.i32.add(mod.local.get(flat, i32), mod.local.get(i, i32))),
                                                mod.i32.const(0),
                                            ),
                                        ),
                                        mod.local.set(
                                            b2,
                                            mod.if(
                                                mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(2)),
                                                mod.i32.load8_u(6, 0, mod.i32.add(mod.local.get(flat, i32), mod.local.get(i, i32))),
                                                mod.i32.const(0),
                                            ),
                                        ),
                                        mod.i32.store8(
                                            4, 0,
                                            mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)),
                                            mod.call("__b64_char", [mod.i32.shr_u(mod.local.get(b0, i32), mod.i32.const(2))], i32),
                                        ),
                                        mod.i32.store8(
                                            5, 0,
                                            mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)),
                                            mod.call("__b64_char", [
                                                mod.i32.or(
                                                    mod.i32.shl(mod.i32.and(mod.local.get(b0, i32), mod.i32.const(0x03)), mod.i32.const(4)),
                                                    mod.i32.shr_u(mod.local.get(b1, i32), mod.i32.const(4)),
                                                ),
                                            ], i32),
                                        ),
                                        mod.i32.store8(
                                            6, 0,
                                            mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)),
                                            mod.if(
                                                mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(1)),
                                                mod.call("__b64_char", [
                                                    mod.i32.or(
                                                        mod.i32.shl(mod.i32.and(mod.local.get(b1, i32), mod.i32.const(0x0F)), mod.i32.const(2)),
                                                        mod.i32.shr_u(mod.local.get(b2, i32), mod.i32.const(6)),
                                                    ),
                                                ], i32),
                                                mod.i32.const(61), // '='
                                            ),
                                        ),
                                        mod.i32.store8(
                                            7, 0,
                                            mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)),
                                            mod.if(
                                                mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(2)),
                                                mod.call("__b64_char", [mod.i32.and(mod.local.get(b2, i32), mod.i32.const(0x3F))], i32),
                                                mod.i32.const(61), // '='
                                            ),
                                        ),
                                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(3))),
                                        mod.local.set(o, mod.i32.add(mod.local.get(o, i32), mod.i32.const(4))),
                                        mod.br("__b64e_loop"),
                                    ], none)),
                                ], none),
                                mod.local.get(out, i32),
                            ], i32),
                        ),
                    ], i32),
                ),
            ], i32),
        );
    }

    // ── __wasi_parse_cli_flags() -> none ────────────────────────────────
    {
        const sc = 0, err = 1, argc = 2, bufSize = 3, argvPtr = 4, argvBuf = 5, i = 6, cstr = 7;
        mod.addFunction(
            "__wasi_parse_cli_flags",
            none,
            none,
            [i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.local.set(
                    err,
                    mod.call(
                        "__wasi_args_sizes_get",
                        [
                            mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_NBYTES)),
                            mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_SIZE2)),
                        ],
                        i32,
                    ),
                ),
                mod.local.set(argc, mod.i32.load(OFF_NBYTES, 0, mod.local.get(sc, i32))),
                mod.local.set(bufSize, mod.i32.load(OFF_SIZE2, 0, mod.local.get(sc, i32))),
                mod.if(
                    mod.i32.and(
                        mod.i32.eqz(mod.local.get(err, i32)),
                        mod.i32.gt_u(mod.local.get(argc, i32), mod.i32.const(1)),
                    ),
                    mod.block(null, [
                        mod.local.set(argvPtr, mod.call("__core_alloc", [mod.i32.shl(mod.local.get(argc, i32), mod.i32.const(2))], i32)),
                        mod.local.set(argvBuf, mod.call("__core_alloc", [mod.local.get(bufSize, i32)], i32)),
                        mod.drop(mod.call("__wasi_args_get", [mod.local.get(argvPtr, i32), mod.local.get(argvBuf, i32)], i32)),
                        mod.local.set(i, mod.i32.const(1)),
                        mod.loop("__arg_loop", mod.block(null, [
                            mod.local.set(
                                cstr,
                                mod.i32.load(
                                    0, 0,
                                    mod.i32.add(mod.local.get(argvPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2))),
                                ),
                            ),
                            mod.if(
                                emitCheckCstrEq(mod, cstr, "--raw-wasm"),
                                mod.global.set("__rt_raw_mode", mod.i32.const(1)),
                            ),
                            mod.if(
                                emitCheckCstrEq(mod, cstr, "--checked"),
                                mod.global.set("__rt_checked_mode", mod.i32.const(1)),
                            ),
                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            mod.br("__arg_loop", mod.i32.lt_u(mod.local.get(i, i32), mod.local.get(argc, i32))),
                        ], none)),
                    ], none),
                ),
            ], none),
        );
    }

    // ── WASI Preview 1 command entrypoint: _start() -> () ───────────────
    // 1. Parse optional CLI flags (--raw-wasm, --checked)
    // 2. Read Edict JSON AST from stdin (fd 0)
    // 3. Invoke Stage 2 compiler (__core_main / __core_compile_checked)
    // 4. On ok: write raw WASM bytes (--raw-wasm) or JSON `{"ok":true,"wasm":"<b64>"}` to stdout (fd 1), exit 0
    // 5. On err: write structured error JSON to stderr (fd 2), proc_exit(1)
    {
        const sc = 0, rc = 1, flat = 2, outStr = 3;
        const jsonPrefix = "{\"ok\":true,\"wasm\":\"";
        const jsonSuffix = "\"}";
        mod.addFunction(
            "_start",
            none,
            none,
            [i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.call("__wasi_parse_cli_flags", [], none),
                mod.global.set("__rt_stdin_str", mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(65536)], i32)),
                mod.local.set(
                    rc,
                    mod.if(
                        mod.i32.ne(mod.global.get("__rt_checked_mode", i32), mod.i32.const(0)),
                        mod.call("__core_compile_checked", [], i32),
                        mod.call("__core_main", [], i32),
                    ),
                ),
                mod.if(
                    mod.i32.eqz(mod.local.get(rc, i32)),
                    mod.if(
                        mod.i32.ne(mod.global.get("__rt_raw_mode", i32), mod.i32.const(0)),
                        mod.block(null, [
                            mod.local.set(flat, mod.call("__bytes_flatten", [mod.global.get("__rt_last_wasm_handle", i32)], i32)),
                            mod.drop(
                                mod.call(
                                    "__wasi_write_all",
                                    [
                                        mod.i32.const(1),
                                        mod.i32.add(mod.local.get(flat, i32), mod.i32.const(4)),
                                        mod.i32.load(0, 0, mod.local.get(flat, i32)),
                                    ],
                                    i32,
                                ),
                            ),
                        ], none),
                        mod.block(null, [
                            ...emitStoreAscii(mod, () => mod.local.get(sc, i32), OFF_JSON_PREFIX, jsonPrefix),
                            ...emitStoreAscii(mod, () => mod.local.get(sc, i32), OFF_JSON_SUFFIX, jsonSuffix),
                            mod.drop(
                                mod.call(
                                    "__wasi_write_all",
                                    [
                                        mod.i32.const(1),
                                        mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_JSON_PREFIX)),
                                        mod.i32.const(jsonPrefix.length),
                                    ],
                                    i32,
                                ),
                            ),
                            mod.local.set(outStr, mod.global.get("__rt_last_print_str", i32)),
                            mod.if(
                                mod.i32.ne(mod.local.get(outStr, i32), mod.i32.const(0)),
                                mod.drop(
                                    mod.call(
                                        "__wasi_write_all",
                                        [
                                            mod.i32.const(1),
                                            mod.i32.add(mod.local.get(outStr, i32), mod.i32.const(4)),
                                            mod.i32.load(0, 0, mod.local.get(outStr, i32)),
                                        ],
                                        i32,
                                    ),
                                ),
                            ),
                            mod.drop(
                                mod.call(
                                    "__wasi_write_all",
                                    [
                                        mod.i32.const(1),
                                        mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_JSON_SUFFIX)),
                                        mod.i32.const(jsonSuffix.length),
                                    ],
                                    i32,
                                ),
                            ),
                        ], none),
                    ),
                    mod.block(null, [
                        mod.local.set(outStr, mod.global.get("__rt_last_print_str", i32)),
                        mod.if(
                            mod.i32.ne(mod.local.get(outStr, i32), mod.i32.const(0)),
                            mod.drop(
                                mod.call(
                                    "__wasi_write_all",
                                    [
                                        mod.i32.const(2),
                                        mod.i32.add(mod.local.get(outStr, i32), mod.i32.const(4)),
                                        mod.i32.load(0, 0, mod.local.get(outStr, i32)),
                                    ],
                                    i32,
                                ),
                            ),
                        ),
                        mod.call("__wasi_proc_exit", [mod.i32.const(1)], none),
                    ], none),
                ),
            ], none),
        );
        mod.addFunctionExport("_start", "_start");
    }

    return mod.emitBinary();
}

// =============================================================================
// 2. Static WASM Linker (merges Stage 2 `compiler.wasm` + WASI runtime)
// =============================================================================

interface WasmImportEntry {
    module: string;
    name: string;
    kind: number;
    typeIdx: number;
    raw: Uint8Array;
}

interface WasmExportEntry {
    name: string;
    kind: number;
    idx: number;
}

interface ParsedWasm {
    types: Uint8Array[];
    imports: WasmImportEntry[];
    funcTypeIndices: number[];
    tableSection?: Uint8Array;
    memorySection?: Uint8Array;
    globals: Uint8Array[];
    exports: WasmExportEntry[];
    elementSection?: Uint8Array;
    codeBodies: Uint8Array[];
    dataSection?: Uint8Array;
}

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();

function readU32(bytes: Uint8Array, pos: number): [number, number] {
    let result = 0;
    let shift = 0;
    while (true) {
        const b = bytes[pos++]!;
        result |= (b & 0x7F) << shift;
        if ((b & 0x80) === 0) return [result >>> 0, pos];
        shift += 7;
    }
}

function readS32(bytes: Uint8Array, pos: number): [number, number] {
    let result = 0;
    let shift = 0;
    let b = 0;
    while (true) {
        b = bytes[pos++]!;
        result |= (b & 0x7F) << shift;
        shift += 7;
        if ((b & 0x80) === 0) break;
    }
    if (shift < 32 && (b & 0x40) !== 0) {
        result |= ~0 << shift;
    }
    return [result | 0, pos];
}

function skipLeb(bytes: Uint8Array, pos: number): number {
    while ((bytes[pos++]! & 0x80) !== 0) {
        // advance
    }
    return pos;
}

function encodeU32(value: number): number[] {
    const out: number[] = [];
    let v = value >>> 0;
    do {
        let b = v & 0x7F;
        v >>>= 7;
        if (v !== 0) b |= 0x80;
        out.push(b);
    } while (v !== 0);
    return out;
}

function encodeS32(value: number): number[] {
    let v = value | 0;
    const out: number[] = [];
    while (true) {
        const b = v & 0x7F;
        v >>= 7;
        if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
    return out;
}

function encodeString(s: string): number[] {
    const b = ENCODER.encode(s);
    const out = encodeU32(b.length);
    for (let i = 0; i < b.length; i++) out.push(b[i]!);
    return out;
}

function appendBytes(dst: number[], src: ArrayLike<number>): void {
    for (let i = 0; i < src.length; i++) dst.push(src[i]!);
}

function appendSection(dst: number[], id: number, payload: number[] | Uint8Array): void {
    dst.push(id);
    appendBytes(dst, encodeU32(payload.length));
    appendBytes(dst, payload);
}

function parseWasmModule(bytes: Uint8Array): ParsedWasm {
    if (
        bytes.length < 8
        || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6D
    ) {
        throw new Error("Invalid WASM binary header");
    }
    const parsed: ParsedWasm = {
        types: [],
        imports: [],
        funcTypeIndices: [],
        globals: [],
        exports: [],
        codeBodies: [],
    };
    let pos = 8;
    while (pos < bytes.length) {
        const secId = bytes[pos++]!;
        const [secLen, secStart] = readU32(bytes, pos);
        const secEnd = secStart + secLen;
        let p = secStart;

        if (secId === 1) {
            // Type section
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const form = bytes[p++]!;
                if (form !== 0x60) throw new Error(`Unsupported type form 0x${form.toString(16)}`);
                const [pcnt, p2] = readU32(bytes, p);
                p = p2 + pcnt;
                const [rcnt, p3] = readU32(bytes, p);
                p = p3 + rcnt;
                parsed.types.push(bytes.subarray(start, p));
            }
        } else if (secId === 2) {
            // Import section
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const [mlen, p2] = readU32(bytes, p);
                const modName = DECODER.decode(bytes.subarray(p2, p2 + mlen));
                p = p2 + mlen;
                const [nlen, p3] = readU32(bytes, p);
                const name = DECODER.decode(bytes.subarray(p3, p3 + nlen));
                p = p3 + nlen;
                const kind = bytes[p++]!;
                if (kind !== 0x00) {
                    throw new Error(`Unsupported non-function import ${modName}.${name} (kind=${kind})`);
                }
                const [typeIdx, p4] = readU32(bytes, p);
                p = p4;
                parsed.imports.push({
                    module: modName,
                    name,
                    kind,
                    typeIdx,
                    raw: bytes.subarray(start, p),
                });
            }
        } else if (secId === 3) {
            // Function section
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [tidx, p2] = readU32(bytes, p);
                parsed.funcTypeIndices.push(tidx);
                p = p2;
            }
        } else if (secId === 4) {
            parsed.tableSection = bytes.subarray(secStart, secEnd);
        } else if (secId === 5) {
            parsed.memorySection = bytes.subarray(secStart, secEnd);
        } else if (secId === 6) {
            // Global section
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                p += 2; // valtype + mutability
                // Walk init expr to terminating 0x0B
                while (p < secEnd) {
                    const op = bytes[p++]!;
                    if (op === 0x0B) break;
                    if (op === 0x41 || op === 0x42 || op === 0x23) {
                        p = skipLeb(bytes, p);
                    } else if (op === 0x43) {
                        p += 4;
                    } else if (op === 0x44) {
                        p += 8;
                    } else {
                        throw new Error(`Unsupported global init opcode 0x${op.toString(16)}`);
                    }
                }
                parsed.globals.push(bytes.subarray(start, p));
            }
        } else if (secId === 7) {
            // Export section
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [nlen, p2] = readU32(bytes, p);
                const name = DECODER.decode(bytes.subarray(p2, p2 + nlen));
                p = p2 + nlen;
                const kind = bytes[p++]!;
                const [idx, p3] = readU32(bytes, p);
                p = p3;
                parsed.exports.push({ name, kind, idx });
            }
        } else if (secId === 9) {
            parsed.elementSection = bytes.subarray(secStart, secEnd);
        } else if (secId === 10) {
            // Code section
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [bodyLen, p2] = readU32(bytes, p);
                parsed.codeBodies.push(bytes.subarray(p2, p2 + bodyLen));
                p = p2 + bodyLen;
            }
        } else if (secId === 11) {
            parsed.dataSection = bytes.subarray(secStart, secEnd);
        }

        pos = secEnd;
    }
    return parsed;
}

/**
 * Rewrite a WASM function body (locals + instruction stream), remapping
 * function indices (`call`, `ref.func`), type indices (`call_indirect`,
 * multi-value block types), and global indices (`global.get`, `global.set`).
 */
function rewriteCodeBody(
    body: Uint8Array,
    remapFunc: (idx: number) => number,
    remapType: (idx: number) => number,
    remapGlobal: (idx: number) => number,
): number[] {
    const out: number[] = [];
    let pos = 0;

    // Copy local declarations verbatim
    const [localGroups, p1] = readU32(body, pos);
    pos = p1;
    for (let i = 0; i < localGroups; i++) {
        const [, p2] = readU32(body, pos);
        pos = p2 + 1; // count + valtype
    }
    appendBytes(out, body.subarray(0, pos));

    // Walk instructions to end of body
    while (pos < body.length) {
        const op = body[pos++]!;
        out.push(op);

        if (op === 0x02 || op === 0x03 || op === 0x04) {
            // block / loop / if blocktype
            const bt = body[pos]!;
            if (bt === 0x40 || bt === 0x7F || bt === 0x7E || bt === 0x7D || bt === 0x7C || bt === 0x70 || bt === 0x6F) {
                out.push(bt);
                pos += 1;
            } else {
                const [tidx, nextPos] = readS32(body, pos);
                pos = nextPos;
                appendBytes(out, encodeS32(remapType(tidx)));
            }
        } else if (op === 0x0C || op === 0x0D || op === 0x20 || op === 0x21 || op === 0x22) {
            // br / br_if / local.get / local.set / local.tee
            const nextPos = skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x0E) {
            // br_table: vec(u32) + default u32
            const start = pos;
            const [cnt, p2] = readU32(body, pos);
            pos = p2;
            for (let i = 0; i <= cnt; i++) {
                pos = skipLeb(body, pos);
            }
            appendBytes(out, body.subarray(start, pos));
        } else if (op === 0x10 || op === 0xD2) {
            // call / ref.func -> remap function index
            const [fidx, nextPos] = readU32(body, pos);
            pos = nextPos;
            appendBytes(out, encodeU32(remapFunc(fidx)));
        } else if (op === 0x11) {
            // call_indirect: typeIdx (u32), tableIdx (u32)
            const [tidx, p2] = readU32(body, pos);
            const [tblIdx, p3] = readU32(body, p2);
            pos = p3;
            appendBytes(out, encodeU32(remapType(tidx)));
            appendBytes(out, encodeU32(tblIdx));
        } else if (op === 0x23 || op === 0x24) {
            // global.get / global.set -> remap global index
            const [gidx, nextPos] = readU32(body, pos);
            pos = nextPos;
            appendBytes(out, encodeU32(remapGlobal(gidx)));
        } else if (op >= 0x28 && op <= 0x3E) {
            // memory loads/stores: align (u32), offset (u32)
            const start = pos;
            pos = skipLeb(body, pos);
            pos = skipLeb(body, pos);
            appendBytes(out, body.subarray(start, pos));
        } else if (op === 0x3F || op === 0x40 || op === 0xD0) {
            // memory.size / memory.grow / ref.null: 1 byte/u32
            const nextPos = op === 0xD0 ? pos + 1 : skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x41 || op === 0x42) {
            // i32.const / i64.const
            const nextPos = skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x43) {
            // f32.const
            appendBytes(out, body.subarray(pos, pos + 4));
            pos += 4;
        } else if (op === 0x44) {
            // f64.const
            appendBytes(out, body.subarray(pos, pos + 8));
            pos += 8;
        } else if (op === 0xFC) {
            // 0xFC prefix: saturating trunc (0..7) + bulk memory/table ops (8..17)
            const [subOp, p2] = readU32(body, pos);
            appendBytes(out, body.subarray(pos, p2));
            pos = p2;
            if (subOp === 8 || subOp === 10 || subOp === 12 || subOp === 14) {
                const start = pos;
                pos = skipLeb(body, pos);
                pos = skipLeb(body, pos);
                appendBytes(out, body.subarray(start, pos));
            } else if (subOp === 9 || subOp === 11 || subOp === 13 || subOp === 15 || subOp === 16 || subOp === 17) {
                const start = pos;
                pos = skipLeb(body, pos);
                appendBytes(out, body.subarray(start, pos));
            }
        } else if (op === 0xFD) {
            // 0xFD prefix: WASM v128 SIMD instructions
            const [subOp, p2] = readU32(body, pos);
            appendBytes(out, body.subarray(pos, p2));
            pos = p2;
            const hasMemArg = (subOp <= 11) || (subOp >= 84 && subOp <= 93);
            if (hasMemArg) {
                const start = pos;
                const [rawAlign, pA] = readU32(body, pos);
                let pAfterMem = pA;
                if ((rawAlign & 0x40) !== 0) {
                    const [, pM] = readU32(body, pA);
                    pAfterMem = pM;
                }
                const [, pO] = readU32(body, pAfterMem);
                pos = pO;
                appendBytes(out, body.subarray(start, pos));
                if (subOp >= 84 && subOp <= 91) {
                    out.push(body[pos++]!);
                }
            } else if (subOp === 12 || subOp === 13) {
                appendBytes(out, body.subarray(pos, pos + 16));
                pos += 16;
            } else if (subOp >= 21 && subOp <= 34) {
                out.push(body[pos++]!);
            }
        }
    }

    return out;
}

function rewriteElementSection(
    elemSection: Uint8Array,
    remapFunc: (idx: number) => number,
): number[] {
    const out: number[] = [];
    let pos = 0;
    const [segCount, p1] = readU32(elemSection, pos);
    appendBytes(out, encodeU32(segCount));
    pos = p1;

    for (let s = 0; s < segCount; s++) {
        const [flags, p2] = readU32(elemSection, pos);
        if (flags !== 0) {
            throw new Error(`Unsupported element segment flags=${flags}`);
        }
        appendBytes(out, encodeU32(flags));
        pos = p2;

        // Copy active offset init expr until 0x0B
        const exprStart = pos;
        while (pos < elemSection.length) {
            const op = elemSection[pos++]!;
            if (op === 0x0B) break;
            if (op === 0x41 || op === 0x23) pos = skipLeb(elemSection, pos);
        }
        appendBytes(out, elemSection.subarray(exprStart, pos));

        // Remap vec(funcIdx)
        const [fnCount, p3] = readU32(elemSection, pos);
        appendBytes(out, encodeU32(fnCount));
        pos = p3;
        for (let i = 0; i < fnCount; i++) {
            const [fidx, p4] = readU32(elemSection, pos);
            appendBytes(out, encodeU32(remapFunc(fidx)));
            pos = p4;
        }
    }
    return out;
}

/**
 * Statically link Stage 2's `compiler.wasm` with the pure-WASM WASI runtime
 * binary, replacing all `host.*` imports with self-contained pure-WASM
 * implementations and exposing ONLY `wasi_snapshot_preview1` imports + `_start`.
 */
export function linkStage2WithWasiRuntime(
    compilerWasm: Uint8Array,
    runtimeWasm: Uint8Array,
): Uint8Array {
    const comp = parseWasmModule(compilerWasm);
    const rt = parseWasmModule(runtimeWasm);

    // Partition runtime imports into WASI imports (kept at 0..W-1) and __core imports (resolved)
    const wasiImports: Array<{ oldRtIdx: number; entry: WasmImportEntry }> = [];
    const coreImports: Array<{ oldRtIdx: number; name: string }> = [];
    for (let i = 0; i < rt.imports.length; i++) {
        const imp = rt.imports[i]!;
        if (imp.module === "wasi_snapshot_preview1") {
            wasiImports.push({ oldRtIdx: i, entry: imp });
        } else if (imp.module === "__core") {
            coreImports.push({ oldRtIdx: i, name: imp.name });
        } else {
            throw new Error(`Unexpected runtime import ${imp.module}.${imp.name}`);
        }
    }

    const numWasi = wasiImports.length;
    const numCompImports = comp.imports.length;
    const numCompDefined = comp.funcTypeIndices.length;
    const numRtImports = rt.imports.length;
    const typeOffset = comp.types.length;
    const globalOffset = comp.globals.length;

    // Layout of final function index space:
    //   [0 .. numWasi - 1]                              -> wasi_snapshot_preview1 imports
    //   [numWasi .. numWasi + numCompDefined - 1]       -> Stage 2 defined functions
    //   [numWasi + numCompDefined .. + numRtDefined - 1]-> WASI runtime defined functions
    const rtDefinedBase = numWasi + numCompDefined;

    // Map runtime export name -> final function index
    const rtExportFuncIdx = new Map<string, number>();
    for (const exp of rt.exports) {
        if (exp.kind === 0x00) {
            if (exp.idx < numRtImports) {
                throw new Error(`Runtime export "${exp.name}" must be a defined function`);
            }
            rtExportFuncIdx.set(exp.name, rtDefinedBase + (exp.idx - numRtImports));
        }
    }

    // Map Stage 2 export name -> final function index
    const compExportFuncIdx = new Map<string, number>();
    for (const exp of comp.exports) {
        if (exp.kind === 0x00) {
            if (exp.idx < numCompImports) {
                throw new Error(`Compiler export "${exp.name}" must be a defined function`);
            }
            compExportFuncIdx.set(exp.name, numWasi + (exp.idx - numCompImports));
        }
    }

    // Resolve every Stage 2 `host.*` import to its pure-WASM runtime replacement
    const compImportTarget = new Map<number, number>();
    for (let i = 0; i < numCompImports; i++) {
        const imp = comp.imports[i]!;
        const target = rtExportFuncIdx.get(imp.name);
        if (target === undefined) {
            throw new Error(`Missing pure-WASM replacement for Stage 2 import "${imp.module}.${imp.name}"`);
        }
        compImportTarget.set(i, target);
    }

    // Resolve runtime imports: WASI -> 0..numWasi-1, __core -> Stage 2 exported funcs
    const rtImportTarget = new Map<number, number>();
    for (let w = 0; w < wasiImports.length; w++) {
        rtImportTarget.set(wasiImports[w]!.oldRtIdx, w);
    }
    for (const ci of coreImports) {
        const target = compExportFuncIdx.get(ci.name);
        if (target === undefined) {
            throw new Error(`Missing Stage 2 export "${ci.name}" required by WASI runtime`);
        }
        rtImportTarget.set(ci.oldRtIdx, target);
    }

    const remapCompFunc = (oldIdx: number): number => {
        if (oldIdx < numCompImports) return compImportTarget.get(oldIdx)!;
        return numWasi + (oldIdx - numCompImports);
    };

    const remapRtFunc = (oldIdx: number): number => {
        if (oldIdx < numRtImports) return rtImportTarget.get(oldIdx)!;
        return rtDefinedBase + (oldIdx - numRtImports);
    };

    const identity = (x: number): number => x;
    const shiftType = (t: number): number => t + typeOffset;
    const shiftGlobal = (g: number): number => g + globalOffset;

    // ── Emit merged WASM binary ─────────────────────────────────────────
    const out: number[] = [0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];

    // Section 1: Type
    {
        const sec: number[] = encodeU32(comp.types.length + rt.types.length);
        for (const t of comp.types) appendBytes(sec, t);
        for (const t of rt.types) appendBytes(sec, t);
        appendSection(out, 1, sec);
    }

    // Section 2: Import (ONLY wasi_snapshot_preview1!)
    {
        const sec: number[] = encodeU32(wasiImports.length);
        for (const w of wasiImports) {
            appendBytes(sec, encodeString(w.entry.module));
            appendBytes(sec, encodeString(w.entry.name));
            sec.push(0x00); // func import
            appendBytes(sec, encodeU32(w.entry.typeIdx + typeOffset));
        }
        appendSection(out, 2, sec);
    }

    // Section 3: Function
    {
        const sec: number[] = encodeU32(comp.funcTypeIndices.length + rt.funcTypeIndices.length);
        for (const t of comp.funcTypeIndices) appendBytes(sec, encodeU32(t));
        for (const t of rt.funcTypeIndices) appendBytes(sec, encodeU32(t + typeOffset));
        appendSection(out, 3, sec);
    }

    // Section 4: Table (verbatim from Stage 2)
    if (comp.tableSection) {
        appendSection(out, 4, comp.tableSection);
    }

    // Section 5: Memory (verbatim from Stage 2 — 4..4096 pages = 256 MiB max)
    if (comp.memorySection) {
        appendSection(out, 5, comp.memorySection);
    }

    // Section 6: Global
    {
        const sec: number[] = encodeU32(comp.globals.length + rt.globals.length);
        for (const g of comp.globals) appendBytes(sec, g);
        for (const g of rt.globals) appendBytes(sec, g);
        appendSection(out, 6, sec);
    }

    // Section 7: Export (Stage 2 exports + WASI `_start`)
    {
        const startIdx = rtExportFuncIdx.get("_start");
        if (startIdx === undefined) {
            throw new Error("WASI runtime did not export _start");
        }
        const exportsOut: WasmExportEntry[] = [
            { name: "_start", kind: 0x00, idx: startIdx },
        ];
        for (const exp of comp.exports) {
            if (exp.name === "_start") continue;
            exportsOut.push({
                name: exp.name,
                kind: exp.kind,
                idx: exp.kind === 0x00 ? remapCompFunc(exp.idx) : exp.idx,
            });
        }
        const sec: number[] = encodeU32(exportsOut.length);
        for (const exp of exportsOut) {
            appendBytes(sec, encodeString(exp.name));
            sec.push(exp.kind);
            appendBytes(sec, encodeU32(exp.idx));
        }
        appendSection(out, 7, sec);
    }

    // Section 9: Element (Stage 2 indirect call table with remapped function indices)
    if (comp.elementSection) {
        appendSection(out, 9, rewriteElementSection(comp.elementSection, remapCompFunc));
    }

    // Section 10: Code
    {
        const sec: number[] = encodeU32(comp.codeBodies.length + rt.codeBodies.length);
        for (const body of comp.codeBodies) {
            const rewritten = rewriteCodeBody(body, remapCompFunc, identity, identity);
            appendBytes(sec, encodeU32(rewritten.length));
            appendBytes(sec, rewritten);
        }
        for (const body of rt.codeBodies) {
            const rewritten = rewriteCodeBody(body, remapRtFunc, shiftType, shiftGlobal);
            appendBytes(sec, encodeU32(rewritten.length));
            appendBytes(sec, rewritten);
        }
        appendSection(out, 10, sec);
    }

    // Section 11: Data (verbatim from Stage 2)
    if (comp.dataSection) {
        appendSection(out, 11, comp.dataSection);
    }

    return new Uint8Array(out);
}

/**
 * Produce the standalone zero-Node WASI self-hosted compiler WASM bytes from
 * `dist/compiler.wasm` bytes and verify that 100% of imports are WASI Preview 1.
 */
export function buildWasiCompilerWasm(compilerWasm: Uint8Array): {
    wasm: Uint8Array;
    wasiImports: string[];
} {
    const rtWasm = buildWasiRuntimeWasm();
    const linked = linkStage2WithWasiRuntime(compilerWasm, rtWasm);

    const mod = new WebAssembly.Module(linked);
    const imports = WebAssembly.Module.imports(mod);
    const nonWasi = imports.filter(i => i.module !== "wasi_snapshot_preview1");
    if (nonWasi.length > 0) {
        throw new Error(
            `Standalone WASI compiler contains disallowed non-WASI imports: ${nonWasi.map(i => `${i.module}.${i.name}`).join(", ")}`,
        );
    }
    const wasiImports = imports.map(i => i.name).sort();
    return { wasm: linked, wasiImports };
}

/** Result of building the standalone WASI `.wasm` and Cranelift AOT `.cwasm` artifacts. */
export interface BuildWasiCompilerResult {
    wasmPath: string;
    cwasmPath: string;
    wasmBytes: Uint8Array;
    cwasmBytes: Uint8Array;
    wasiImports: string[];
    aotCompileMs: number;
}

/**
 * Build `dist/edict-wasi.wasm`, validate with `wasm-tools validate`, and
 * precompile `dist/edict-wasi.cwasm` via `wasmtime compile -O opt-level=2`.
 */
export function buildWasiCompilerArtifacts(options?: {
    compilerWasmPath?: string;
    wasmOutPath?: string;
    cwasmOutPath?: string;
    optLevel?: "0" | "1" | "2" | "s";
}): BuildWasiCompilerResult {
    const compilerWasmPath = resolve(options?.compilerWasmPath ?? "dist/compiler.wasm");
    const wasmPath = resolve(options?.wasmOutPath ?? "dist/edict-wasi.wasm");
    const cwasmPath = resolve(options?.cwasmOutPath ?? "dist/edict-wasi.cwasm");
    const optLevel = options?.optLevel ?? "2";

    if (!existsSync(compilerWasmPath)) {
        throw new Error(`Stage 2 compiler binary not found at ${compilerWasmPath}. Run "npm run build:compiler" first.`);
    }

    const compilerWasm = new Uint8Array(readFileSync(compilerWasmPath));
    const { wasm: wasmBytes, wasiImports } = buildWasiCompilerWasm(compilerWasm);

    mkdirSync(dirname(wasmPath), { recursive: true });
    writeFileSync(wasmPath, wasmBytes);

    // Validate with wasm-tools validate
    execFileSync("wasm-tools", ["validate", wasmPath], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
    });

    // Compile to Cranelift native AOT machine code
    mkdirSync(dirname(cwasmPath), { recursive: true });
    const t0 = performance.now();
    execFileSync("wasmtime", ["compile", "-O", `opt-level=${optLevel}`, "-o", cwasmPath, wasmPath], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
    });
    const aotCompileMs = performance.now() - t0;
    const cwasmBytes = new Uint8Array(readFileSync(cwasmPath));

    return {
        wasmPath,
        cwasmPath,
        wasmBytes,
        cwasmBytes,
        wasiImports,
        aotCompileMs,
    };
}

// =============================================================================
// CLI Entrypoint
// =============================================================================

const isMain =
    typeof process !== "undefined"
    && process.argv[1] !== undefined
    && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    const res = buildWasiCompilerArtifacts();
    console.log(
        `✓ ${res.wasmPath}: ${res.wasmBytes.length} bytes (0 JS/host imports; WASI imports: ${res.wasiImports.join(", ")})`,
    );
    console.log(`✓ wasm-tools validate passed`);
    console.log(
        `✓ ${res.cwasmPath}: ${res.cwasmBytes.length} bytes (Cranelift AOT opt-level=2 in ${res.aotCompileMs.toFixed(1)}ms)`,
    );
}

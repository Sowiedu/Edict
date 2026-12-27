// =============================================================================
// WASM 2.0 + WASM 1.0 SIMD Spec Parity Tests (Native C11 Transpiler vs V8/WASI)
// =============================================================================
// Live Clang (-std=c11 -O3 -Wall -Werror) compilation + execution tests
// verifying exact parity with V8 WebAssembly / Node WASI across all 8 spec
// findings (#3, #4, #5, #6, #7a, #8, #9, #10).

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WASI } from "node:wasi";
import { afterAll, describe, expect, it } from "vitest";
import {
    compileWasmToNativeBinary,
    detectNativeToolchain,
    runNativeBinary,
} from "../../src/codegen/native-binary.js";
import { transpileWasmToC, type WasmToCOptions } from "../../src/codegen/wasm-to-c.js";

// =============================================================================
// Minimal WASM 2.0 Binary Encoding Helpers
// =============================================================================

function uleb(v: number): number[] {
    const out: number[] = [];
    let x = v >>> 0;
    do {
        let b = x & 0x7f;
        x >>>= 7;
        if (x !== 0) b |= 0x80;
        out.push(b);
    } while (x !== 0);
    return out;
}

function sleb(v: number): number[] {
    const out: number[] = [];
    let more = true;
    let x = v | 0;
    while (more) {
        let b = x & 0x7f;
        x >>= 7;
        if ((x === 0 && (b & 0x40) === 0) || (x === -1 && (b & 0x40) !== 0)) {
            more = false;
        } else {
            b |= 0x80;
        }
        out.push(b);
    }
    return out;
}

function sleb64(v: bigint): number[] {
    const out: number[] = [];
    let x = BigInt.asIntN(64, v);
    for (;;) {
        let b = Number(x & 0x7fn);
        x >>= 7n;
        if ((x === 0n && (b & 0x40) === 0) || (x === -1n && (b & 0x40) !== 0)) {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
    return out;
}

function section(id: number, payload: number[]): number[] {
    return [id, ...uleb(payload.length), ...payload];
}

function strBytes(s: string): number[] {
    const bytes = Array.from(new TextEncoder().encode(s));
    return [...uleb(bytes.length), ...bytes];
}

function wasmModule(sections: number[][]): Uint8Array {
    const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    for (const s of sections) out.push(...s);
    return new Uint8Array(out);
}

function funcBody(localGroups: Array<[number, number]>, code: number[]): number[] {
    const body: number[] = [...uleb(localGroups.length)];
    for (const [count, valType] of localGroups) {
        body.push(...uleb(count), valType);
    }
    body.push(...code, 0x0b);
    return [...uleb(body.length), ...body];
}

function i16Bytes(vals: number[]): number[] {
    const buf = new ArrayBuffer(vals.length * 2);
    const dv = new DataView(buf);
    vals.forEach((v, i) => dv.setInt16(i * 2, v, true));
    return Array.from(new Uint8Array(buf));
}

function u16Bytes(vals: number[]): number[] {
    const buf = new ArrayBuffer(vals.length * 2);
    const dv = new DataView(buf);
    vals.forEach((v, i) => dv.setUint16(i * 2, v, true));
    return Array.from(new Uint8Array(buf));
}

function i32Bytes(vals: number[]): number[] {
    const buf = new ArrayBuffer(vals.length * 4);
    const dv = new DataView(buf);
    vals.forEach((v, i) => dv.setInt32(i * 4, v, true));
    return Array.from(new Uint8Array(buf));
}

function i64Bytes(vals: bigint[]): number[] {
    const buf = new ArrayBuffer(vals.length * 8);
    const dv = new DataView(buf);
    vals.forEach((v, i) => dv.setBigInt64(i * 8, v, true));
    return Array.from(new Uint8Array(buf));
}

function f32Bytes(vals: number[]): number[] {
    const buf = new ArrayBuffer(vals.length * 4);
    const dv = new DataView(buf);
    vals.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    return Array.from(new Uint8Array(buf));
}

function f64Bytes(vals: number[]): number[] {
    const buf = new ArrayBuffer(vals.length * 8);
    const dv = new DataView(buf);
    vals.forEach((v, i) => dv.setFloat64(i * 8, v, true));
    return Array.from(new Uint8Array(buf));
}

// =============================================================================
// Strict Clang (-O3 -Wall -Werror) Compile & Run Helper
// =============================================================================

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const d of tempDirs) {
        rmSync(d, { recursive: true, force: true });
    }
});

function compileStrictClangAndRun(
    wasm: Uint8Array,
    options: WasmToCOptions = {},
): { exitCode: number; stdout: string; stderr: string; cSource: string } {
    const tc = detectNativeToolchain();
    expect(tc.available).toBe(true);

    const transpiled = transpileWasmToC(wasm, options);
    const dir = makeTempDir("edict-spec-parity-");
    const cPath = join(dir, "module.c");
    const binPath = join(dir, "module_bin");
    writeFileSync(cPath, transpiled.cSource, "utf-8");

    const ccRes = spawnSync(
        tc.compiler,
        [
            "-std=c11",
            "-O3",
            "-Wall",
            "-Werror",
            "-Wno-unused-variable",
            "-Wno-unused-function",
            "-Wno-unused-label",
            "-Wno-unused-but-set-variable",
            cPath,
            "-o",
            binPath,
            "-lm",
        ],
        { encoding: "utf-8", timeout: 60_000 },
    );

    if (ccRes.status !== 0) {
        throw new Error(
            `Strict Clang (-O3 -Wall -Werror) failed (exit=${ccRes.status}):\n${ccRes.stderr}\n${ccRes.stdout}`,
        );
    }
    expect(ccRes.stderr).toBe("");

    const run = runNativeBinary(binPath);
    return {
        exitCode: run.exitCode,
        stdout: run.stdout,
        stderr: run.stderr,
        cSource: transpiled.cSource,
    };
}

// =============================================================================
// Spec Parity Tests for All 8 Findings (#3, #4, #5, #6, #7a, #8, #9, #10)
// =============================================================================

describe("WASM 2.0 + SIMD native transpiler spec parity", () => {
    // -------------------------------------------------------------------------
    // Finding #3: WASI exported "memory" binding on multi-memory modules
    // -------------------------------------------------------------------------
    it("#3 binds WASI runtime to the exported 'memory' (memory 1, not hardcoded memory 0)", () => {
        // Type 0: (i32, i32, i32, i32) -> i32  (fd_write)
        // Type 1: () -> ()                     (_start)
        const typeSec = section(1, [
            2,
            0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
            0x60, 0, 0,
        ]);
        // Import 0: wasi_snapshot_preview1.fd_write (type 0)
        const impSec = section(2, [
            1,
            ...strBytes("wasi_snapshot_preview1"),
            ...strBytes("fd_write"),
            0x00,
            0,
        ]);
        // Function 1: _start (type 1)
        const funcSec = section(3, [1, 1]);
        // Two memories: mem 0 (min 1), mem 1 (min 1)
        const memSec = section(5, [2, 0x00, 1, 0x00, 1]);
        // Export memory 1 as "memory", func 1 as "_start"
        const expSec = section(7, [
            2,
            ...strBytes("memory"), 0x02, 1,
            ...strBytes("_start"), 0x00, 1,
        ]);
        // _start calls fd_write(1, 16, 1, 32); drop
        const codeSec = section(10, [
            1,
            ...funcBody([], [
                0x41, ...sleb(1),   // stdout fd=1
                0x41, ...sleb(16),  // iovs_ptr=16
                0x41, ...sleb(1),   // iovs_len=1
                0x41, ...sleb(32),  // nwritten_ptr=32
                0x10, 0,            // call fd_write
                0x1a,               // drop errno
            ]),
        ]);
        // Active data segments:
        //   mem 0 @ 0: "NO" + iov(ptr=0, len=2) at offset 16
        //   mem 1 @ 0: "OK" + iov(ptr=0, len=2) at offset 16
        const iovBytes = i32Bytes([0, 2]);
        const dataSec = section(11, [
            4,
            // flags=0 (mem 0), off=0, "NO"
            0, 0x41, 0, 0x0b, 2, 0x4e, 0x4f,
            // flags=0 (mem 0), off=16, iov
            0, 0x41, 16, 0x0b, iovBytes.length, ...iovBytes,
            // flags=2 (explicit memIdx=1), off=0, "OK"
            2, 1, 0x41, 0, 0x0b, 2, 0x4f, 0x4b,
            // flags=2 (explicit memIdx=1), off=16, iov
            2, 1, 0x41, 16, 0x0b, iovBytes.length, ...iovBytes,
        ]);

        const wasm = wasmModule([typeSec, impSec, funcSec, memSec, expSec, codeSec, dataSec]);

        // Verify valid WASM module under V8 and Node WASI
        const v8Mod = new WebAssembly.Module(wasm);
        const wasi = new WASI({ version: "preview1" });
        const v8Inst = new WebAssembly.Instance(v8Mod, wasi.getImportObject());
        // Verify exported memory is memory 1 containing "OK"
        const exportedMem = new Uint8Array((v8Inst.exports.memory as WebAssembly.Memory).buffer);
        expect(new TextDecoder().decode(exportedMem.subarray(0, 2))).toBe("OK");

        // Compile with strict Clang -O3 -Wall -Werror and run natively
        const nativeRes = compileStrictClangAndRun(wasm);
        expect(nativeRes.cSource).toContain("wasm_load_u32(&w_mem_1");
        expect(nativeRes.cSource).not.toContain("wasm_load_u32(&w_mem_0");
        expect(nativeRes.exitCode).toBe(0);
        expect(nativeRes.stderr).toBe("");
        expect(nativeRes.stdout).toBe("OK");

        // Also verify out-of-bounds exported memory index is rejected explicitly
        const badExpSec = section(7, [
            2,
            ...strBytes("memory"), 0x02, 5,
            ...strBytes("_start"), 0x00, 1,
        ]);
        const badWasm = wasmModule([typeSec, impSec, funcSec, memSec, badExpSec, codeSec]);
        expect(() => transpileWasmToC(badWasm)).toThrow(/out of bounds/i);
    });

    // -------------------------------------------------------------------------
    // Finding #4: memory.init on active segment + empty active segment bounds
    // -------------------------------------------------------------------------
    it("#4 traps on memory.init targeting active data segment and on OOB empty active segment (matching V8)", () => {
        // 4a: Active data segment 0 ("ABCD" at offset 0), main() tries memory.init seg=0 mem=0 dst=16 src=0 len=1
        {
            const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
            const funcSec = section(3, [1, 0]);
            const memSec = section(5, [1, 0x00, 1]);
            const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);
            const dcSec = section(12, [1]);
            const codeSec = section(10, [
                1,
                ...funcBody([], [
                    0x41, 16, // dst
                    0x41, 0,  // src
                    0x41, 1,  // len
                    0xfc, 8, 0, 0, // memory.init seg=0 mem=0
                    0x41, 0,
                ]),
            ]);
            const dataSec = section(11, [1, 0, 0x41, 0, 0x0b, 4, 65, 66, 67, 68]);
            const wasm = wasmModule([typeSec, funcSec, memSec, expSec, dcSec, codeSec, dataSec]);

            const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
            expect(() => (v8Inst.exports.main as () => number)()).toThrow(WebAssembly.RuntimeError);

            const native = compileStrictClangAndRun(wasm);
            expect(native.exitCode).not.toBe(0);
            expect(native.stderr).toContain("wasm trap");
        }

        // 4b: Out-of-bounds empty active data segment (len=0 at offset 65537 > 65536) traps at init
        {
            const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
            const funcSec = section(3, [1, 0]);
            const memSec = section(5, [1, 0x00, 1]);
            const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);
            const codeSec = section(10, [1, ...funcBody([], [0x41, 0])]);
            const dataSec = section(11, [1, 0, 0x41, ...sleb(65537), 0x0b, 0]);
            const wasm = wasmModule([typeSec, funcSec, memSec, expSec, codeSec, dataSec]);

            expect(() => new WebAssembly.Instance(new WebAssembly.Module(wasm))).toThrow(
                WebAssembly.RuntimeError,
            );

            const native = compileStrictClangAndRun(wasm);
            expect(native.exitCode).not.toBe(0);
            expect(native.stderr).toContain("wasm trap");
        }

        // 4c: Empty active data segment at exact end offset 65536 is valid per WASM spec
        {
            const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
            const funcSec = section(3, [1, 0]);
            const memSec = section(5, [1, 0x00, 1]);
            const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);
            const codeSec = section(10, [1, ...funcBody([], [0x41, ...sleb(77)])]);
            const dataSec = section(11, [1, 0, 0x41, ...sleb(65536), 0x0b, 0]);
            const wasm = wasmModule([typeSec, funcSec, memSec, expSec, codeSec, dataSec]);

            const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
            expect((v8Inst.exports.main as () => number)()).toBe(77);

            const native = compileStrictClangAndRun(wasm, { mainReturnMode: "print_stdout" });
            expect(native.exitCode).toBe(0);
            expect(Number(native.stdout.trim())).toBe(77);
        }

        // 4d: Passive memory.init works, then data.drop + len=0 succeeds, then len=1 traps
        {
            const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
            const funcSec = section(3, [2, 0, 0]);
            const memSec = section(5, [1, 0x00, 1]);
            const expSec = section(7, [
                2,
                ...strBytes("ok_case"), 0x00, 0,
                ...strBytes("trap_case"), 0x00, 1,
            ]);
            const dcSec = section(12, [1]);
            const okBody = funcBody([], [
                0x41, 0, 0x41, 0, 0x41, 4, 0xfc, 8, 0, 0, // memory.init 4 bytes to addr 0
                0xfc, 9, 0,                               // data.drop 0
                0x41, 0, 0x41, 0, 0x41, 0, 0xfc, 8, 0, 0, // memory.init len=0 after drop (valid!)
                0x41, 0, 0x2d, 0, 0, // i32.load8_u 0
                0x41, 1, 0x2d, 0, 0, 0x6a,
                0x41, 2, 0x2d, 0, 0, 0x6a,
                0x41, 3, 0x2d, 0, 0, 0x6a, // 10+20+30+40 = 100
            ]);
            const trapBody = funcBody([], [
                0xfc, 9, 0,                               // data.drop 0
                0x41, 0, 0x41, 0, 0x41, 1, 0xfc, 8, 0, 0, // memory.init len=1 after drop -> trap!
                0x41, 0,
            ]);
            const codeSec = section(10, [2, ...okBody, ...trapBody]);
            const dataSec = section(11, [1, 1, 4, 10, 20, 30, 40]); // passive segment 0
            const wasm = wasmModule([typeSec, funcSec, memSec, expSec, dcSec, codeSec, dataSec]);

            const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
            expect((v8Inst.exports.ok_case as () => number)()).toBe(100);
            expect(() => (v8Inst.exports.trap_case as () => number)()).toThrow(WebAssembly.RuntimeError);

            const nativeOk = compileStrictClangAndRun(wasm, {
                entryExport: "ok_case",
                mainReturnMode: "print_stdout",
            });
            expect(nativeOk.exitCode).toBe(0);
            expect(Number(nativeOk.stdout.trim())).toBe(100);

            const nativeTrap = compileStrictClangAndRun(wasm, { entryExport: "trap_case" });
            expect(nativeTrap.exitCode).not.toBe(0);
            expect(nativeTrap.stderr).toContain("wasm trap");
        }
    });

    // -------------------------------------------------------------------------
    // Finding #5: ref.null overwrites in active element segments
    // -------------------------------------------------------------------------
    it("#5 clears prior table entries when overlapping active element segment writes ref.null", () => {
        // Type 0: () -> i32
        const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
        // Func 0: returns 42
        // Func 1 (call_slot1): call_indirect slot 1 -> 42
        // Func 2 (is_slot0_null): table.get 0; ref.is_null -> 1
        // Func 3 (call_slot0): call_indirect slot 0 -> trap!
        const funcSec = section(3, [4, 0, 0, 0, 0]);
        const tableSec = section(4, [1, 0x70, 0x00, 4]);
        const expSec = section(7, [
            3,
            ...strBytes("call_slot1"), 0x00, 1,
            ...strBytes("is_slot0_null"), 0x00, 2,
            ...strBytes("call_slot0"), 0x00, 3,
        ]);
        // Element segments (flags=4 -> active, table 0, exprs):
        //   seg 0 at offset 0: [ref.func 0, ref.func 0]
        //   seg 1 at offset 0: [ref.null func]  -> overwrites slot 0!
        const elemSec = section(9, [
            2,
            4, 0x41, 0, 0x0b, 2,
            0xd2, 0, 0x0b,
            0xd2, 0, 0x0b,
            4, 0x41, 0, 0x0b, 1,
            0xd0, 0x70, 0x0b,
        ]);
        const codeSec = section(10, [
            4,
            ...funcBody([], [0x41, ...sleb(42)]),
            ...funcBody([], [0x41, 1, 0x11, 0, 0]),
            ...funcBody([], [0x41, 0, 0x25, 0, 0xd1]),
            ...funcBody([], [0x41, 0, 0x11, 0, 0]),
        ]);
        const wasm = wasmModule([typeSec, funcSec, tableSec, expSec, elemSec, codeSec]);

        const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        expect((v8Inst.exports.call_slot1 as () => number)()).toBe(42);
        expect((v8Inst.exports.is_slot0_null as () => number)()).toBe(1);
        expect(() => (v8Inst.exports.call_slot0 as () => number)()).toThrow(WebAssembly.RuntimeError);

        const nSlot1 = compileStrictClangAndRun(wasm, {
            entryExport: "call_slot1",
            mainReturnMode: "print_stdout",
        });
        expect(nSlot1.exitCode).toBe(0);
        expect(Number(nSlot1.stdout.trim())).toBe(42);

        const nNull = compileStrictClangAndRun(wasm, {
            entryExport: "is_slot0_null",
            mainReturnMode: "print_stdout",
        });
        expect(nNull.exitCode).toBe(0);
        expect(Number(nNull.stdout.trim())).toBe(1);

        const nTrap = compileStrictClangAndRun(wasm, { entryExport: "call_slot0" });
        expect(nTrap.exitCode).not.toBe(0);
        expect(nTrap.stderr).toContain("wasm trap");
    });

    // -------------------------------------------------------------------------
    // Finding #6: Reject unresolved external global / memory / table imports
    // -------------------------------------------------------------------------
    it("#6 rejects external global, memory, and table imports with explicit transpile_failed error", () => {
        const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
        const funcSec = section(3, [1, 0]);
        const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);
        const codeSec = section(10, [1, ...funcBody([], [0x41, 1])]);

        // External global import: env.g (kind=0x03, i32, immutable)
        const globalImpWasm = wasmModule([
            typeSec,
            section(2, [1, ...strBytes("env"), ...strBytes("g"), 0x03, 0x7f, 0x00]),
            funcSec,
            expSec,
            codeSec,
        ]);
        expect(() => transpileWasmToC(globalImpWasm)).toThrow(/unsupported external global import "env\.g"/);
        const globalRes = compileWasmToNativeBinary(globalImpWasm);
        expect(globalRes.ok).toBe(false);
        if (!globalRes.ok) {
            expect(globalRes.error).toBe("transpile_failed");
            expect(globalRes.message).toContain("env.g");
        }

        // External memory import: env.mem (kind=0x02, min 1)
        const memImpWasm = wasmModule([
            typeSec,
            section(2, [1, ...strBytes("env"), ...strBytes("mem"), 0x02, 0x00, 1]),
            funcSec,
            expSec,
            codeSec,
        ]);
        expect(() => transpileWasmToC(memImpWasm)).toThrow(/unsupported external memory import "env\.mem"/);
        const memRes = compileWasmToNativeBinary(memImpWasm);
        expect(memRes.ok).toBe(false);
        if (!memRes.ok) {
            expect(memRes.error).toBe("transpile_failed");
            expect(memRes.message).toContain("env.mem");
        }

        // External table import: env.tbl (kind=0x01, funcref, min 1)
        const tblImpWasm = wasmModule([
            typeSec,
            section(2, [1, ...strBytes("env"), ...strBytes("tbl"), 0x01, 0x70, 0x00, 1]),
            funcSec,
            expSec,
            codeSec,
        ]);
        expect(() => transpileWasmToC(tblImpWasm)).toThrow(/unsupported external table import "env\.tbl"/);
        const tblRes = compileWasmToNativeBinary(tblImpWasm);
        expect(tblRes.ok).toBe(false);
        if (!tblRes.ok) {
            expect(tblRes.error).toBe("transpile_failed");
            expect(tblRes.message).toContain("env.tbl");
        }
    });

    // -------------------------------------------------------------------------
    // Finding #7a: Complete WASM 1.0 SIMD 0xFD opcodes
    // -------------------------------------------------------------------------
    it("#7a matches V8 across WASM SIMD opcodes except unspecified arithmetic NaN signs with Clang -O3 -Wall -Werror", () => {
        // Build a module returning i64 FNV-1a/splitmix checksum of every SIMD result vector
        // (both 64-bit halves of each v128 result mixed into a 64-bit accumulator).
        // Type 0: () -> i64
        const typeSec = section(1, [1, 0x60, 0, 1, 0x7e]);
        const funcSec = section(3, [1, 0]);
        const memSec = section(5, [1, 0x00, 1]);
        const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);

        // Seed memory 0 with test bytes at offset 0:
        // [0..15]: [-128, -1, 0, 1, 127, 200, 255, 42, -50, 13, 100, -100, 7, 8, 9, 10]
        const memSeed = [128, 255, 0, 1, 127, 200, 255, 42, 206, 13, 100, 156, 7, 8, 9, 10];
        const dataSec = section(11, [1, 0, 0x41, 0, 0x0b, memSeed.length, ...memSeed]);

        // Locals: 0=i64 (acc), 1=v128 (tmp)
        const code: number[] = [];
        const emit = (...b: number[]) => code.push(...b);
        const simd = (sub: number) => emit(0xfd, ...uleb(sub));
        const vconst = (bytes: number[]) => {
            expect(bytes.length).toBe(16);
            simd(12);
            emit(...bytes);
        };
        // Mix top-of-stack v128 (both i64 lanes) into acc (local 0):
        //   acc = (acc * 1315423911 + lane0) ^ (lane1 * 2654435761)
        const mixV128 = () => {
            emit(0x21, 1); // local.set 1
            emit(0x20, 0, 0x42, ...sleb64(1315423911n), 0x7e); // acc * k1
            emit(0x20, 1); simd(29); emit(0); // i64x2.extract_lane 0
            emit(0x7c); // i64.add
            emit(0x20, 1); simd(29); emit(1); // i64x2.extract_lane 1
            emit(0x42, ...sleb64(2654435761n), 0x7e);
            emit(0x85); // i64.xor
            emit(0x21, 0); // local.set 0
        };
        const mixI32 = () => {
            emit(0xad); // i64.extend_i32_u
            emit(0x20, 0, 0x42, ...sleb64(1315423911n), 0x7e, 0x7c, 0x21, 0);
        };

        // Initialize acc = 0x123456789ABCDEFn
        emit(0x42, ...sleb64(0x123456789abcdef0n), 0x21, 0);

        // 1. Extending loads (1..6) & splat loads (7..10) & zero loads (92, 93)
        for (const op of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 92, 93]) {
            emit(0x41, 0);
            simd(op);
            emit(0x00, 0x00); // align=0, offset=0
            mixV128();
        }

        // 2. i8x16 ops: abs/neg (including -128!), popcnt, all_true, bitmask, narrow_i16x8_s/u,
        //    shl/shr_s/shr_u (with shift=11 to verify & 7 masking), add/sub/sat/min/max/avgr_u, shuffle, swizzle
        const v8a = [0x80, 0xff, 0x00, 0x01, 0x7f, 0xc8, 0x55, 0xaa, 0x10, 0x90, 0xfe, 0x02, 0x7e, 0x81, 0x33, 0xcc];
        const v8b = [0x80, 0x01, 0xff, 0x7f, 0x7f, 0x64, 0x33, 0x77, 0xf0, 0x70, 0x05, 0xfd, 0x80, 0x7f, 0x44, 0x99];
        const v16a = i16Bytes([-32768, -129, -128, -1, 0, 127, 128, 32767]);
        const v16b = i16Bytes([-32768, 1, -1, 255, 256, 32767, -16384, 16384]);

        for (const op of [96, 97, 98]) {
            vconst(v8a);
            simd(op);
            mixV128();
        }
        vconst(v8a); simd(99); mixI32(); // all_true (0 because lane 2 is 0)
        vconst(v8a); simd(100); mixI32(); // bitmask
        vconst(v16a); vconst(v16b); simd(101); mixV128(); // i8x16.narrow_i16x8_s
        vconst(v16a); vconst(v16b); simd(102); mixV128(); // i8x16.narrow_i16x8_u
        for (const op of [107, 108, 109]) {
            vconst(v8a);
            emit(0x41, ...sleb(11)); // 11 & 7 == 3
            simd(op);
            mixV128();
        }
        for (const op of [14, 110, 111, 112, 113, 114, 115, 118, 119, 120, 121, 123]) {
            vconst(v8a);
            vconst(v8b);
            simd(op);
            mixV128();
        }

        // 3. Pairwise extadd (124..127)
        for (const op of [124, 125]) {
            vconst(v8a);
            simd(op);
            mixV128();
        }
        for (const op of [126, 127]) {
            vconst(v16a);
            simd(op);
            mixV128();
        }

        // 4. i16x8 ops: abs/neg, q15mulr_sat_s (130), all_true/bitmask, narrow_i32x4_s/u (133, 134),
        //    extend_{low,high}_i8x16_{s,u} (135..138), shifts (shift=21 -> &15 = 5),
        //    add/add_sat_s/u/sub/sub_sat_s/u/mul/min/max/avgr_u (142..147, 149..153, 155),
        //    extmul_{low,high}_i8x16_{s,u} (156..159)
        const v32a = i32Bytes([-2147483648, -32769, 32768, 2147483647]);
        const v32b = i32Bytes([-1, 0, 65535, 65536]);

        vconst(v16a); simd(128); mixV128();
        vconst(v16a); simd(129); mixV128();
        vconst(v16a); vconst(v16b); simd(130); mixV128(); // q15mulr_sat_s (incl. -32768 * -32768 & -32768 * 1)
        vconst(v16a); simd(131); mixI32();
        vconst(v16a); simd(132); mixI32();
        vconst(v32a); vconst(v32b); simd(133); mixV128(); // narrow_i32x4_s
        vconst(v32a); vconst(v32b); simd(134); mixV128(); // narrow_i32x4_u
        for (const op of [135, 136, 137, 138]) {
            vconst(v8a);
            simd(op);
            mixV128();
        }
        for (const op of [139, 140, 141]) {
            vconst(v16a);
            emit(0x41, ...sleb(21)); // 21 & 15 == 5
            simd(op);
            mixV128();
        }
        for (const op of [142, 143, 144, 145, 146, 147, 149, 150, 151, 152, 153, 155]) {
            vconst(v16a);
            vconst(v16b);
            simd(op);
            mixV128();
        }
        for (const op of [156, 157, 158, 159]) {
            vconst(v8a);
            vconst(v8b);
            simd(op);
            mixV128();
        }

        // 5. i32x4 ops: abs/neg (INT32_MIN), all_true/bitmask, extend_{low,high}_i16x8_{s,u} (167..170),
        //    shifts (shift=37 -> &31 = 5), add/sub/mul/min/max, dot_i16x8_s (incl. INT16_MIN overflow wrap!),
        //    extmul_{low,high}_i16x8_{s,u} (188..191)
        vconst(v32a); simd(160); mixV128();
        vconst(v32a); simd(161); mixV128();
        vconst(v32a); simd(163); mixI32();
        vconst(v32a); simd(164); mixI32();
        for (const op of [167, 168, 169, 170]) {
            vconst(v16a);
            simd(op);
            mixV128();
        }
        for (const op of [171, 172, 173]) {
            vconst(v32a);
            emit(0x41, ...sleb(37)); // 37 & 31 == 5
            simd(op);
            mixV128();
        }
        for (const op of [174, 177, 181, 182, 183, 184, 185]) {
            vconst(v32a);
            vconst(v32b);
            simd(op);
            mixV128();
        }
        // dot_i16x8_s with INT16_MIN * INT16_MIN + INT16_MIN * INT16_MIN wrapping to 0x80000000
        const v16Min = i16Bytes([-32768, -32768, 32767, -32768, 100, -200, 300, 400]);
        vconst(v16Min); vconst(v16Min); simd(186); mixV128();
        for (const op of [188, 189, 190, 191]) {
            vconst(v16a);
            vconst(v16b);
            simd(op);
            mixV128();
        }

        // 6. i64x2 ops: abs/neg (INT64_MIN), all_true/bitmask, extend_{low,high}_i32x4_{s,u} (199..202),
        //    shifts (shift=71 -> &63 = 7), add/sub/mul, comparisons (214..219), extmul_{low,high}_i32x4_{s,u} (220..223)
        const v64a = i64Bytes([-9223372036854775808n, 1234567890123456789n]);
        const v64b = i64Bytes([-1n, -9223372036854775808n]);
        vconst(v64a); simd(192); mixV128();
        vconst(v64a); simd(193); mixV128();
        vconst(v64a); simd(195); mixI32();
        vconst(v64a); simd(196); mixI32();
        for (const op of [199, 200, 201, 202]) {
            vconst(v32a);
            simd(op);
            mixV128();
        }
        for (const op of [203, 204, 205]) {
            vconst(v64a);
            emit(0x41, ...sleb(71)); // 71 & 63 == 7
            simd(op);
            mixV128();
        }
        for (const op of [206, 209, 213, 214, 215, 216, 217, 218, 219]) {
            vconst(v64a);
            vconst(v64b);
            simd(op);
            mixV128();
        }
        for (const op of [220, 221, 222, 223]) {
            vconst(v32a);
            vconst(v32b);
            simd(op);
            mixV128();
        }

        // WebAssembly leaves arithmetic NaN signs unspecified. V8 on x86 and
        // ARM disagrees for 0/0 and min. Clear only the expected NaN sign bits
        // before hashing. Keep payloads, signed zeros and pmin/pmax exact.
        const clearNaNSigns = (laneBytes: 4 | 8, count: number) => {
            const mask = new Array<number>(16).fill(0xff);
            for (let i = 1; i <= count; i++) mask[i * laneBytes - 1] = 0x7f;
            vconst(mask);
            simd(78); // v128.and
        };

        // 7. f32x4 ops: ceil/floor/trunc/nearest, abs/neg/sqrt, add/sub/mul/div/min/max/pmin/pmax (incl. -0.0/+0.0 & NaN),
        //    comparisons (65..70), trunc_sat_f32x4_{s,u} (248, 249), convert_i32x4_{s,u} (250, 251), demote_f64x2_zero (94)
        const vf32a = f32Bytes([-0.0, 2.5, -3.5, 16.0]);
        const vf32b = f32Bytes([+0.0, -2.5, 4.25, 0.5]);
        const vf32NanA = f32Bytes([Number.NaN, 5.0, -0.0, +0.0]);
        const vf32NanB = f32Bytes([5.0, Number.NaN, +0.0, -0.0]);
        for (const op of [103, 104, 105, 106, 224, 225, 248, 249]) {
            vconst(vf32a);
            simd(op);
            mixV128();
        }
        vconst(f32Bytes([0.0, 4.0, 9.0, 16.0])); simd(227); mixV128(); // sqrt
        for (const op of [65, 66, 67, 68, 69, 70, 228, 229, 230, 231, 232, 233, 234, 235]) {
            vconst(vf32a);
            vconst(vf32b);
            simd(op);
            if (op === 231) clearNaNSigns(4, 1); // div: -0 / +0 in lane 0
            mixV128();
        }
        for (const op of [232, 233, 234, 235]) {
            vconst(vf32NanA);
            vconst(vf32NanB);
            simd(op);
            if (op === 232 || op === 233) clearNaNSigns(4, 2); // min/max
            mixV128();
        }
        vconst(v32a); simd(250); mixV128(); // convert_i32x4_s
        vconst(v32a); simd(251); mixV128(); // convert_i32x4_u

        // 8. f64x2 ops: ceil/floor/trunc/nearest, abs/neg/sqrt, add/sub/mul/div/min/max/pmin/pmax (incl. -0.0/+0.0 & NaN),
        //    comparisons (71..76), trunc_sat_f64x2_{s,u}_zero (252, 253), convert_low_i32x4_{s,u} (254, 255),
        //    demote_f64x2_zero (94), promote_low_f32x4 (95)
        const vf64a = f64Bytes([-0.0, 2.5]);
        const vf64b = f64Bytes([+0.0, -3.5]);
        const vf64NanA = f64Bytes([Number.NaN, 5.0]);
        const vf64NanB = f64Bytes([5.0, Number.NaN]);
        for (const op of [116, 117, 122, 148, 236, 237, 94, 252, 253]) {
            vconst(vf64a);
            simd(op);
            mixV128();
        }
        vconst(f64Bytes([0.0, 25.0])); simd(239); mixV128(); // sqrt
        for (const op of [71, 72, 73, 74, 75, 76, 240, 241, 242, 243, 244, 245, 246, 247]) {
            vconst(vf64a);
            vconst(vf64b);
            simd(op);
            if (op === 243) clearNaNSigns(8, 1); // div: -0 / +0 in lane 0
            mixV128();
        }
        for (const op of [244, 245, 246, 247]) {
            vconst(vf64NanA);
            vconst(vf64NanB);
            simd(op);
            if (op === 244 || op === 245) clearNaNSigns(8, 2); // min/max
            mixV128();
        }
        vconst(v32a); simd(254); mixV128(); // convert_low_i32x4_s
        vconst(v32a); simd(255); mixV128(); // convert_low_i32x4_u
        vconst(vf32a); simd(95); mixV128(); // promote_low_f32x4

        // 9. i8x16.shuffle (13) + load/store_lane (84..91)
        vconst(v8a);
        vconst(v8b);
        simd(13);
        emit(0, 16, 1, 17, 2, 18, 3, 19, 15, 31, 14, 30, 7, 23, 8, 24);
        mixV128();
        // load{8,16,32,64}_lane from mem[0] into v8a, store_lane to mem[64] and reload
        emit(0x41, 0); vconst(v8a); simd(84); emit(0x00, 0x00, 3); mixV128();
        emit(0x41, 0); vconst(v8a); simd(85); emit(0x00, 0x00, 2); mixV128();
        emit(0x41, 0); vconst(v8a); simd(86); emit(0x00, 0x00, 1); mixV128();
        emit(0x41, 0); vconst(v8a); simd(87); emit(0x00, 0x00, 0); mixV128();
        emit(0x41, ...sleb(64)); vconst(v8a); simd(88); emit(0x00, 0x00, 5);
        emit(0x41, ...sleb(66)); vconst(v16a); simd(89); emit(0x00, 0x00, 3);
        emit(0x41, ...sleb(68)); vconst(v32a); simd(90); emit(0x00, 0x00, 2);
        emit(0x41, ...sleb(72)); vconst(v64a); simd(91); emit(0x00, 0x00, 1);
        emit(0x41, ...sleb(64)); simd(0); emit(0x00, 0x00); mixV128();

        // Return final 64-bit checksum
        emit(0x20, 0);

        const codeSec = section(10, [1, ...funcBody([[1, 0x7e], [1, 0x7b]], code)]);
        const wasm = wasmModule([typeSec, funcSec, memSec, expSec, codeSec, dataSec]);

        // Run in V8 WebAssembly
        const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        const v8Checksum = (v8Inst.exports.main as () => bigint)();

        // Compile with strict Clang -O3 -Wall -Werror and run natively
        const nativeRes = compileStrictClangAndRun(wasm, { mainReturnMode: "print_stdout" });
        expect(nativeRes.exitCode).toBe(0);
        expect(nativeRes.stderr).toBe("");
        expect(BigInt(nativeRes.stdout.trim())).toBe(v8Checksum);

        // Also test integer comparison opcodes (35..64) bit-for-bit against V8
        const cmpCode: number[] = [0x42, ...sleb64(7n), 0x21, 0];
        const emitCmp = (...b: number[]) => cmpCode.push(...b);
        const mixCmp = () => {
            emitCmp(0x21, 1);
            emitCmp(0x20, 0, 0x42, ...sleb64(1315423911n), 0x7e);
            emitCmp(0x20, 1, 0xfd, ...uleb(29), 0, 0x7c);
            emitCmp(0x20, 1, 0xfd, ...uleb(29), 1, 0x85, 0x21, 0);
        };
        for (let op = 35; op <= 44; op++) {
            emitCmp(0xfd, 12, ...v8a, 0xfd, 12, ...v8b, 0xfd, ...uleb(op));
            mixCmp();
        }
        for (let op = 45; op <= 54; op++) {
            emitCmp(0xfd, 12, ...u16Bytes([0, 1, 32767, 32768, 65535, 10, 20, 30]));
            emitCmp(0xfd, 12, ...u16Bytes([0, 2, 32768, 32767, 65535, 20, 10, 30]));
            emitCmp(0xfd, ...uleb(op));
            mixCmp();
        }
        for (let op = 55; op <= 64; op++) {
            emitCmp(0xfd, 12, ...v32a, 0xfd, 12, ...v32b, 0xfd, ...uleb(op));
            mixCmp();
        }
        emitCmp(0x20, 0);
        const cmpWasm = wasmModule([
            typeSec,
            funcSec,
            expSec,
            section(10, [1, ...funcBody([[1, 0x7e], [1, 0x7b]], cmpCode)]),
        ]);
        const v8Cmp = (new WebAssembly.Instance(new WebAssembly.Module(cmpWasm)).exports.main as () => bigint)();
        const nativeCmp = compileStrictClangAndRun(cmpWasm, { mainReturnMode: "print_stdout" });
        expect(nativeCmp.exitCode).toBe(0);
        expect(BigInt(nativeCmp.stdout.trim())).toBe(v8Cmp);
    });

    // -------------------------------------------------------------------------
    // Finding #8: Passive element segments + table.init + elem.drop
    // -------------------------------------------------------------------------
    it("#8 supports passive element segments, table.init, elem.drop, and drops active/declarative segments", () => {
        // Type 0: () -> i32
        const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
        // Func 0: returns 42
        // Func 1 (passive_init_ok): table.init elem=0 tbl=0 dst=0 src=0 len=1; call_indirect 0 -> 42
        // Func 2 (drop_then_zero_ok): elem.drop 0; table.init elem=0 tbl=0 dst=0 src=0 len=0; i32.const 99
        // Func 3 (drop_then_trap): elem.drop 0; table.init elem=0 tbl=0 dst=0 src=0 len=1 -> trap!
        // Func 4 (active_init_trap): table.init elem=1 tbl=0 dst=0 src=0 len=1 -> trap (active dropped at init)!
        // Func 5 (decl_init_trap): table.init elem=2 tbl=0 dst=0 src=0 len=1 -> trap (declarative dropped at init)!
        const funcSec = section(3, [6, 0, 0, 0, 0, 0, 0]);
        const tableSec = section(4, [1, 0x70, 0x00, 4]);
        const expSec = section(7, [
            5,
            ...strBytes("passive_init_ok"), 0x00, 1,
            ...strBytes("drop_then_zero_ok"), 0x00, 2,
            ...strBytes("drop_then_trap"), 0x00, 3,
            ...strBytes("active_init_trap"), 0x00, 4,
            ...strBytes("decl_init_trap"), 0x00, 5,
        ]);
        // 3 element segments:
        //   seg 0: passive (flags=1, elemkind=0x00), [func 0]
        //   seg 1: active  (flags=0, offset=2), [func 0]
        //   seg 2: declarative (flags=3, elemkind=0x00), [func 0]
        const elemSec = section(9, [
            3,
            1, 0x00, 1, 0,
            0, 0x41, 2, 0x0b, 1, 0,
            3, 0x00, 1, 0,
        ]);
        const codeSec = section(10, [
            6,
            ...funcBody([], [0x41, ...sleb(42)]),
            ...funcBody([], [
                0x41, 0, 0x41, 0, 0x41, 1, 0xfc, 12, 0, 0, // table.init elem=0 tbl=0
                0x41, 0, 0x11, 0, 0,                       // call_indirect 0 -> 42
            ]),
            ...funcBody([], [
                0xfc, 13, 0,                               // elem.drop 0
                0x41, 0, 0x41, 0, 0x41, 0, 0xfc, 12, 0, 0, // table.init len=0 -> valid
                0x41, ...sleb(99),
            ]),
            ...funcBody([], [
                0xfc, 13, 0,                               // elem.drop 0
                0x41, 0, 0x41, 0, 0x41, 1, 0xfc, 12, 0, 0, // table.init len=1 -> trap!
                0x41, 0,
            ]),
            ...funcBody([], [
                0x41, 0, 0x41, 0, 0x41, 1, 0xfc, 12, 1, 0, // table.init active elem=1 -> trap!
                0x41, 0,
            ]),
            ...funcBody([], [
                0x41, 0, 0x41, 0, 0x41, 1, 0xfc, 12, 2, 0, // table.init declarative elem=2 -> trap!
                0x41, 0,
            ]),
        ]);
        const wasm = wasmModule([typeSec, funcSec, tableSec, expSec, elemSec, codeSec]);

        const v8Mod = new WebAssembly.Module(wasm);
        // Fresh V8 instances per test case because elem.drop mutates instance state
        expect((new WebAssembly.Instance(v8Mod).exports.passive_init_ok as () => number)()).toBe(42);
        expect((new WebAssembly.Instance(v8Mod).exports.drop_then_zero_ok as () => number)()).toBe(99);
        expect(() => (new WebAssembly.Instance(v8Mod).exports.drop_then_trap as () => number)()).toThrow(
            WebAssembly.RuntimeError,
        );
        expect(() => (new WebAssembly.Instance(v8Mod).exports.active_init_trap as () => number)()).toThrow(
            WebAssembly.RuntimeError,
        );
        expect(() => (new WebAssembly.Instance(v8Mod).exports.decl_init_trap as () => number)()).toThrow(
            WebAssembly.RuntimeError,
        );

        const nOk = compileStrictClangAndRun(wasm, {
            entryExport: "passive_init_ok",
            mainReturnMode: "print_stdout",
        });
        expect(nOk.exitCode).toBe(0);
        expect(Number(nOk.stdout.trim())).toBe(42);

        const nZero = compileStrictClangAndRun(wasm, {
            entryExport: "drop_then_zero_ok",
            mainReturnMode: "print_stdout",
        });
        expect(nZero.exitCode).toBe(0);
        expect(Number(nZero.stdout.trim())).toBe(99);

        for (const trapEntry of ["drop_then_trap", "active_init_trap", "decl_init_trap"]) {
            const nTrap = compileStrictClangAndRun(wasm, { entryExport: trapEntry });
            expect(nTrap.exitCode).not.toBe(0);
            expect(nTrap.stderr).toContain("wasm trap");
        }
    });

    // -------------------------------------------------------------------------
    // Finding #9: v128-local-only module (zero 0xFD instructions)
    // -------------------------------------------------------------------------
    it("#9 emits v128_t typedef and compiles cleanly when a function declares only a v128 local", () => {
        const typeSec = section(1, [1, 0x60, 0, 1, 0x7f]);
        const funcSec = section(3, [1, 0]);
        const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);
        // Local 0 is v128 (0x7b); body: local.get 0; drop; i32.const 19
        const codeSec = section(10, [
            1,
            ...funcBody([[1, 0x7b]], [0x20, 0, 0x1a, 0x41, ...sleb(19)]),
        ]);
        const wasm = wasmModule([typeSec, funcSec, expSec, codeSec]);

        const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
        expect((v8Inst.exports.main as () => number)()).toBe(19);

        const transpiled = transpileWasmToC(wasm);
        expect(transpiled.stats.usesSimd).toBe(true);
        expect(transpiled.cSource).toContain("v128_t");

        const native = compileStrictClangAndRun(wasm, { mainReturnMode: "print_stdout" });
        expect(native.exitCode).toBe(0);
        expect(Number(native.stdout.trim())).toBe(19);
    });

    // -------------------------------------------------------------------------
    // Finding #10: Multi-value main() entry export generates valid C11
    // -------------------------------------------------------------------------
    it("#10 compiles and executes multi-value main() -> (i32, i32) and (i32, i64, f64) cleanly under -Wall -Werror", () => {
        // Case 10a: main() -> (i32, i32) returning (17, 25)
        {
            const typeSec = section(1, [1, 0x60, 0, 2, 0x7f, 0x7f]);
            const funcSec = section(3, [1, 0]);
            const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);
            const codeSec = section(10, [
                1,
                ...funcBody([], [0x41, ...sleb(17), 0x41, ...sleb(25)]),
            ]);
            const wasm = wasmModule([typeSec, funcSec, expSec, codeSec]);

            const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
            expect((v8Inst.exports.main as () => number[])()).toEqual([17, 25]);

            // exit_code mode: unpacks r0 as exit code 17
            const nativeExit = compileStrictClangAndRun(wasm, { mainReturnMode: "exit_code" });
            expect(nativeExit.exitCode).toBe(17);
            expect(nativeExit.stderr).toBe("");

            // print_stdout mode: prints "17 25\n" and exits 0
            const nativePrint = compileStrictClangAndRun(wasm, { mainReturnMode: "print_stdout" });
            expect(nativePrint.exitCode).toBe(0);
            expect(nativePrint.stderr).toBe("");
            expect(nativePrint.stdout.trim()).toBe("17 25");
        }

        // Case 10b: main() -> (i32, i64, f64) returning (7, 9000000000n, 3.25)
        {
            const typeSec = section(1, [1, 0x60, 0, 3, 0x7f, 0x7e, 0x7c]);
            const funcSec = section(3, [1, 0]);
            const expSec = section(7, [1, ...strBytes("main"), 0x00, 0]);
            const codeSec = section(10, [
                1,
                ...funcBody([], [
                    0x41, ...sleb(7),
                    0x42, ...sleb64(9000000000n),
                    0x44, ...f64Bytes([3.25]),
                ]),
            ]);
            const wasm = wasmModule([typeSec, funcSec, expSec, codeSec]);

            const v8Inst = new WebAssembly.Instance(new WebAssembly.Module(wasm));
            expect((v8Inst.exports.main as () => unknown[])()).toEqual([7, 9000000000n, 3.25]);

            const nativePrint = compileStrictClangAndRun(wasm, { mainReturnMode: "print_stdout" });
            expect(nativePrint.exitCode).toBe(0);
            expect(nativePrint.stderr).toBe("");
            expect(nativePrint.stdout.trim()).toBe("7 9000000000 3.25");
        }
    });
});

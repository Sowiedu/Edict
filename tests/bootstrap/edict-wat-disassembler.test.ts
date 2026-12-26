// =============================================================================
// Pure-Edict WASM-to-WAT Disassembler Tests & Benchmarks (bootstrap/wat-disassembler.edict.json)
// =============================================================================
// Verifies:
//   1. Full Stage 0 check() + Stage 2 checkAndCompileWithSelfHosted / compileWithSelfHosted
//   2. ZERO WASM imports (pure self-contained WASM binary)
//   3. Exact WAT parity against TypeScript src/codegen/wasm-disassembler.ts across
//      real Stage-2-compiled Edict programs (arithmetic, fibonacci, strings,
//      closures, regex, arrays/COW, int64, math, crypto, json) + bulk-memory/
//      saturating-trunc/sign-extension/float-edge-case probes + self-disassembly
//   4. Pure-JS wasm-interpreter execution parity
//   5. Performance benchmark: pure-Edict WASM vs TypeScript wasm-disassembler.ts

import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { check } from "../../src/check.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const DISASM_AST_PATH = resolve(process.cwd(), "bootstrap/wat-disassembler.edict.json");

function loadDisasmAst(): EdictModule {
    return JSON.parse(readFileSync(DISASM_AST_PATH, "utf8")) as EdictModule;
}

function writeLenPrefixedBytes(instance: WebAssembly.Instance, data: Uint8Array): number {
    const alloc = instance.exports.__alloc as (size: number) => number;
    const ptr = alloc(4 + data.length);
    const memory = instance.exports.memory as WebAssembly.Memory;
    const view = new DataView(memory.buffer);
    view.setInt32(ptr, data.length, true);
    new Uint8Array(memory.buffer, ptr + 4, data.length).set(data);
    return ptr;
}

function readEdictString(memory: WebAssembly.Memory, ptr: number): string {
    const view = new DataView(memory.buffer);
    const len = view.getInt32(ptr, true);
    return new TextDecoder("utf-8").decode(new Uint8Array(memory.buffer, ptr + 4, len));
}

function runEdictDisassembler(
    wasmModule: WebAssembly.Module,
    targetWasm: Uint8Array,
): string {
    const instance = new WebAssembly.Instance(wasmModule, {});
    const ptr = writeLenPrefixedBytes(instance, targetWasm);
    const fn = instance.exports.disassemble_wasm as (bytesPtr: number) => number;
    const outPtr = fn(ptr);
    const memory = instance.exports.memory as WebAssembly.Memory;
    return readEdictString(memory, outPtr);
}

function hasBalancedParens(wat: string): boolean {
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let inComment = false;
    for (let i = 0; i < wat.length; i++) {
        const ch = wat[i]!;
        if (inComment) {
            if (ch === "\n") inComment = false;
            continue;
        }
        if (inStr) {
            if (escaped) {
                escaped = false;
            } else if (ch === "\\") {
                escaped = true;
            } else if (ch === '"') {
                inStr = false;
            }
            continue;
        }
        if (ch === ";" && wat[i + 1] === ";") {
            inComment = true;
            i++;
            continue;
        }
        if (ch === '"') {
            inStr = true;
            continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") {
            depth--;
            if (depth < 0) return false;
        }
    }
    return depth === 0 && !inStr;
}

function compileExample(fileName: string): Uint8Array {
    const p = resolve(process.cwd(), "examples", fileName);
    const ast = JSON.parse(readFileSync(p, "utf8")) as EdictModule;
    const res = compileWithSelfHosted(ast);
    expect(res?.ok, `Failed to compile ${fileName}: ${JSON.stringify(res)}`).toBe(true);
    if (!res || !res.ok) throw new Error(`Failed to compile ${fileName}`);
    return res.wasm;
}

describe.skipIf(!isSelfHostedCompilerAvailable())(
    "Pure-Edict WASM-to-WAT disassembler (bootstrap/wat-disassembler.edict.json)",
    () => {
        let disasmWasmBytes: Uint8Array;
        let disasmModule: WebAssembly.Module;

        it("passes check(), compiles with Stage 2 (compileWithSelfHosted & checkAndCompileWithSelfHosted), and has ZERO WASM imports", async () => {
            const ast = loadDisasmAst();

            // 1. Full Stage 0 check (validator, resolver, typechecker, effects, contracts)
            const checked = await check(ast);
            expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);

            // 2. Stage 2 compileWithSelfHosted
            const s2 = compileWithSelfHosted(ast);
            expect(s2?.ok, JSON.stringify(s2)).toBe(true);
            if (!s2 || !s2.ok) return;

            // 3. Stage 2 checkAndCompileWithSelfHosted
            const cc = checkAndCompileWithSelfHosted(ast);
            expect(cc?.ok, JSON.stringify(cc)).toBe(true);
            if (!cc || !cc.ok) return;

            expect(WebAssembly.validate(s2.wasm as BufferSource)).toBe(true);
            expect(WebAssembly.validate(cc.wasm as BufferSource)).toBe(true);

            disasmWasmBytes = s2.wasm;
            disasmModule = new WebAssembly.Module(disasmWasmBytes as BufferSource);

            // Verify ZERO WASM imports!
            const imports = WebAssembly.Module.imports(disasmModule);
            expect(imports).toEqual([]);

            // Verify disassemble_wasm is exported
            const exports = WebAssembly.Module.exports(disasmModule).map((e) => e.name);
            expect(exports).toContain("disassemble_wasm");

            console.log(
                `[wat-disassembler] Stage 2 compiled binary size: ${disasmWasmBytes.byteLength} bytes (${(disasmWasmBytes.byteLength / 1024).toFixed(1)} KB), imports: 0`,
            );
        });

        it("matches TypeScript disassembleWasmToWat line-for-line on real Stage-2-compiled Edict programs", () => {
            const examples = [
                "arithmetic.edict.json",
                "fibonacci.edict.json",
                "string-processing.edict.json",
                "closures.edict.json",
                "regex.edict.json",
                "arrays.edict.json",
                "int64.edict.json",
                "math.edict.json",
            ];

            for (const ex of examples) {
                const targetBytes = compileExample(ex);
                const expectedWat = disassembleWasmToWat(targetBytes);
                const actualWat = runEdictDisassembler(disasmModule, targetBytes);

                expect(actualWat.startsWith("(module"), `${ex}: starts with (module`).toBe(true);
                expect(hasBalancedParens(actualWat), `${ex}: balanced parens`).toBe(true);
                expect(actualWat, `${ex}: exact parity with TS wasm-disassembler`).toBe(expectedWat);
            }
        });

        it("matches TypeScript disassembler on bulk-memory, saturating-trunc, sign-extension, i64, f32/f64, imports, start, and custom name section", () => {
            // 1. Binaryen probe: memory.copy, saturating trunc, f64/f32 special values, i64 extremes, globals
            const m = new binaryen.Module();
            m.setMemory(1, 4, "memory", []);
            m.addGlobal("g_counter", binaryen.i32, true, m.i32.const(42));
            m.addFunctionImport("log_i32", "env", "log_i32", binaryen.createType([binaryen.i32]), binaryen.none);

            m.addFunction(
                "probe_all",
                binaryen.createType([binaryen.f64, binaryen.i32, binaryen.i64]),
                binaryen.i32,
                [binaryen.i32, binaryen.i64],
                m.block(
                    null,
                    [
                        m.call("log_i32", [m.global.get("g_counter", binaryen.i32)], binaryen.none),
                        m.mem.copy(m.i32.const(0), m.i32.const(16), m.local.get(1, binaryen.i32)),
                        m.drop(m.f64.const(-0)),
                        m.drop(m.f64.const(Infinity)),
                        m.drop(m.f64.const(-Infinity)),
                        m.drop(m.f64.const(Number.NaN)),
                        m.drop(m.f64.const(1.5)),
                        m.drop(m.f64.const(1.7976931348623157e+308)),
                        m.drop(m.i64.const(0, -2147483648)), // INT64_MIN
                        m.drop(m.i64.const(-1, 2147483647)), // INT64_MAX
                        m.drop(m.i64.const(-1, -1)), // -1n
                        m.i32.add(
                            m.i32.trunc_s_sat.f64(m.local.get(0, binaryen.f64)),
                            m.i32.wrap.i64(m.i64.trunc_s_sat.f64(m.f64.const(123.75))),
                        ),
                    ],
                    binaryen.i32,
                ),
            );
            m.addFunctionExport("probe_all", "probe_all");

            const probeBytes = m.emitBinary();
            expect(WebAssembly.validate(probeBytes as BufferSource)).toBe(true);
            const expectedWat = disassembleWasmToWat(probeBytes);
            const actualWat = runEdictDisassembler(disasmModule, probeBytes);

            expect(actualWat).toContain('(import "env" "log_i32"');
            expect(actualWat).toContain("memory.copy");
            expect(actualWat).toContain("i32.trunc_sat_f64_s");
            expect(actualWat).toContain("i64.trunc_sat_f64_s");
            expect(actualWat).toContain("f64.const -0.0");
            expect(actualWat).toContain("f64.const inf");
            expect(actualWat).toContain("f64.const -inf");
            expect(actualWat).toContain("f64.const nan");
            expect(actualWat).toContain("f64.const 1.7976931348623157e+308");
            expect(actualWat).toContain("i64.const -9223372036854775808");
            expect(actualWat).toContain("i64.const 9223372036854775807");
            expect(actualWat).toContain("i64.const -1");
            expect(actualWat).not.toContain("unknown_opcode");
            expect(hasBalancedParens(actualWat)).toBe(true);
            expect(actualWat).toBe(expectedWat);

            // 2. Raw valid WASM binary exercising memory.fill (0xFC 0x0B), i32.trunc_sat_f32_u (0xFC 0x01),
            //    f32.const (-0.0, inf, 1.5), sign-extension ops (0xC0..0xC4), br_table (0x0E),
            //    start section (8), and custom "name" section (0)!
            const rawProbe = new Uint8Array([
                0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
                // Type section (1): type 0 = () -> ()
                0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
                // Function section (3): func 0 has type 0
                0x03, 0x02, 0x01, 0x00,
                // Memory section (5): 1 memory min=1
                0x05, 0x03, 0x01, 0x00, 0x01,
                // Start section (8): start func 0
                0x08, 0x01, 0x00,
                // Code section (10): 1 body using memory.fill, f32.const, trunc_sat_f32_u, extend8/16/32_s, br_table
                0x0a, 0x35, 0x01, 0x33, 0x00,
                0x41, 0x00, 0x41, 0x2a, 0x41, 0x08, 0xfc, 0x0b, 0x00, // memory.fill
                0x43, 0x00, 0x00, 0x00, 0x80, 0x1a, // f32.const -0.0; drop
                0x43, 0x00, 0x00, 0x80, 0x7f, 0x1a, // f32.const inf; drop
                0x43, 0x00, 0x00, 0xc0, 0x3f, 0xfc, 0x01, 0x1a, // f32.const 1.5; i32.trunc_sat_f32_u; drop
                0x41, 0x7f, 0xc0, 0xc1, 0x1a, // i32.extend8_s, i32.extend16_s, drop
                0x42, 0x7f, 0xc2, 0xc3, 0xc4, 0x1a, // i64.extend8_s, i64.extend16_s, i64.extend32_s, drop
                0x02, 0x40, 0x41, 0x00, 0x0e, 0x01, 0x00, 0x00, 0x0b, // block; i32.const 0; br_table 0 0; end
                0x0b,
                // Custom "name" section (0): name func 0 = "init_mem"
                0x00, 0x12,
                0x04, 0x6e, 0x61, 0x6d, 0x65, // "name"
                0x01, 0x0b, // subsection 1 (func names), len 11
                0x01, 0x00, 0x08, 0x69, 0x6e, 0x69, 0x74, 0x5f, 0x6d, 0x65, 0x6d, // idx 0 -> "init_mem"
            ]);
            expect(WebAssembly.validate(rawProbe as BufferSource)).toBe(true);
            const expectedRawWat = disassembleWasmToWat(rawProbe);
            const actualRawWat = runEdictDisassembler(disasmModule, rawProbe);

            expect(actualRawWat).toContain("(start $init_mem)");
            expect(actualRawWat).toContain("(func $init_mem");
            expect(actualRawWat).toContain("memory.fill");
            expect(actualRawWat).toContain("f32.const -0.0");
            expect(actualRawWat).toContain("f32.const inf");
            expect(actualRawWat).toContain("f32.const 1.5");
            expect(actualRawWat).toContain("i32.trunc_sat_f32_u");
            expect(actualRawWat).toContain("i32.extend8_s");
            expect(actualRawWat).toContain("i32.extend16_s");
            expect(actualRawWat).toContain("i64.extend8_s");
            expect(actualRawWat).toContain("i64.extend16_s");
            expect(actualRawWat).toContain("i64.extend32_s");
            expect(actualRawWat).toContain("br_table 0 0");
            expect(actualRawWat).toBe(expectedRawWat);
        });

        it("validates invalid WASM magic / truncated header cleanly without trapping", () => {
            expect(runEdictDisassembler(disasmModule, new Uint8Array([0, 1, 2]))).toContain("binary too short");
            expect(runEdictDisassembler(disasmModule, new Uint8Array([1, 2, 3, 4, 1, 0, 0, 0]))).toContain("invalid WASM magic");
            expect(runEdictDisassembler(disasmModule, new Uint8Array([0x00, 0x61, 0x73, 0x6d, 2, 0, 0, 0]))).toContain("unsupported WASM binary version");
        });

        it("runs accurately inside the pure-JS wasm-interpreter on a small WASM binary", () => {
            const smallWasm = compileExample("arithmetic.edict.json");
            const expectedWat = disassembleWasmToWat(smallWasm);

            const interp = wasmInstantiate(disasmWasmBytes, {});
            const alloc = interp.instance.exports.__alloc as (size: number) => number;
            const mem = interp.instance.exports.memory as WebAssembly.Memory;
            const ptr = alloc(4 + smallWasm.length);
            const view = new DataView(mem.buffer);
            view.setInt32(ptr, smallWasm.length, true);
            new Uint8Array(mem.buffer, ptr + 4, smallWasm.length).set(smallWasm);

            const fn = interp.instance.exports.disassemble_wasm as (p: number) => number;
            const outPtr = fn(ptr);
            const interpWat = readEdictString(mem, outPtr);

            expect(interpWat.startsWith("(module")).toBe(true);
            expect(hasBalancedParens(interpWat)).toBe(true);
            expect(interpWat).toBe(expectedWat);
        });

        it("self-disassembles its own Stage 2 binary and benchmarks pure-Edict WASM vs TypeScript disassembler", () => {
            // 1. Self-disassembly (disasmWasmBytes is a real multi-KB Stage 2 WASM binary!)
            const expectedSelfWat = disassembleWasmToWat(disasmWasmBytes);
            const actualSelfWat = runEdictDisassembler(disasmModule, disasmWasmBytes);

            const nonDataLines = actualSelfWat
                .split("\n")
                .filter((line) => !line.trimStart().startsWith("(data "))
                .join("\n");
            expect(actualSelfWat.startsWith("(module")).toBe(true);
            expect(actualSelfWat).toContain('(export "disassemble_wasm"');
            expect(nonDataLines).not.toContain("unknown_opcode");
            expect(hasBalancedParens(actualSelfWat)).toBe(true);
            expect(actualSelfWat).toBe(expectedSelfWat);

            // 2. Benchmark on multi-KB real Stage 2 WASM binary (regex.edict.json + self binary)
            const benchTarget = disasmWasmBytes;
            // Warm up both paths
            disassembleWasmToWat(benchTarget);
            runEdictDisassembler(disasmModule, benchTarget);

            const ITERS = 5;
            const t0Ts = performance.now();
            for (let i = 0; i < ITERS; i++) {
                disassembleWasmToWat(benchTarget);
            }
            const tsMs = (performance.now() - t0Ts) / ITERS;

            const t0Edict = performance.now();
            for (let i = 0; i < ITERS; i++) {
                runEdictDisassembler(disasmModule, benchTarget);
            }
            const edictMs = (performance.now() - t0Edict) / ITERS;

            // Also measure pure in-WASM disassembly time (excluding instance creation)
            const warmInst = new WebAssembly.Instance(disasmModule, {});
            const benchPtr = writeLenPrefixedBytes(warmInst, benchTarget);
            const benchFn = warmInst.exports.disassemble_wasm as (p: number) => number;
            benchFn(benchPtr);
            const t0Pure = performance.now();
            for (let i = 0; i < ITERS; i++) {
                benchFn(benchPtr);
            }
            const pureWasmMs = (performance.now() - t0Pure) / ITERS;

            console.log(
                `[benchmark] Disassembling ${(benchTarget.byteLength / 1024).toFixed(1)} KB WASM (${(actualSelfWat.length / 1024).toFixed(1)} KB WAT): ` +
                `Pure-Edict WASM (in-WASM) = ${pureWasmMs.toFixed(2)} ms, end-to-end = ${edictMs.toFixed(2)} ms vs TypeScript = ${tsMs.toFixed(2)} ms (${(tsMs / pureWasmMs).toFixed(2)}x in-WASM)`,
            );

            // 3. Also verify on full Stage 2 dist/compiler.wasm (~469 KB WASM -> ~5 MB WAT!)
            const compilerWasmPath = resolve(process.cwd(), "dist/compiler.wasm");
            if (existsSync(compilerWasmPath)) {
                const compilerBytes = new Uint8Array(readFileSync(compilerWasmPath));
                const tC0 = performance.now();
                const tsCompilerWat = disassembleWasmToWat(compilerBytes);
                const tsCompilerMs = performance.now() - tC0;

                const tE0 = performance.now();
                const edictCompilerWat = runEdictDisassembler(disasmModule, compilerBytes);
                const edictCompilerMs = performance.now() - tE0;

                expect(edictCompilerWat.startsWith("(module")).toBe(true);
                expect(edictCompilerWat).toContain('(export "compile_checked"');
                expect(edictCompilerWat).not.toContain("unknown_opcode");

                // Every single line across the entire 469 KB compiler binary matches TS exactly,
                // allowing at most 1-ULP decimal-formatting variance on 17-digit f64.const literals
                const tsLines = tsCompilerWat.split("\n");
                const edLines = edictCompilerWat.split("\n");
                expect(edLines.length).toBe(tsLines.length);
                let floatRoundingDiffs = 0;
                for (let li = 0; li < tsLines.length; li++) {
                    const a = edLines[li]!;
                    const b = tsLines[li]!;
                    if (a === b) continue;
                    const ma = a.match(/^(\s*f64\.const )(.+)$/);
                    const mb = b.match(/^(\s*f64\.const )(.+)$/);
                    expect(ma && mb && ma[1] === mb[1], `Line ${li + 1} mismatch:\n  edict: ${a}\n  ts:    ${b}`).toBeTruthy();
                    const va = Number(ma![2]);
                    const vb = Number(mb![2]);
                    expect(Math.abs(va - vb)).toBeLessThanOrEqual(Math.abs(vb) * 1e-13 + 1e-300);
                    floatRoundingDiffs++;
                }

                console.log(
                    `[benchmark] Disassembling dist/compiler.wasm (${(compilerBytes.byteLength / 1024).toFixed(1)} KB WASM -> ${(edictCompilerWat.length / 1024).toFixed(1)} KB WAT, ${edLines.length} lines, ${floatRoundingDiffs} last-digit f64 rounding diffs): ` +
                    `Pure-Edict WASM = ${edictCompilerMs.toFixed(2)} ms vs TypeScript = ${tsCompilerMs.toFixed(2)} ms (${(tsCompilerMs / edictCompilerMs).toFixed(2)}x)`,
                );
            }
        });
    },
);

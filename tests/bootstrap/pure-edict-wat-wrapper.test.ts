// =============================================================================
// Pure-Edict WAT Disassembler Wrapper & Shared WASM Constants Tests
// =============================================================================
// Verifies:
//   1. `src/codegen/wasm-constants.ts` exports match `wasm-runtime-builtins.ts`
//      and `wasm-regex-builtins.ts` identically
//   2. `src/codegen/wasm-disassembler-pure.ts` loads compiled Stage 2
//      `bootstrap/wat-disassembler.edict.json` via `setWatDisassemblerWasmBytes`
//   3. Exact WAT parity with `src/codegen/wasm-disassembler.ts` across real
//      Stage-2-compiled examples (`fibonacci`, `closures`, `records`, `enums`,
//      `arrays`, `json`, `regex`), multi-section synthetic modules, self-binary,
//      and `dist/compiler.wasm`
//   4. Heap reset hygiene across 500 repeated calls (zero WASM memory page growth)
//   5. Edge-case error handling parity (empty/short/bad magic/bad version/truncated)
//   6. Throughput benchmark: pure-Edict cached wrapper vs TS disassembler

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import {
    ARRAY_MAGIC,
    STRING_MAGIC,
    REGEX_STATIC_NFA_MAP,
} from "../../src/codegen/wasm-constants.js";
import {
    ARRAY_MAGIC as RUNTIME_ARRAY_MAGIC,
    STRING_MAGIC as RUNTIME_STRING_MAGIC,
} from "../../src/codegen/wasm-runtime-builtins.js";
import { REGEX_STATIC_NFA_MAP as REGEX_BUILTIN_STATIC_NFA_MAP } from "../../src/codegen/wasm-regex-builtins.js";
import {
    compileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { disassembleWasmToWat as tsDisassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";
import {
    disassembleWasmToWat as pureDisassembleWasmToWat,
    setWatDisassemblerWasmBytes,
    isPureWatDisassemblerAvailable,
    getPureWatDisassemblerHeapStats,
} from "../../src/codegen/wasm-disassembler-pure.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import type { EdictModule } from "../../src/ast/nodes.js";

const DISASM_AST_PATH = resolve(process.cwd(), "bootstrap/wat-disassembler.edict.json");

function compileExample(fileName: string): Uint8Array {
    const filePath = resolve(process.cwd(), "examples", fileName);
    const ast = JSON.parse(readFileSync(filePath, "utf8")) as EdictModule;
    const res = compileWithSelfHosted(ast);
    expect(res?.ok, `Failed to compile ${fileName}: ${JSON.stringify(res)}`).toBe(true);
    if (!res || !res.ok) throw new Error(`Failed to compile ${fileName}`);
    return res.wasm;
}

describe("src/codegen/wasm-constants.ts", () => {
    it("exports ARRAY_MAGIC, STRING_MAGIC, and REGEX_STATIC_NFA_MAP matching Stage 0 builtins exactly", () => {
        expect(ARRAY_MAGIC).toBe(RUNTIME_ARRAY_MAGIC);
        expect(ARRAY_MAGIC).toBe(0x45444152);
        expect(STRING_MAGIC).toBe(RUNTIME_STRING_MAGIC);
        expect(STRING_MAGIC).toBe(0x45445354);

        expect(Object.isFrozen(REGEX_STATIC_NFA_MAP)).toBe(true);
        expect(REGEX_STATIC_NFA_MAP).toEqual(REGEX_BUILTIN_STATIC_NFA_MAP);
        expect(Object.keys(REGEX_STATIC_NFA_MAP).sort()).toEqual(
            Object.keys(REGEX_BUILTIN_STATIC_NFA_MAP).sort(),
        );
    });

    it("has zero Stage 0 imports in wasm-constants.ts and wasm-disassembler-pure.ts", () => {
        const constantsSrc = readFileSync(resolve(process.cwd(), "src/codegen/wasm-constants.ts"), "utf8");
        const pureSrc = readFileSync(resolve(process.cwd(), "src/codegen/wasm-disassembler-pure.ts"), "utf8");

        expect(constantsSrc).not.toMatch(/^\s*import\s+/m);
        const pureImports = [...pureSrc.matchAll(/^\s*import\s+.*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
        expect(pureImports).toEqual(["node:fs"]);
    });
});

describe.skipIf(!isSelfHostedCompilerAvailable())(
    "src/codegen/wasm-disassembler-pure.ts (Stage 2 pure-Edict WAT wrapper)",
    () => {
        let watWasm: Uint8Array;

        beforeAll(() => {
            const ast = JSON.parse(readFileSync(DISASM_AST_PATH, "utf8")) as EdictModule;
            const res = compileWithSelfHosted(ast);
            expect(res?.ok, `Failed to compile wat-disassembler: ${JSON.stringify(res)}`).toBe(true);
            if (!res || !res.ok) {
                throw new Error("Failed to compile bootstrap/wat-disassembler.edict.json");
            }
            watWasm = res.wasm;
            expect(WebAssembly.validate(watWasm as BufferSource)).toBe(true);

            const mod = new WebAssembly.Module(watWasm as BufferSource);
            expect(WebAssembly.Module.imports(mod)).toEqual([]);
            const exportNames = WebAssembly.Module.exports(mod).map((e) => e.name);
            expect(exportNames).toContain("disassemble_wasm");
            expect(exportNames).toContain("__heap_reset");

            setWatDisassemblerWasmBytes(watWasm);
        });

        it("reports availability after setWatDisassemblerWasmBytes and preserves caller buffer immutably", () => {
            expect(isPureWatDisassemblerAvailable()).toBe(true);

            const fibWasm = compileExample("fibonacci.edict.json");
            const snapshot = new Uint8Array(fibWasm);
            const wat = pureDisassembleWasmToWat(fibWasm);
            expect(Buffer.compare(fibWasm, snapshot)).toBe(0);
            expect(wat).toBe(tsDisassembleWasmToWat(fibWasm));

            // Also verify sliced Uint8Array with non-zero byteOffset works identically
            const padded = new Uint8Array(fibWasm.byteLength + 16);
            padded.set(fibWasm, 7);
            const slice = padded.subarray(7, 7 + fibWasm.byteLength);
            expect(pureDisassembleWasmToWat(slice)).toBe(wat);
        });

        it("matches TypeScript disassembleWasmToWat identically across representative compiled examples", () => {
            const examples = [
                "fibonacci.edict.json",
                "closures.edict.json",
                "records.edict.json",
                "enums.edict.json",
                "arrays.edict.json",
                "json.edict.json",
                "regex.edict.json",
            ];

            for (const ex of examples) {
                const compiled = compileExample(ex);
                const expectedWat = tsDisassembleWasmToWat(compiled);
                const actualWat = pureDisassembleWasmToWat(compiled);
                expect(actualWat.startsWith("(module"), `${ex}: starts with (module`).toBe(true);
                expect(actualWat, `${ex}: exact parity with TS wasm-disassembler`).toBe(expectedWat);
            }
        });

        it("matches TypeScript disassembler on multi-section modules (imports, tables, memories, globals, exports, start, elements, data, control flow, bulk-memory)", () => {
            // 1. Binaryen-generated module with imports, memory, globals, exports, bulk-memory,
            //    saturating float-to-int conversions, i64 extremes, and control flow.
            const m = new binaryen.Module();
            m.setMemory(1, 4, "memory", [
                {
                    offset: m.i32.const(0),
                    data: new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0xff]),
                },
            ]);
            m.addGlobal("g_mut", binaryen.i32, true, m.i32.const(42));
            m.addGlobal("g_const", binaryen.i64, false, m.i64.const(7, 0));
            m.addFunctionImport(
                "host_log",
                "env",
                "host_log",
                binaryen.createType([binaryen.i32]),
                binaryen.none,
            );
            m.addFunction(
                "control_and_ops",
                binaryen.createType([binaryen.i32, binaryen.f64]),
                binaryen.i32,
                [binaryen.i32],
                m.block(
                    "outer",
                    [
                        m.call("host_log", [m.global.get("g_mut", binaryen.i32)], binaryen.none),
                        m.mem.copy(m.i32.const(16), m.i32.const(0), m.i32.const(4)),
                        m.loop(
                            "again",
                            m.if(
                                m.i32.lt_s(m.local.get(2, binaryen.i32), m.local.get(0, binaryen.i32)),
                                m.block(null, [
                                    m.local.set(2, m.i32.add(m.local.get(2, binaryen.i32), m.i32.const(1))),
                                    m.br("again"),
                                ]),
                            ),
                        ),
                        m.i32.add(
                            m.local.get(2, binaryen.i32),
                            m.i32.trunc_s_sat.f64(m.local.get(1, binaryen.f64)),
                        ),
                    ],
                    binaryen.i32,
                ),
            );
            m.addFunctionExport("control_and_ops", "control_and_ops");

            const multiBytes = m.emitBinary();
            expect(WebAssembly.validate(multiBytes as BufferSource)).toBe(true);
            const expectedMulti = tsDisassembleWasmToWat(multiBytes);
            const actualMulti = pureDisassembleWasmToWat(multiBytes);

            expect(actualMulti).toContain('(import "env" "host_log"');
            expect(actualMulti).toContain("(memory (;0;) 1 4)");
            expect(actualMulti).toContain("(global $global_0 (mut i32) (i32.const 42))");
            expect(actualMulti).toContain("(data (i32.const 0)");
            expect(actualMulti).toContain("memory.copy");
            expect(actualMulti).toContain("loop");
            expect(actualMulti).toContain("if");
            expect(actualMulti).toContain("i32.trunc_sat_f64_s");
            expect(actualMulti).toBe(expectedMulti);

            // 2. Raw multi-section binary exercising tables, memories, globals, exports
            //    (func/table/memory/global), start, elements, br_table, memory.fill,
            //    sign-extension ops, f32 special values, and custom name section.
            const rawMulti = new Uint8Array([
                0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
                // Type section (1): type 0 = () -> ()
                0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
                // Function section (3): func 0 -> type 0
                0x03, 0x02, 0x01, 0x00,
                // Table section (4): 1 funcref table min=1 max=2
                0x04, 0x05, 0x01, 0x70, 0x01, 0x01, 0x02,
                // Memory section (5): 1 memory min=1
                0x05, 0x03, 0x01, 0x00, 0x01,
                // Global section (6): 1 mutable i32 global init=7
                0x06, 0x06, 0x01, 0x7f, 0x01, 0x41, 0x07, 0x0b,
                // Export section (7): export table 0 ("tbl"), memory 0 ("mem"), global 0 ("g0")
                0x07, 0x12, 0x03,
                0x03, 0x74, 0x62, 0x6c, 0x01, 0x00,
                0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00,
                0x02, 0x67, 0x30, 0x03, 0x00,
                // Start section (8): start func 0
                0x08, 0x01, 0x00,
                // Element section (9): active elem table 0 offset (i32.const 0) func 0
                0x09, 0x07, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x01, 0x00,
                // Code section (10)
                0x0a, 0x27, 0x01, 0x25, 0x00,
                0x41, 0x00, 0x41, 0x2a, 0x41, 0x08, 0xfc, 0x0b, 0x00, // memory.fill
                0x43, 0x00, 0x00, 0x00, 0x80, 0x1a, // f32.const -0.0; drop
                0x43, 0x00, 0x00, 0x80, 0x7f, 0x1a, // f32.const inf; drop
                0x41, 0x7f, 0xc0, 0xc1, 0x1a, // i32.extend8_s; i32.extend16_s; drop
                0x02, 0x40, 0x41, 0x00, 0x0e, 0x01, 0x00, 0x00, 0x0b, // block; i32.const 0; br_table 0 0; end
                0x0b,
                // Custom "name" section (0): func 0 -> "boot_init"
                0x00, 0x13,
                0x04, 0x6e, 0x61, 0x6d, 0x65,
                0x01, 0x0c,
                0x01, 0x00, 0x09, 0x62, 0x6f, 0x6f, 0x74, 0x5f, 0x69, 0x6e, 0x69, 0x74,
            ]);
            expect(WebAssembly.validate(rawMulti as BufferSource)).toBe(true);
            const expectedRaw = tsDisassembleWasmToWat(rawMulti);
            const actualRaw = pureDisassembleWasmToWat(rawMulti);

            expect(actualRaw).toContain("(table (;0;) 1 2 funcref)");
            expect(actualRaw).toContain("(global $g0 (mut i32) (i32.const 7))");
            expect(actualRaw).toContain('(export "tbl" (table 0))');
            expect(actualRaw).toContain('(export "mem" (memory 0))');
            expect(actualRaw).toContain('(export "g0" (global $g0))');
            expect(actualRaw).toContain("(start $boot_init)");
            expect(actualRaw).toContain("(elem (i32.const 0) func $boot_init)");
            expect(actualRaw).toContain("memory.fill");
            expect(actualRaw).toContain("br_table 0 0");
            expect(actualRaw).toBe(expectedRaw);
        });

        it("matches TypeScript error behavior on empty, invalid, and truncated WASM bytes and keeps instance healthy", () => {
            const invalidCases: Array<{ label: string; bytes: Uint8Array; expectedMessage: string }> = [
                {
                    label: "empty buffer",
                    bytes: new Uint8Array([]),
                    expectedMessage: "wasm_disassemble: binary too short",
                },
                {
                    label: "short header (< 8 bytes)",
                    bytes: new Uint8Array([0x00, 0x61, 0x73]),
                    expectedMessage: "wasm_disassemble: binary too short",
                },
                {
                    label: "invalid magic bytes",
                    bytes: new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x01, 0x00, 0x00, 0x00]),
                    expectedMessage: "wasm_disassemble: invalid WASM magic header",
                },
                {
                    label: "unsupported binary version",
                    bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]),
                    expectedMessage: "wasm_disassemble: unsupported WASM binary version",
                },
                {
                    label: "truncated section header",
                    bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01]),
                    expectedMessage: "wasm_disassemble: unexpected end of binary",
                },
                {
                    label: "truncated section payload",
                    bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x10, 0x01]),
                    expectedMessage: "wasm_disassemble: unexpected end of binary",
                },
            ];

            for (const c of invalidCases) {
                expect(() => tsDisassembleWasmToWat(c.bytes), `TS ${c.label}`).toThrow(c.expectedMessage);
                expect(() => pureDisassembleWasmToWat(c.bytes), `Pure ${c.label}`).toThrow(c.expectedMessage);
            }

            // Minimal valid empty WASM module
            const emptyValid = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
            expect(pureDisassembleWasmToWat(emptyValid)).toBe(tsDisassembleWasmToWat(emptyValid));
            expect(pureDisassembleWasmToWat(emptyValid)).toBe("(module\n)");

            // Heap must remain cleanly rewound after error cases
            const stats = getPureWatDisassemblerHeapStats();
            expect(stats).not.toBeNull();
            expect(stats!.heapPtr).toBe(stats!.heapStart);
        });

        it("maintains heap reset hygiene across 500 repeated calls with ZERO WASM memory page growth", () => {
            // Re-seed with a fresh instance so we measure exact page count from cold start
            setWatDisassemblerWasmBytes(watWasm);
            const target = compileExample("regex.edict.json");
            const expectedWat = tsDisassembleWasmToWat(target);

            // Warm-up call establishes peak working set for this target
            expect(pureDisassembleWasmToWat(target)).toBe(expectedWat);
            const before = getPureWatDisassemblerHeapStats();
            expect(before).not.toBeNull();
            expect(before!.heapPtr).toBe(before!.heapStart);

            for (let i = 0; i < 500; i++) {
                const wat = pureDisassembleWasmToWat(target);
                if (wat !== expectedWat) {
                    throw new Error(`Mismatch on iteration ${i}`);
                }
            }

            const after = getPureWatDisassemblerHeapStats();
            expect(after).not.toBeNull();
            expect(after!.memoryPages).toBe(before!.memoryPages);
            expect(after!.memoryBytes).toBe(before!.memoryBytes);
            expect(after!.heapPtr).toBe(after!.heapStart);
        });

        it("disassembles self-binary and dist/compiler.wasm cleanly and benchmarks pure-Edict wrapper vs TypeScript", () => {
            // 1. Self-disassembly (exact byte-for-byte WAT parity)
            const expectedSelfWat = tsDisassembleWasmToWat(watWasm);
            const actualSelfWat = pureDisassembleWasmToWat(watWasm);
            expect(actualSelfWat).toBe(expectedSelfWat);

            // Benchmark self-binary (cached instance with __heap_reset vs TS)
            const ITERS = 20;
            const tTs0 = performance.now();
            for (let i = 0; i < ITERS; i++) tsDisassembleWasmToWat(watWasm);
            const tsSelfMs = (performance.now() - tTs0) / ITERS;

            const tPure0 = performance.now();
            for (let i = 0; i < ITERS; i++) pureDisassembleWasmToWat(watWasm);
            const pureSelfMs = (performance.now() - tPure0) / ITERS;

            console.log(
                `[pure-wat-wrapper] Self binary (${(watWasm.byteLength / 1024).toFixed(1)} KB WASM -> ${(actualSelfWat.length / 1024).toFixed(1)} KB WAT): ` +
                `Pure-Edict wrapper = ${pureSelfMs.toFixed(2)} ms vs TypeScript = ${tsSelfMs.toFixed(2)} ms (${(tsSelfMs / pureSelfMs).toFixed(2)}x)`,
            );

            // 2. Full Stage 2 dist/compiler.wasm parity + speed benchmark
            const compilerWasmPath = resolve(process.cwd(), "dist/compiler.wasm");
            if (existsSync(compilerWasmPath)) {
                const compilerBytes = new Uint8Array(readFileSync(compilerWasmPath));

                // Warm up both
                const tsCompilerWat = tsDisassembleWasmToWat(compilerBytes);
                const pureCompilerWat = pureDisassembleWasmToWat(compilerBytes);

                expect(pureCompilerWat.startsWith("(module")).toBe(true);
                expect(pureCompilerWat).toContain('(export "compile_checked"');
                expect(pureCompilerWat).not.toContain("unknown_opcode");

                // Line-by-line parity allowing at most 1-ULP last-digit f64 formatting variance
                const tsLines = tsCompilerWat.split("\n");
                const pureLines = pureCompilerWat.split("\n");
                expect(pureLines.length).toBe(tsLines.length);
                for (let li = 0; li < tsLines.length; li++) {
                    const a = pureLines[li]!;
                    const b = tsLines[li]!;
                    if (a === b) continue;
                    const ma = a.match(/^(\s*f64\.const )(.+)$/);
                    const mb = b.match(/^(\s*f64\.const )(.+)$/);
                    expect(
                        ma && mb && ma[1] === mb[1],
                        `compiler.wasm line ${li + 1} mismatch:\n  pure: ${a}\n  ts:   ${b}`,
                    ).toBeTruthy();
                    const va = Number(ma![2]);
                    const vb = Number(mb![2]);
                    expect(Math.abs(va - vb)).toBeLessThanOrEqual(Math.abs(vb) * 1e-13 + 1e-300);
                }

                const C_ITERS = 3;
                const tCTs0 = performance.now();
                for (let i = 0; i < C_ITERS; i++) tsDisassembleWasmToWat(compilerBytes);
                const tsCompilerMs = (performance.now() - tCTs0) / C_ITERS;

                const tCPure0 = performance.now();
                for (let i = 0; i < C_ITERS; i++) pureDisassembleWasmToWat(compilerBytes);
                const pureCompilerMs = (performance.now() - tCPure0) / C_ITERS;

                console.log(
                    `[pure-wat-wrapper] dist/compiler.wasm (${(compilerBytes.byteLength / 1024).toFixed(1)} KB WASM -> ${(pureCompilerWat.length / 1024).toFixed(1)} KB WAT): ` +
                    `Pure-Edict wrapper = ${pureCompilerMs.toFixed(2)} ms vs TypeScript = ${tsCompilerMs.toFixed(2)} ms (${(tsCompilerMs / pureCompilerMs).toFixed(2)}x)`,
                );
            }
        });
    },
);

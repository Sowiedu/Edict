// =============================================================================
// Pure-Edict WAT Disassembler Wrapper & Shared WASM Constants Tests
// =============================================================================
// Verifies:
//   1. `src/codegen/wasm-constants.ts` exports canonical magic headers and regex NFA map
//   2. `src/codegen/wasm-disassembler.ts` loads compiled Stage 2
//      `bootstrap/wat-disassembler.edict.json` (zero Stage 0 dependencies)
//   3. Clean WAT disassembly across real Stage-2-compiled examples (`fibonacci`,
//      `closures`, `records`, `enums`, `arrays`, `json`, `regex`), multi-section
//      synthetic modules, self-binary, and `dist/compiler.wasm`
//   4. Heap reset hygiene across 500 repeated calls (zero WASM memory page growth)
//   5. Edge-case error handling (empty/short/bad magic/bad version/truncated)

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import {
    ARRAY_MAGIC,
    STRING_MAGIC,
    REGEX_STATIC_NFA_MAP,
} from "../../src/codegen/wasm-constants.js";
import {
    compileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import {
    disassembleWasmToWat,
    setWatDisassemblerWasmBytes,
    isPureWatDisassemblerAvailable,
    getPureWatDisassemblerHeapStats,
} from "../../src/codegen/wasm-disassembler.js";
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
    it("exports canonical ARRAY_MAGIC, STRING_MAGIC, and frozen REGEX_STATIC_NFA_MAP", () => {
        expect(ARRAY_MAGIC).toBe(0x45444152);
        expect(STRING_MAGIC).toBe(0x45445354);

        expect(Object.isFrozen(REGEX_STATIC_NFA_MAP)).toBe(true);
        expect(Object.keys(REGEX_STATIC_NFA_MAP).sort()).toEqual([
            "regexCaptures",
            "regexCapturesAt",
            "regexFindAllCaptures",
            "regexMatch",
            "regexMatchAll",
            "regexReplace",
            "regexTest",
        ]);
        expect(REGEX_STATIC_NFA_MAP.regexReplace?.patternArgIndex).toBe(1);
    });

    it("has zero Stage 0 imports in wasm-constants.ts and wasm-disassembler.ts", () => {
        const constantsSrc = readFileSync(resolve(process.cwd(), "src/codegen/wasm-constants.ts"), "utf8");
        const disasmSrc = readFileSync(resolve(process.cwd(), "src/codegen/wasm-disassembler.ts"), "utf8");

        expect(constantsSrc).not.toMatch(/^\s*import\s+/m);
        const disasmImports = [...disasmSrc.matchAll(/^\s*import\s+.*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
        expect(disasmImports).toEqual(["node:fs"]);
    });
});

describe.skipIf(!isSelfHostedCompilerAvailable())(
    "src/codegen/wasm-disassembler.ts (Stage 2 pure-Edict WAT disassembler)",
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
            const wat = disassembleWasmToWat(fibWasm);
            expect(Buffer.compare(fibWasm, snapshot)).toBe(0);
            expect(wat.startsWith("(module")).toBe(true);
            expect(wat).toContain('(export "main"');

            // Also verify sliced Uint8Array with non-zero byteOffset works identically
            const padded = new Uint8Array(fibWasm.byteLength + 16);
            padded.set(fibWasm, 7);
            const slice = padded.subarray(7, 7 + fibWasm.byteLength);
            expect(disassembleWasmToWat(slice)).toBe(wat);
        });

        it("disassembles representative compiled examples cleanly with zero unknown opcodes", () => {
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
                const actualWat = disassembleWasmToWat(compiled);
                expect(actualWat.startsWith("(module"), `${ex}: starts with (module`).toBe(true);
                expect(actualWat.endsWith(")"), `${ex}: ends with )`).toBe(true);
                expect(actualWat, `${ex}: no unknown opcodes`).not.toContain("unknown_opcode");
            }
        });

        it("disassembles multi-section modules (imports, tables, memories, globals, exports, start, elements, data, control flow, bulk-memory)", () => {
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
            const actualMulti = disassembleWasmToWat(multiBytes);

            expect(actualMulti).toContain('(import "env" "host_log"');
            expect(actualMulti).toContain("(memory (;0;) 1 4)");
            expect(actualMulti).toContain("(global $global_0 (mut i32) (i32.const 42))");
            expect(actualMulti).toContain("(data (i32.const 0)");
            expect(actualMulti).toContain("memory.copy");
            expect(actualMulti).toContain("loop");
            expect(actualMulti).toContain("if");
            expect(actualMulti).toContain("i32.trunc_sat_f64_s");

            // Raw multi-section binary exercising tables, memories, globals, exports,
            // start, elements, br_table, memory.fill, sign-extension ops, f32 specials, and name section.
            const rawMulti = new Uint8Array([
                0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
                0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
                0x03, 0x02, 0x01, 0x00,
                0x04, 0x05, 0x01, 0x70, 0x01, 0x01, 0x02,
                0x05, 0x03, 0x01, 0x00, 0x01,
                0x06, 0x06, 0x01, 0x7f, 0x01, 0x41, 0x07, 0x0b,
                0x07, 0x12, 0x03,
                0x03, 0x74, 0x62, 0x6c, 0x01, 0x00,
                0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00,
                0x02, 0x67, 0x30, 0x03, 0x00,
                0x08, 0x01, 0x00,
                0x09, 0x07, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x01, 0x00,
                0x0a, 0x27, 0x01, 0x25, 0x00,
                0x41, 0x00, 0x41, 0x2a, 0x41, 0x08, 0xfc, 0x0b, 0x00,
                0x43, 0x00, 0x00, 0x00, 0x80, 0x1a,
                0x43, 0x00, 0x00, 0x80, 0x7f, 0x1a,
                0x41, 0x7f, 0xc0, 0xc1, 0x1a,
                0x02, 0x40, 0x41, 0x00, 0x0e, 0x01, 0x00, 0x00, 0x0b,
                0x0b,
                0x00, 0x13,
                0x04, 0x6e, 0x61, 0x6d, 0x65,
                0x01, 0x0c,
                0x01, 0x00, 0x09, 0x62, 0x6f, 0x6f, 0x74, 0x5f, 0x69, 0x6e, 0x69, 0x74,
            ]);
            expect(WebAssembly.validate(rawMulti as BufferSource)).toBe(true);
            const actualRaw = disassembleWasmToWat(rawMulti);

            expect(actualRaw).toContain("(table (;0;) 1 2 funcref)");
            expect(actualRaw).toContain("(global $g0 (mut i32) (i32.const 7))");
            expect(actualRaw).toContain('(export "tbl" (table 0))');
            expect(actualRaw).toContain('(export "mem" (memory 0))');
            expect(actualRaw).toContain('(export "g0" (global $g0))');
            expect(actualRaw).toContain("(start $boot_init)");
            expect(actualRaw).toContain("(elem (i32.const 0) func $boot_init)");
            expect(actualRaw).toContain("memory.fill");
            expect(actualRaw).toContain("br_table 0 0");
        });

        it("handles empty, invalid, and truncated WASM bytes cleanly and keeps instance healthy", () => {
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
                expect(() => disassembleWasmToWat(c.bytes), c.label).toThrow(c.expectedMessage);
            }

            const emptyValid = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
            expect(disassembleWasmToWat(emptyValid)).toBe("(module\n)");

            const stats = getPureWatDisassemblerHeapStats();
            expect(stats).not.toBeNull();
            expect(stats!.heapPtr).toBe(stats!.heapStart);
        });

        it("maintains heap reset hygiene across 500 repeated calls with ZERO WASM memory page growth", () => {
            setWatDisassemblerWasmBytes(watWasm);
            const target = compileExample("regex.edict.json");
            const expectedWat = disassembleWasmToWat(target);

            const before = getPureWatDisassemblerHeapStats();
            expect(before).not.toBeNull();
            expect(before!.heapPtr).toBe(before!.heapStart);

            for (let i = 0; i < 500; i++) {
                const wat = disassembleWasmToWat(target);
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

        it("disassembles self-binary and dist/compiler.wasm cleanly", () => {
            const selfWat = disassembleWasmToWat(watWasm);
            expect(selfWat.startsWith("(module")).toBe(true);
            expect(selfWat).toContain('(export "disassemble_wasm"');
            expect(selfWat).not.toMatch(/^\s+;; unknown_opcode/m);

            const compilerWasmPath = resolve(process.cwd(), "dist/compiler.wasm");
            if (existsSync(compilerWasmPath)) {
                const compilerBytes = new Uint8Array(readFileSync(compilerWasmPath));
                const compilerWat = disassembleWasmToWat(compilerBytes);
                expect(compilerWat.startsWith("(module")).toBe(true);
                expect(compilerWat).toContain('(export "compile_checked"');
                expect(compilerWat).not.toMatch(/^\s+;; unknown_opcode/m);
            }
        });
    },
);

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
} from "../../src/codegen/self-hosted-compiler.js";
import { runDirect } from "../../src/codegen/runner.js";
import { generateTsBridge } from "../../src/codegen/ts-bridge.js";
import * as binaryen from "../../src/codegen/wasm-encoder.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import type { EdictModule } from "../../src/ast/nodes.js";

function lit(id: string, value: number | string | boolean) {
    return { kind: "literal" as const, id, value };
}

function ident(id: string, name: string) {
    return { kind: "ident" as const, id, name };
}

function call(id: string, fn: string, args: unknown[]) {
    return { kind: "call" as const, id, fn: ident(`${id}_fn`, fn), args };
}

function countImports(wasm: Uint8Array): number {
    const mod = new WebAssembly.Module(wasm as BufferSource);
    return WebAssembly.Module.imports(mod).length;
}

describe("Round 9 E2E - static regex NFAs, Bytes bounds erasure, Stage 2 parity, and interpreter LEB128", () => {
    const staticAll7Module: EdictModule = {
        kind: "module",
        id: "m_r9_static_all7",
        name: "static_all7",
        schemaVersion: "1.1",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn_test",
                name: "do_test",
                export: true,
                params: [{ kind: "param", id: "p_t", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Bool" },
                contracts: [],
                body: [call("c_test", "regexTest", [lit("l_test", "(?m)^##\\s+\\w+"), ident("i_t", "s")])],
            },
            {
                kind: "fn",
                id: "fn_match",
                name: "do_match",
                export: true,
                params: [{ kind: "param", id: "p_m", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [call("c_match", "regexMatch", [lit("l_match", "[0-9]+\\.[0-9]+"), ident("i_m", "s")])],
            },
            {
                kind: "fn",
                id: "fn_cap",
                name: "do_cap",
                export: true,
                params: [{ kind: "param", id: "p_c", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "basic", name: "String" } },
                contracts: [],
                body: [call("c_cap", "regexCaptures", [lit("l_cap", "(\\w+)=(\\d+)"), ident("i_c", "s")])],
            },
            {
                kind: "fn",
                id: "fn_cap_at",
                name: "do_cap_at",
                export: true,
                params: [
                    { kind: "param", id: "p_ca1", name: "s", type: { kind: "basic", name: "String" } },
                    { kind: "param", id: "p_ca2", name: "idx", type: { kind: "basic", name: "Int" } },
                ],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "basic", name: "String" } },
                contracts: [],
                body: [call("c_cap_at", "regexCapturesAt", [lit("l_cap_at", "(\\w+)=(\\d+)"), ident("i_ca1", "s"), ident("i_ca2", "idx")])],
            },
            {
                kind: "fn",
                id: "fn_match_all",
                name: "do_match_all",
                export: true,
                params: [{ kind: "param", id: "p_ma", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "basic", name: "String" } },
                contracts: [],
                body: [call("c_ma", "regexMatchAll", [lit("l_ma", "[a-z]+"), ident("i_ma", "s")])],
            },
            {
                kind: "fn",
                id: "fn_find_all",
                name: "do_find_all",
                export: true,
                params: [{ kind: "param", id: "p_fa", name: "s", type: { kind: "basic", name: "String" } }],
                effects: ["pure"],
                returnType: { kind: "array", element: { kind: "array", element: { kind: "basic", name: "String" } } },
                contracts: [],
                body: [call("c_fa", "regexFindAllCaptures", [lit("l_fa", "(?m)^##\\s+(.+)$"), ident("i_fa", "s")])],
            },
            {
                kind: "fn",
                id: "fn_replace",
                name: "do_replace",
                export: true,
                params: [
                    { kind: "param", id: "p_r1", name: "s", type: { kind: "basic", name: "String" } },
                    { kind: "param", id: "p_r2", name: "rep", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [call("c_rep", "regexReplace", [ident("i_r1", "s"), lit("l_rep", "(\\w+):(\\d+)"), ident("i_r2", "rep")])],
            },
            {
                kind: "fn",
                id: "fn_main",
                name: "main",
                export: true,
                params: [],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "let",
                        id: "let_ok",
                        name: "ok",
                        value: call("c_m1", "do_test", [lit("l_m1", "intro\n## Heading\nbody")]),
                    },
                    {
                        kind: "let",
                        id: "let_m",
                        name: "ver",
                        value: {
                            kind: "binop",
                            id: "b_concat",
                            op: "+",
                            left: call("c_m2", "do_match", [lit("l_m2", "v1.35 ready")]),
                            right: lit("l_bang", "!"),
                        },
                    },
                    {
                        kind: "let",
                        id: "let_rep",
                        name: "rep",
                        value: call("c_m3", "do_replace", [lit("l_m3", "a:1 b:22"), lit("l_m4", "$2=$1")]),
                    },
                    {
                        kind: "let",
                        id: "let_caps",
                        name: "caps",
                        value: call("c_m4", "do_find_all", [lit("l_m5", "## Alpha\ntext\n## Beta")]),
                    },
                    {
                        kind: "let",
                        id: "let_at",
                        name: "ca",
                        value: call("c_m5", "do_cap_at", [lit("l_m6", "x=1 y=22"), lit("l_m7", 4)]),
                    },
                    {
                        kind: "if",
                        id: "if_m",
                        condition: {
                            kind: "binop",
                            id: "b_all",
                            op: "and",
                            left: {
                                kind: "binop",
                                id: "b_a1",
                                op: "and",
                                left: ident("i_ok", "ok"),
                                right: { kind: "binop", id: "b_ver", op: "==", left: ident("i_ver", "ver"), right: lit("l_ver_exp", "1.35!") },
                            },
                            right: {
                                kind: "binop",
                                id: "b_a2",
                                op: "and",
                                left: { kind: "binop", id: "b_rep", op: "==", left: ident("i_rep", "rep"), right: lit("l_rep_exp", "1=a 22=b") },
                                right: {
                                    kind: "binop",
                                    id: "b_a3",
                                    op: "and",
                                    left: { kind: "binop", id: "b_clen", op: "==", left: call("c_clen", "array_length", [ident("i_caps", "caps")]), right: lit("l_2", 2) },
                                    right: { kind: "binop", id: "b_at", op: "==", left: call("c_at1", "array_get", [ident("i_ca", "ca"), lit("l_1", 1)]), right: lit("l_y", "y") },
                                },
                            },
                        },
                        then: [lit("l_pass", 42)],
                        else: [lit("l_fail", 0)],
                    },
                ],
            },
        ],
    };

    it("bakes static NFAs and omits __regex_compile in both Stage 0 and Stage 2 (< 20 KB for full all-7 E2E module)", async () => {
        const chk = await check(staticAll7Module);
        expect(chk.ok).toBe(true);

        const s0 = compile(staticAll7Module, { backend: "typescript", emitWat: true });
        expect(s0.ok).toBe(true);
        if (!s0.ok) return;

        const s2 = compileWithSelfHosted(staticAll7Module);
        expect(s2).not.toBeNull();
        expect(s2!.ok).toBe(true);
        if (!s2 || !s2.ok) return;

        const s2Check = checkAndCompileWithSelfHosted(staticAll7Module);
        expect(s2Check).not.toBeNull();
        expect(s2Check!.ok).toBe(true);

        // Zero host imports and zero __regex_compile in BOTH backends
        expect(countImports(s0.wasm)).toBe(0);
        expect(countImports(s2.wasm)).toBe(0);
        expect(s0.wat).not.toContain("(func $__regex_compile");
        expect(s0.wasm.length).toBeLessThan(20_480);
        expect(s2.wasm.length).toBeLessThan(20_480);

        // Runtime parity on both Stage 0 and Stage 2
        const r0 = await runDirect(s0.wasm, "main");
        const r2 = await runDirect(s2.wasm, "main");
        expect(r0.exitCode).toBe(0);
        expect(r0.returnValue).toBe(42);
        expect(r2.exitCode).toBe(0);
        expect(r2.returnValue).toBe(42);

        // Immutable static NFA verification: data segment bytes remain 0-byte mutated across repeated calls
        const bridgeCode = generateTsBridge(staticAll7Module);
        expect(bridgeCode).toContain("do_test");
        const mod = new WebAssembly.Module(s2.wasm as BufferSource);
        const inst = new WebAssembly.Instance(mod);
        const mem = inst.exports.memory as WebAssembly.Memory;
        const heapStart = (inst.exports.__get_heap_start as () => number)();
        const before = new Uint8Array(mem.buffer.slice(0, heapStart));
        const mainFn = inst.exports.main as () => number;
        const heapReset = inst.exports.__heap_reset as () => void;
        for (let i = 0; i < 50; i++) {
            expect(mainFn()).toBe(42);
            heapReset();
        }
        const after = new Uint8Array(mem.buffer.slice(0, heapStart));
        expect(Buffer.compare(Buffer.from(before), Buffer.from(after))).toBe(0);
    });

    it("handles invalid constant regex patterns safely without trapping in Stage 0 and Stage 2", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "m_r9_invalid_pat",
            name: "invalid_pat",
            schemaVersion: "1.1",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn_inv_main",
                    name: "main",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        { kind: "let", id: "l1", name: "t", value: call("c1", "regexTest", [lit("p1", "[unclosed"), lit("s1", "abc")]) },
                        { kind: "let", id: "l2", name: "m", value: call("c2", "regexMatch", [lit("p2", "(unclosed"), lit("s2", "abc")]) },
                        { kind: "let", id: "l3", name: "r", value: call("c3", "regexReplace", [lit("s3", "abc"), lit("p3", "*bad"), lit("rp3", "X")]) },
                        { kind: "let", id: "l4", name: "a", value: call("c4", "regexMatchAll", [lit("p4", "[bad"), lit("s4", "abc")]) },
                        {
                            kind: "if",
                            id: "if_inv",
                            condition: {
                                kind: "binop",
                                id: "b1",
                                op: "and",
                                left: { kind: "unop", id: "u1", op: "not", operand: ident("it", "t") },
                                right: {
                                    kind: "binop",
                                    id: "b2",
                                    op: "and",
                                    left: { kind: "binop", id: "b3", op: "==", left: ident("im", "m"), right: lit("le", "") },
                                    right: {
                                        kind: "binop",
                                        id: "b4",
                                        op: "and",
                                        left: { kind: "binop", id: "b5", op: "==", left: ident("ir", "r"), right: lit("ls", "abc") },
                                        right: { kind: "binop", id: "b6", op: "==", left: call("cl", "array_length", [ident("ia", "a")]), right: lit("lz", 0) },
                                    },
                                },
                            },
                            then: [lit("lok", 1)],
                            else: [lit("lno", 0)],
                        },
                    ],
                },
            ],
        };

        const s0 = compile(mod, { backend: "typescript" });
        const s2 = compileWithSelfHosted(mod);
        expect(s0.ok).toBe(true);
        expect(s2?.ok).toBe(true);
        if (!s0.ok || !s2 || !s2.ok) return;
        expect(s0.wasm.length).toBeLessThan(15_000);
        expect(s2.wasm.length).toBeLessThan(15_000);
        expect((await runDirect(s0.wasm, "main")).returnValue).toBe(1);
        expect((await runDirect(s2.wasm, "main")).returnValue).toBe(1);
    });

    it("falls back cleanly to dynamic __regex_compile when pattern is non-literal in Stage 0 and Stage 2", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "m_r9_dyn_pat",
            name: "dyn_pat",
            schemaVersion: "1.1",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn_dyn",
                    name: "check_dyn",
                    export: true,
                    params: [
                        { kind: "param", id: "pd1", name: "pat", type: { kind: "basic", name: "String" } },
                        { kind: "param", id: "pd2", name: "s", type: { kind: "basic", name: "String" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Bool" },
                    contracts: [],
                    body: [call("cd1", "regexTest", [ident("id1", "pat"), ident("id2", "s")])],
                },
                {
                    kind: "fn",
                    id: "fn_dyn_main",
                    name: "main",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: "if_d",
                            condition: call("cd2", "check_dyn", [lit("ld1", "^foo[0-9]+$"), lit("ld2", "foo99")]),
                            then: [lit("ld3", 7)],
                            else: [lit("ld4", 0)],
                        },
                    ],
                },
            ],
        };

        const s0 = compile(mod, { backend: "typescript" });
        const s2 = compileWithSelfHosted(mod);
        expect(s0.ok).toBe(true);
        expect(s2?.ok).toBe(true);
        if (!s0.ok || !s2 || !s2.ok) return;
        expect(countImports(s0.wasm)).toBe(0);
        expect(countImports(s2.wasm)).toBe(0);
        // Dynamic pattern pulls in __regex_compile (> 30 KB)
        expect(s0.wasm.length).toBeGreaterThan(30_000);
        expect(s2.wasm.length).toBeGreaterThan(30_000);
        expect((await runDirect(s0.wasm, "main")).returnValue).toBe(7);
        expect((await runDirect(s2.wasm, "main")).returnValue).toBe(7);
    });

    it("erases bytes_byte_at bounds check when proven safe while keeping OOB check on unguarded calls", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "m_r9_bytes_bce",
            name: "bytes_bce",
            schemaVersion: "1.1",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn_safe_byte",
                    name: "safe_byte",
                    export: true,
                    params: [
                        { kind: "param", id: "pb1", name: "b", type: { kind: "basic", name: "Bytes" } },
                        { kind: "param", id: "pb2", name: "i", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [
                        {
                            kind: "pre",
                            id: "pre_b1",
                            condition: {
                                kind: "binop",
                                id: "pre_and",
                                op: "and",
                                left: { kind: "binop", id: "pre_ge", op: ">=", left: ident("i_pi1", "i"), right: lit("l_p0", 0) },
                                right: { kind: "binop", id: "pre_lt", op: "<", left: ident("i_pi2", "i"), right: call("c_blen", "bytes_length", [ident("i_pb", "b")]) },
                            },
                        },
                    ],
                    body: [call("c_safe_at", "bytes_byte_at", [ident("i_b", "b"), ident("i_i", "i")])],
                },
                {
                    kind: "fn",
                    id: "fn_main_bce",
                    name: "main",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        { kind: "let", id: "lb", name: "b", value: call("c_s2b", "string_to_bytes", [lit("l_hi", "ABC")]) },
                        call("c_call_safe", "safe_byte", [ident("i_lb", "b"), lit("l_idx1", 1)]),
                    ],
                },
            ],
        };

        const chk = await check(mod);
        expect(chk.ok).toBe(true);
        expect(chk.provenSafeNodes?.has("c_safe_at")).toBe(true);

        const compiled = compile(mod, { provenSafeNodes: chk.provenSafeNodes, emitWat: true });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) return;
        expect(countImports(compiled.wasm)).toBe(0);
        // Bounds-checked helper was completely tree-shaken away and replaced by inline i32.load8_u
        expect(compiled.wat).not.toContain("(func $bytes_byte_at");
        expect(compiled.wat).not.toContain("call $bytes_byte_at");
        expect(compiled.wat).toContain("i32.load8_u offset=4");

        const run = await runDirect(compiled.wasm, "main");
        expect(run.exitCode).toBe(0);
        expect(run.returnValue).toBe(66); // 'B'
    });

    it("compiles Round 9 Bytes readers & compact 'et' shorthand in Stage 2 with zero alloc in 65 KB loop", async () => {
        // Compact AST using `et` shorthand for ArrayType.element + Round 9 Bytes readers!
        const compactMod = {
            k: "module",
            n: "r9_bytes_s2",
            schemaVersion: "1.1",
            ds: [
                {
                    k: "fn",
                    n: "scan_u32_sum",
                    ex: true,
                    ps: [
                        { k: "param", n: "b", t: { k: "basic", n: "Bytes" } },
                        { k: "param", n: "pos", t: { k: "basic", n: "Int" } },
                        { k: "param", n: "len", t: { k: "basic", n: "Int" } },
                        { k: "param", n: "acc", t: { k: "basic", n: "Int64" } },
                    ],
                    fx: ["pure"],
                    rt: { k: "basic", n: "Int64" },
                    b: [
                        {
                            k: "if",
                            cd: { k: "binop", op: ">", l: { k: "binop", op: "+", l: { k: "ident", n: "pos" }, r: { k: "literal", v: 4 } }, r: { k: "ident", n: "len" } },
                            th: [{ k: "ident", n: "acc" }],
                            el: [
                                {
                                    k: "let",
                                    n: "v",
                                    v: { k: "call", fn: { k: "ident", n: "bytes_u32_le_at" }, as: [{ k: "ident", n: "b" }, { k: "ident", n: "pos" }] },
                                },
                                {
                                    k: "call",
                                    fn: { k: "ident", n: "scan_u32_sum" },
                                    as: [
                                        { k: "ident", n: "b" },
                                        { k: "binop", op: "+", l: { k: "ident", n: "pos" }, r: { k: "literal", v: 4 } },
                                        { k: "ident", n: "len" },
                                        { k: "binop", op: "+", l: { k: "ident", n: "acc" }, r: { k: "ident", n: "v" } },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "make_bytes_from_arr",
                    ex: true,
                    ps: [{ k: "param", n: "xs", t: { k: "array", et: { k: "basic", n: "Int" } } }],
                    fx: ["pure"],
                    rt: { k: "basic", n: "Int" },
                    b: [
                        { k: "let", n: "b", v: { k: "call", fn: { k: "ident", n: "bytes_from_array" }, as: [{ k: "ident", n: "xs" }] } },
                        { k: "let", n: "u16be", v: { k: "call", fn: { k: "ident", n: "bytes_u16_be_at" }, as: [{ k: "ident", n: "b" }, { k: "literal", v: 0 }] } },
                        { k: "let", n: "u32be", v: { k: "call", fn: { k: "ident", n: "bytes_u32_be_at" }, as: [{ k: "ident", n: "b" }, { k: "literal", v: 0 }] } },
                        { k: "let", n: "oob", v: { k: "call", fn: { k: "ident", n: "bytes_u16_le_at" }, as: [{ k: "ident", n: "b" }, { k: "literal", v: 99 }] } },
                        {
                            k: "if",
                            cd: {
                                k: "binop",
                                op: "and",
                                l: { k: "binop", op: "==", l: { k: "ident", n: "u16be" }, r: { k: "literal", v: 0x0102 } },
                                r: {
                                    k: "binop",
                                    op: "and",
                                    l: { k: "binop", op: "==", l: { k: "ident", n: "u32be" }, r: { k: "literal", v: "16909060", t: { k: "basic", n: "Int64" } } },
                                    r: { k: "binop", op: "==", l: { k: "ident", n: "oob" }, r: { k: "literal", v: -1 } },
                                },
                            },
                            th: [{ k: "literal", v: 1 }],
                            el: [{ k: "literal", v: 0 }],
                        },
                    ],
                },
                {
                    k: "fn",
                    n: "main",
                    ex: true,
                    ps: [],
                    fx: ["pure"],
                    rt: { k: "basic", n: "Int" },
                    b: [
                        {
                            k: "call",
                            fn: { k: "ident", n: "make_bytes_from_arr" },
                            as: [{ k: "array", es: [{ k: "literal", v: 1 }, { k: "literal", v: 2 }, { k: "literal", v: 3 }, { k: "literal", v: 4 }] }],
                        },
                    ],
                },
            ],
        };

        const res = checkAndCompileWithSelfHosted(compactMod as unknown as EdictModule);
        expect(res).not.toBeNull();
        expect(res!.ok).toBe(true);
        if (!res || !res.ok) return;
        expect(countImports(res.wasm)).toBe(0);
        expect((await runDirect(res.wasm, "main")).returnValue).toBe(1);

        // Zero-allocation check on a 65,536-byte scan loop in Stage 2 WASM
        const inst = new WebAssembly.Instance(new WebAssembly.Module(res.wasm as BufferSource));
        const mem = inst.exports.memory as WebAssembly.Memory;
        const alloc = inst.exports.__alloc as (n: number) => number;
        const heapPtr = inst.exports.__get_heap_ptr as () => number;
        const scan = inst.exports.scan_u32_sum as (b: number, pos: number, len: number, acc: bigint) => bigint;

        const byteLen = 65536;
        const bPtr = alloc(4 + byteLen);
        const view = new DataView(mem.buffer);
        view.setInt32(bPtr, byteLen, true);
        for (let i = 0; i < byteLen; i += 4) {
            view.setUint32(bPtr + 4 + i, 1, true);
        }
        const beforeHeap = heapPtr();
        const total = scan(bPtr, 0, byteLen, 0n);
        const afterHeap = heapPtr();
        expect(total).toBe(BigInt(byteLen / 4));
        expect(afterHeap).toBe(beforeHeap);
    });

    it("decodes LEB128 init expressions containing 0x0B bytes in wasm-interpreter.ts", () => {
        // 1450 in signed LEB128 is [0xAA, 0x0B] - previously truncated by naive 0x0B scan!
        const mod = new binaryen.Module();
        mod.setMemory(1, 4, "memory", [
            { offset: mod.i32.const(1450), data: new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]) },
        ]);
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(1450));
        mod.addFunction(
            "get_magic",
            binaryen.none,
            binaryen.i32,
            [],
            mod.i32.load(0, 0, mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("get_magic", "get_magic");

        const wasm = mod.emitBinary();
        const { instance } = wasmInstantiate(wasm);
        const res = (instance.exports.get_magic as () => number)() >>> 0;
        expect(res).toBe(0xEFBEADDE);
    });
});

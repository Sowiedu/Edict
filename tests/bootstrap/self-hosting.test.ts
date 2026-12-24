import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

const COMPILER_PATH = resolve(process.cwd(), "bootstrap/compiler.edict.json");

async function runCompilerWasm(compilerWasm: Uint8Array, sourceJson: string) {
    const dir = mkdtempSync(join(tmpdir(), "edict-selfhost-"));
    try {
        writeFileSync(join(dir, "input.edict.json"), sourceJson, "utf8");
        return await runDirect(compilerWasm, "main", { sandboxDir: dir });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("True Self-Hosting Bootstrap (Edict compiling Edict)", () => {
    let compilerJson: string;
    let stage1: Uint8Array;
    let stage2: Uint8Array;

    beforeAll(async () => {
        compilerJson = readFileSync(COMPILER_PATH, "utf8");
        const checkRes = await check(JSON.parse(compilerJson));
        expect(checkRes.ok).toBe(true);
        const compRes = compile(checkRes.module!, { typeInfo: checkRes.typeInfo });
        expect(compRes.ok).toBe(true);
        if (!compRes.ok) throw new Error("Stage 0 compile failed");
        stage1 = compRes.wasm;

        const s2Res = await runCompilerWasm(stage1, compilerJson);
        expect(s2Res.exitCode).toBe(0);
        expect(s2Res.returnValue).toBe(0);
        stage2 = new Uint8Array(Buffer.from(s2Res.output, "base64"));
    }, 30_000);

    it("reaches a bit-for-bit fixed point (Stage 2 === Stage 3)", async () => {
        const s3Res = await runCompilerWasm(stage2, compilerJson);
        expect(s3Res.exitCode).toBe(0);
        expect(s3Res.returnValue).toBe(0);
        const stage3 = new Uint8Array(Buffer.from(s3Res.output, "base64"));
        expect(stage2.length).toBeGreaterThan(20_000);
        expect(Buffer.compare(stage2, stage3)).toBe(0);
    }, 30_000);

    it("Stage 2 compiles and executes example programs", async () => {
        const cases: { file: string; out?: string; ret?: number }[] = [
            { file: "examples/hello.edict.json", out: "Hello, World!", ret: 0 },
            { file: "examples/arithmetic.edict.json", ret: 7 },
            { file: "examples/fibonacci.edict.json", ret: 55 },
            { file: "examples/constants.edict.json", ret: 85 },
        ];

        for (const c of cases) {
            const src = readFileSync(resolve(process.cwd(), c.file), "utf8");
            const compRes = await runCompilerWasm(stage2, src);
            expect(compRes.exitCode).toBe(0);
            expect(compRes.returnValue).toBe(0);
            const wasm = new Uint8Array(Buffer.from(compRes.output, "base64"));
            const execRes = await runDirect(wasm, "main");
            expect(execRes.exitCode).toBe(0);
            if (c.out !== undefined) expect(execRes.output).toBe(c.out);
            if (c.ret !== undefined) expect(execRes.returnValue).toBe(c.ret);
        }
    });

    it("Stage 2 compiles records, enums, match, and deep tail recursion", async () => {
        const program = {
            kind: "module",
            id: "mod-s2-rich",
            name: "s2_rich",
            imports: [],
            definitions: [
                {
                    kind: "enum",
                    id: "enum-op",
                    name: "Op",
                    variants: [
                        { kind: "variant", id: "v-add", name: "Add", fields: [{ kind: "field", id: "f-a", name: "n", type: { kind: "basic", name: "Int" } }] },
                        { kind: "variant", id: "v-zero", name: "Zero", fields: [] },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-loop",
                    name: "loop_sum",
                    params: [
                        { kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } },
                        { kind: "param", id: "p-acc", name: "acc", type: { kind: "basic", name: "Int" } },
                    ],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{
                        kind: "if",
                        id: "if-1",
                        condition: { kind: "binop", id: "b-le", op: "<=", left: { kind: "ident", id: "i-n1", name: "n" }, right: { kind: "literal", id: "l-0", value: 0 } },
                        then: [{ kind: "ident", id: "i-acc1", name: "acc" }],
                        else: [{
                            kind: "call", id: "c-rec",
                            fn: { kind: "ident", id: "i-ls", name: "loop_sum" },
                            args: [
                                { kind: "binop", id: "b-sub", op: "-", left: { kind: "ident", id: "i-n2", name: "n" }, right: { kind: "literal", id: "l-1", value: 1 } },
                                { kind: "binop", id: "b-add", op: "+", left: { kind: "ident", id: "i-acc2", name: "acc" }, right: { kind: "literal", id: "l-inc", value: 1 } },
                            ],
                        }],
                    }],
                },
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [
                        {
                            kind: "let", id: "let-op", name: "op",
                            type: { kind: "named", name: "Op" },
                            value: {
                                kind: "enum_constructor", id: "ec-1", enumName: "Op", variant: "Add",
                                fields: [{ kind: "field_init", name: "n", value: { kind: "literal", id: "l-50000", value: 50000 } }],
                            },
                        },
                        {
                            kind: "match", id: "m-1",
                            target: { kind: "ident", id: "i-op", name: "op" },
                            arms: [
                                {
                                    kind: "arm", id: "a-1",
                                    pattern: { kind: "constructor", name: "Add", fields: [{ kind: "binding", name: "v" }] },
                                    body: [{
                                        kind: "call", id: "c-go",
                                        fn: { kind: "ident", id: "i-go", name: "loop_sum" },
                                        args: [{ kind: "ident", id: "i-v", name: "v" }, { kind: "literal", id: "l-z", value: 0 }],
                                    }],
                                },
                                {
                                    kind: "arm", id: "a-2",
                                    pattern: { kind: "constructor", name: "Zero", fields: [] },
                                    body: [{ kind: "literal", id: "l-zz", value: 0 }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const compRes = await runCompilerWasm(stage2, JSON.stringify(program));
        expect(compRes.returnValue).toBe(0);
        const wasm = new Uint8Array(Buffer.from(compRes.output, "base64"));
        const execRes = await runDirect(wasm, "main");
        expect(execRes.exitCode).toBe(0);
        expect(execRes.returnValue).toBe(50000);
    });

    it("Stage 2 returns structured JSON errors for invalid JSON, duplicate IDs, and undefined refs", async () => {
        const badJson = await runCompilerWasm(stage2, "{ not valid json");
        expect(badJson.returnValue).toBe(1);
        expect(JSON.parse(badJson.output).error).toBe("invalid_json");

        const dupId = await runCompilerWasm(stage2, JSON.stringify({
            kind: "module", id: "dup-1", name: "dup", imports: [],
            definitions: [{
                kind: "fn", id: "dup-1", name: "main", params: [], effects: ["pure"],
                returnType: { kind: "basic", name: "Int" }, contracts: [],
                body: [{ kind: "literal", id: "l-1", value: 0 }],
            }],
        }));
        expect(dupId.returnValue).toBe(1);
        expect(JSON.parse(dupId.output)).toEqual({ error: "duplicate_id", nodeId: "dup-1" });

        const undefRef = await runCompilerWasm(stage2, JSON.stringify({
            kind: "module", id: "mod-u", name: "u", imports: [],
            definitions: [{
                kind: "fn", id: "fn-u", name: "main", params: [], effects: ["pure"],
                returnType: { kind: "basic", name: "Int" }, contracts: [],
                body: [{ kind: "ident", id: "id-u", name: "missing_var" }],
            }],
        }));
        expect(undefRef.returnValue).toBe(1);
        expect(JSON.parse(undefRef.output)).toEqual({ error: "undefined_reference", name: "missing_var" });
    });
});

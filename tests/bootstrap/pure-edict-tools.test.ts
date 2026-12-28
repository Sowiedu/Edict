// =============================================================================
// Pure-Edict AST Tooling Tests & Benchmarks (bootstrap/edict-tools.edict.json)
// =============================================================================
// Verifies:
//   1. Stage 0 check() + Stage 0 compile() + Stage 2 compileWithSelfHosted() &
//      checkAndCompileWithSelfHosted() with ZERO WASM imports
//   2. Live zero-Node / zero-TS compilation via a freshly linked edict-wasi.cwasm under wasmtime
//      producing bit-for-bit identical WASM output
//   3. Pure-JS wasm-interpreter execution parity
//   4. Exact semantic parity against TypeScript lint(), applyPatches(), and compose()
//      across all 40 real examples/*.edict.json modules, edge cases, and error paths
//   5. Performance benchmark: pure-Edict WASM vs TypeScript on real examples

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, expect, onTestFinished } from "vitest";
import type { EdictFragment, EdictModule } from "../../src/ast/nodes.js";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import {
    compileWithSelfHosted,
    checkAndCompileWithSelfHosted,
    isSelfHostedCompilerAvailable,
} from "../../src/codegen/self-hosted-compiler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { lint } from "../../src/lint/lint.js";
import { applyPatches, type AstPatch } from "../../src/patch/apply.js";
import { compose } from "../../src/compose/compose.js";
import { buildWasiCompilerArtifacts } from "../../scripts/build-wasi-compiler.js";

const TOOLS_AST_PATH = resolve(process.cwd(), "bootstrap/edict-tools.edict.json");
const EXAMPLES_DIR = resolve(process.cwd(), "examples");
const INT_TYPE = { kind: "basic" as const, name: "Int" as const };
const STR_TYPE = { kind: "basic" as const, name: "String" as const };
const BOOL_TYPE = { kind: "basic" as const, name: "Bool" as const };

function loadToolsAst(): EdictModule {
    return JSON.parse(readFileSync(TOOLS_AST_PATH, "utf8")) as EdictModule;
}

function loadExampleRaw(fileName: string): string {
    return readFileSync(resolve(EXAMPLES_DIR, fileName), "utf8");
}

function loadExample(fileName: string): EdictModule {
    return JSON.parse(loadExampleRaw(fileName)) as EdictModule;
}

function hasWasiToolchain(): boolean {
    return ["wasmtime", "wasm-tools"].every(
        (cmd) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0,
    );
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

function writeEdictString(instance: WebAssembly.Instance, str: string): number {
    const encoded = textEncoder.encode(str);
    const alloc = instance.exports.__alloc as (size: number) => number;
    const ptr = alloc(4 + encoded.length);
    const memory = instance.exports.memory as WebAssembly.Memory;
    new DataView(memory.buffer).setInt32(ptr, encoded.length, true);
    new Uint8Array(memory.buffer, ptr + 4, encoded.length).set(encoded);
    return ptr;
}

function readEdictString(instance: WebAssembly.Instance, ptr: number): string {
    const memory = instance.exports.memory as WebAssembly.Memory;
    const len = new DataView(memory.buffer).getInt32(ptr, true);
    return textDecoder.decode(new Uint8Array(memory.buffer, ptr + 4, len));
}

function callLintWasm(mod: WebAssembly.Module, moduleJson: string): unknown {
    const inst = new WebAssembly.Instance(mod, {});
    const p = writeEdictString(inst, moduleJson);
    const out = (inst.exports.edict_lint as (p: number) => number)(p);
    return JSON.parse(readEdictString(inst, out));
}

function callPatchWasm(mod: WebAssembly.Module, moduleJson: string, patchJson: string): unknown {
    const inst = new WebAssembly.Instance(mod, {});
    const p1 = writeEdictString(inst, moduleJson);
    const p2 = writeEdictString(inst, patchJson);
    const out = (inst.exports.edict_patch as (a: number, b: number) => number)(p1, p2);
    return JSON.parse(readEdictString(inst, out));
}

function callComposeWasm(mod: WebAssembly.Module, fragmentsJson: string): unknown {
    const inst = new WebAssembly.Instance(mod, {});
    const p = writeEdictString(inst, fragmentsJson);
    const out = (inst.exports.edict_compose as (p: number) => number)(p);
    return JSON.parse(readEdictString(inst, out));
}

// =============================================================================
// Test Suite
// =============================================================================

describe.skipIf(!isSelfHostedCompilerAvailable())(
    "Pure-Edict AST tooling module (bootstrap/edict-tools.edict.json)",
    () => {
        let stage0WasmBytes: Uint8Array;
        let stage2WasmBytes: Uint8Array;
        let toolsModule: WebAssembly.Module;

        // ---------------------------------------------------------------------
        // 1. Compilation, zero-import guarantee, WASI AOT, and interpreter
        // ---------------------------------------------------------------------

        it("passes check(), compiles with Stage 2, and has ZERO WASM imports", async () => {
            const ast = loadToolsAst();

            // 1. Full check (validator, resolver, typechecker, effects, contracts)
            const checked = await check(ast);
            expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
            if (!checked.ok || !checked.module) return;

            // 2. Default compile()
            const s0 = compile(checked.module, { typeInfo: checked.typeInfo });
            expect(s0.ok, JSON.stringify(s0.errors)).toBe(true);
            if (!s0.ok) return;
            expect(WebAssembly.validate(s0.wasm as BufferSource)).toBe(true);
            const s0Mod = new WebAssembly.Module(s0.wasm as BufferSource);
            expect(WebAssembly.Module.imports(s0Mod)).toEqual([]);
            stage0WasmBytes = s0.wasm;

            // 3. Stage 2 compileWithSelfHosted
            const s2 = compileWithSelfHosted(ast);
            expect(s2?.ok, JSON.stringify(s2)).toBe(true);
            if (!s2 || !s2.ok) return;
            expect(WebAssembly.validate(s2.wasm as BufferSource)).toBe(true);

            // 4. Stage 2 checkAndCompileWithSelfHosted
            const cc = checkAndCompileWithSelfHosted(ast);
            expect(cc?.ok, JSON.stringify(cc)).toBe(true);
            if (!cc || !cc.ok) return;
            expect(WebAssembly.validate(cc.wasm as BufferSource)).toBe(true);
            expect(Buffer.compare(s2.wasm, cc.wasm)).toBe(0);

            stage2WasmBytes = s2.wasm;
            toolsModule = new WebAssembly.Module(stage2WasmBytes as BufferSource);

            // Verify ZERO WASM imports and all 3 required exports
            expect(WebAssembly.Module.imports(toolsModule)).toEqual([]);
            const exportNames = WebAssembly.Module.exports(toolsModule).map((e) => e.name);
            expect(exportNames).toContain("edict_lint");
            expect(exportNames).toContain("edict_patch");
            expect(exportNames).toContain("edict_compose");

            console.log(
                `[edict-tools] Stage 0: ${stage0WasmBytes.byteLength}B (0 imports) | Stage 2: ${stage2WasmBytes.byteLength}B (${(stage2WasmBytes.byteLength / 1024).toFixed(1)} KB, 0 imports)`,
            );
        });

        it.skipIf(!hasWasiToolchain())("compiles live via edict-wasi.cwasm (zero Node, zero TS) bit-for-bit", () => {
            // Always relink (~0.2 s): a leftover dist/edict-wasi.cwasm may come from an older compiler.
            const tempDir = mkdtempSync(join(tmpdir(), "edict-tools-wasi-"));
            onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }));
            const { cwasmPath } = buildWasiCompilerArtifacts({
                wasmOutPath: join(tempDir, "edict-wasi.wasm"),
                cwasmOutPath: join(tempDir, "edict-wasi.cwasm"),
            });
            const srcBytes = readFileSync(TOOLS_AST_PATH);
            const t0 = performance.now();
            const r = spawnSync(
                "wasmtime",
                ["run", "--allow-precompiled", cwasmPath, "--raw-wasm"],
                {
                    input: srcBytes,
                    maxBuffer: 32 * 1024 * 1024,
                },
            );
            const dtMs = performance.now() - t0;
            expect(r.status, r.stderr.toString("utf-8")).toBe(0);
            const aotWasm = new Uint8Array(r.stdout);
            expect(Buffer.compare(aotWasm, stage2WasmBytes)).toBe(0);

            const aotMod = new WebAssembly.Module(aotWasm as BufferSource);
            expect(WebAssembly.Module.imports(aotMod)).toEqual([]);
            console.log(
                `[edict-tools] WASI AOT zero-Node compile: ${aotWasm.byteLength}B (bit-for-bit identical to Stage 2) in ${dtMs.toFixed(1)}ms`,
            );
        });

        it("executes identically inside the pure-JS wasm-interpreter", () => {
            const helloRaw = loadExampleRaw("hello.edict.json");
            const helloAst = JSON.parse(helloRaw) as EdictModule;

            const interp = wasmInstantiate(stage2WasmBytes, {}).instance;
            const pMod = writeEdictString(interp, helloRaw);
            const lintOut = JSON.parse(readEdictString(interp, (interp.exports.edict_lint as (p: number) => number)(pMod)));
            expect(lintOut).toEqual(lint(helloAst));

            const pPatch = writeEdictString(
                interp,
                JSON.stringify([{ nodeId: "fn-main-001", op: "replace", field: "name", value: "entry" }]),
            );
            const patchOut = JSON.parse(
                readEdictString(interp, (interp.exports.edict_patch as (a: number, b: number) => number)(pMod, pPatch)),
            );
            expect(patchOut).toEqual(applyPatches(helloAst, [{ nodeId: "fn-main-001", op: "replace", field: "name", value: "entry" }]));
        });

        // ---------------------------------------------------------------------
        // 2. edict_lint parity across all real examples & all warning kinds
        // ---------------------------------------------------------------------

        it("edict_lint matches TypeScript lint() 100% identically across all 40 real examples/*.edict.json", () => {
            const files = readdirSync(EXAMPLES_DIR)
                .filter((f) => f.endsWith(".edict.json"))
                .sort();
            let checkedCount = 0;

            for (const file of files) {
                const raw = loadExampleRaw(file);
                const parsed = JSON.parse(raw) as { kind?: string };
                if (parsed.kind !== "module") continue;
                checkedCount++;

                const expected = lint(parsed as EdictModule);
                const actual = callLintWasm(toolsModule, raw);
                expect(actual, `edict_lint parity mismatch on examples/${file}`).toEqual(expected);
            }

            expect(checkedCount).toBeGreaterThanOrEqual(40);
        });

        it("edict_lint detects no_exported_functions, unused_variable, missing_contract, redundant_effect, and edge cases with exact TS parity", () => {
            // 1. no_exported_functions + missing_contract + unused_variable + redundant_effect in one module
            const multiIssueMod: EdictModule = {
                kind: "module",
                id: "mod-lint-all",
                name: "lint_all",
                imports: [
                    { kind: "import", id: "imp-unused", module: "ext", names: ["never_used"] },
                ],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-helper-1",
                        name: "helper",
                        params: [{ kind: "param", id: "p-x", name: "x", type: INT_TYPE }],
                        effects: ["io", "reads"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [
                            {
                                kind: "let",
                                id: "let-dead",
                                name: "dead",
                                type: INT_TYPE,
                                value: { kind: "literal", id: "lit-1", value: 1 },
                            },
                            {
                                kind: "if",
                                id: "if-1",
                                condition: { kind: "literal", id: "lit-t", value: true },
                                then: [
                                    {
                                        kind: "let",
                                        id: "let-nested-dead",
                                        name: "innerDead",
                                        type: INT_TYPE,
                                        value: { kind: "literal", id: "lit-2", value: 2 },
                                    },
                                    { kind: "ident", id: "id-x1", name: "x" },
                                ],
                                else: [{ kind: "ident", id: "id-x2", name: "x" }],
                            },
                        ],
                    },
                    {
                        kind: "fn",
                        id: "fn-empty",
                        name: "emptyFn",
                        params: [],
                        effects: ["pure"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [],
                    },
                ],
            };

            const expectedMulti = lint(multiIssueMod);
            const actualMulti = callLintWasm(toolsModule, JSON.stringify(multiIssueMod)) as Array<Record<string, unknown>>;
            expect(actualMulti).toEqual(expectedMulti);

            const warningKinds = actualMulti.map((w) => w.warning);
            expect(warningKinds).toContain("unused_import");
            expect(warningKinds).toContain("missing_contract");
            expect(warningKinds).toContain("unused_variable");
            expect(warningKinds).toContain("empty_body");
            expect(warningKinds).toContain("redundant_effect");
            expect(warningKinds).toContain("approval_missing_on_io");
            expect(warningKinds).toContain("no_exported_functions");

            const noExp = actualMulti.find((w) => w.warning === "no_exported_functions");
            expect(noExp).toEqual({
                warning: "no_exported_functions",
                severity: "warning",
                nodeId: "mod-lint-all",
                moduleName: "lint_all",
                functionNames: ["helper", "emptyFn"],
                suggestion: { nodeId: "fn-helper-1", field: "export", value: true },
            });

            // 2. Exported function with empty contracts -> missing_contract, NO no_exported_functions
            const exportedNoContract: EdictModule = {
                kind: "module",
                id: "mod-exp-1",
                name: "exported_mod",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-compute",
                        name: "compute",
                        export: true,
                        params: [{ kind: "param", id: "p-n", name: "n", type: INT_TYPE }],
                        effects: ["pure"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [{ kind: "ident", id: "id-n", name: "n" }],
                    },
                ],
            };
            const expWarnings = callLintWasm(toolsModule, JSON.stringify(exportedNoContract)) as Array<Record<string, unknown>>;
            expect(expWarnings).toEqual(lint(exportedNoContract));
            expect(expWarnings.map((w) => w.warning)).toEqual(["missing_contract"]);

            // 3. Partial redundant_effect with transitive builtin call (calls randomInt [reads], declares ["io", "reads"])
            const partialRedundantMod: EdictModule = {
                kind: "module",
                id: "mod-fx-1",
                name: "fx_mod",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-rand-caller",
                        name: "main",
                        params: [],
                        effects: ["io", "reads"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [
                            {
                                kind: "call",
                                id: "c-rand",
                                fn: { kind: "ident", id: "id-rand", name: "randomInt" },
                                args: [
                                    { kind: "literal", id: "l-a", value: 1 },
                                    { kind: "literal", id: "l-b", value: 10 },
                                ],
                            },
                        ],
                    },
                ],
            };
            const fxWarnings = callLintWasm(toolsModule, JSON.stringify(partialRedundantMod)) as Array<Record<string, unknown>>;
            expect(fxWarnings).toEqual(lint(partialRedundantMod));
            expect(fxWarnings).toEqual([
                {
                    warning: "redundant_effect",
                    severity: "warning",
                    nodeId: "fn-rand-caller",
                    functionName: "main",
                    redundantEffects: ["io"],
                    requiredEffects: ["reads"],
                    suggestion: { nodeId: "fn-rand-caller", field: "effects", value: ["reads"] },
                },
            ]);

            // 4. Malformed JSON returns [] cleanly without trapping
            expect(callLintWasm(toolsModule, "{not valid json")).toEqual([]);
        });

        // ---------------------------------------------------------------------
        // 3. edict_patch parity & surgical ops (replace, delete, insert,
        //    insert_before, insert_after, upsert_def, delete_def, errors)
        // ---------------------------------------------------------------------

        it("edict_patch matches TypeScript applyPatches() across replace, delete, insert, upsert_def, delete_def, and multi-op sequences", async () => {
            const arithAst = loadExample("arithmetic.edict.json");
            const arithJson = JSON.stringify(arithAst);

            // 1. Field replace on real example
            const replacePatches: AstPatch[] = [
                { nodeId: arithAst.definitions[0]!.id, op: "replace", field: "name", value: "add_numbers" },
            ];
            expect(callPatchWasm(toolsModule, arithJson, JSON.stringify(replacePatches))).toEqual(
                applyPatches(arithAst, replacePatches),
            );

            // 2. Delete a definition from module.definitions
            const deletePatches: AstPatch[] = [
                { nodeId: arithAst.definitions[0]!.id, op: "delete" },
            ];
            expect(callPatchWasm(toolsModule, arithJson, JSON.stringify(deletePatches))).toEqual(
                applyPatches(arithAst, deletePatches),
            );

            // 3. Insert into function body (explicit index 0 and default append)
            const helloAst = loadExample("hello.edict.json");
            const helloJson = JSON.stringify(helloAst);
            const insertPatches: AstPatch[] = [
                {
                    nodeId: "fn-main-001",
                    op: "insert",
                    field: "body",
                    index: 0,
                    value: { kind: "literal", id: "lit-ins-0", value: 1 },
                },
                {
                    nodeId: "fn-main-001",
                    op: "insert",
                    field: "body",
                    value: { kind: "literal", id: "lit-ins-end", value: 2 },
                },
            ];
            expect(callPatchWasm(toolsModule, helloJson, JSON.stringify(insertPatches))).toEqual(
                applyPatches(helloAst, insertPatches),
            );

            // 4. upsert_def (append new def + replace existing def with colliding IDs + chain replace + delete_def)
            const fibAst = loadExample("fibonacci.edict.json");
            const fibJson = JSON.stringify(fibAst);
            const newTripleDef = {
                kind: "fn",
                id: fibAst.id, // intentionally collides with module root id!
                name: "triple",
                export: true,
                params: [{ kind: "param", id: "p-t-x", name: "x", type: INT_TYPE }],
                effects: ["pure"],
                returnType: INT_TYPE,
                contracts: [],
                body: [
                    {
                        kind: "binop",
                        id: "bin-triple",
                        op: "*",
                        left: { kind: "ident", id: "id-t-x", name: "x" },
                        right: { kind: "literal", id: "lit-triple-k", value: 3 },
                    },
                ],
            };
            const upsertAppend: AstPatch[] = [
                { op: "upsert_def", name: "triple", value: newTripleDef },
                { op: "replace", nodeId: "lit-triple-k", field: "value", value: 4 },
            ];
            const wasmUpsert = callPatchWasm(toolsModule, fibJson, JSON.stringify(upsertAppend)) as {
                ok: boolean;
                ast: EdictModule;
                errors: unknown[];
            };
            const tsUpsert = applyPatches(fibAst, upsertAppend);
            expect(wasmUpsert).toEqual(tsUpsert);

            // Resulting patched AST passes full Stage 0 check()!
            const ckPatched = await check(wasmUpsert.ast);
            expect(ckPatched.ok, JSON.stringify(ckPatched.errors)).toBe(true);

            // Replace existing def in place + delete_def
            const replaceAndDeleteDef: AstPatch[] = [
                { op: "upsert_def", name: "triple", value: newTripleDef },
                {
                    op: "upsert_def",
                    name: "triple",
                    value: {
                        ...newTripleDef,
                        id: "fn-triple-v2",
                        body: [{ kind: "literal", id: "lit-v2", value: 99 }],
                    },
                },
                { op: "delete_def", name: "triple" },
            ];
            expect(callPatchWasm(toolsModule, fibJson, JSON.stringify(replaceAndDeleteDef))).toEqual(
                applyPatches(fibAst, replaceAndDeleteDef),
            );
        });

        it("edict_patch supports whole-node replace, insert_before, insert_after, single-patch object, and structured error parity", () => {
            const helloAst = loadExample("hello.edict.json");
            const helloJson = JSON.stringify(helloAst);
            const mainDef = helloAst.definitions[0] as { id: string; body: Array<{ id: string }> };
            const firstBodyId = mainDef.body[0]!.id;

            // 1. insert_before and insert_after relative to a body expression nodeId
            const relPatches = [
                {
                    op: "insert_before",
                    nodeId: firstBodyId,
                    value: { kind: "literal", id: "lit-before-1", value: 10 },
                },
                {
                    op: "insert_after",
                    nodeId: firstBodyId,
                    value: { kind: "literal", id: "lit-after-1", value: 20 },
                },
            ];
            const relRes = callPatchWasm(toolsModule, helloJson, JSON.stringify(relPatches)) as {
                ok: boolean;
                ast: { definitions: Array<{ body: Array<{ id: string }> }> };
            };
            expect(relRes.ok).toBe(true);
            const bodyIds = relRes.ast.definitions[0]!.body.map((e) => e.id);
            expect(bodyIds[0]).toBe("lit-before-1");
            expect(bodyIds[1]).toBe(firstBodyId);
            expect(bodyIds[2]).toBe("lit-after-1");

            // 2. insert_before / insert_after on module.definitions
            const defInsertRes = callPatchWasm(
                toolsModule,
                helloJson,
                JSON.stringify({
                    op: "insert_before",
                    nodeId: mainDef.id,
                    value: {
                        kind: "const",
                        id: "const-banner",
                        name: "BANNER",
                        type: STR_TYPE,
                        value: { kind: "literal", id: "lit-banner", value: "ok" },
                    },
                }),
            ) as { ok: boolean; ast: EdictModule };
            expect(defInsertRes.ok).toBe(true);
            expect(defInsertRes.ast.definitions[0]!.id).toBe("const-banner");
            expect(defInsertRes.ast.definitions[1]!.id).toBe(mainDef.id);

            // 3. Whole-node replace (omitting `field` with an AST node object)
            const wholeReplaceRes = callPatchWasm(
                toolsModule,
                helloJson,
                JSON.stringify([
                    {
                        op: "replace",
                        nodeId: firstBodyId,
                        value: { kind: "literal", id: "lit-replaced-whole", value: 777 },
                    },
                ]),
            ) as { ok: boolean; ast: { definitions: Array<{ body: Array<{ id: string; value?: number }> }> } };
            expect(wholeReplaceRes.ok).toBe(true);
            expect(wholeReplaceRes.ast.definitions[0]!.body[0]).toEqual({
                kind: "literal",
                id: "lit-replaced-whole",
                value: 777,
            });

            // 4. Structured error parity with TypeScript applyPatches()
            const errorCases: AstPatch[][] = [
                [{ nodeId: "missing-node-999", op: "replace", field: "name", value: "x" }],
                [
                    { nodeId: "fn-main-001", op: "replace", field: "name", value: "ok" },
                    { nodeId: "missing-second", op: "delete" },
                ],
                [{ nodeId: "fn-main-001", op: "replace", field: "no_such_field", value: "x" }],
                [{ nodeId: "fn-main-001", op: "replace", value: "x" }],
                [{ nodeId: helloAst.id, op: "delete" }],
                [{ nodeId: "fn-main-001", op: "insert", field: "body", value: {}, index: 999 }],
                [{ nodeId: "fn-main-001", op: "insert", field: "name", value: "x" }],
                [{ op: "delete_def", name: "nonexistent_fn" }],
            ];

            for (const patches of errorCases) {
                expect(callPatchWasm(toolsModule, helloJson, JSON.stringify(patches))).toEqual(
                    applyPatches(helloAst, patches),
                );
            }

            // 5. insert_before on missing nodeId -> patch_node_not_found
            const missingRel = callPatchWasm(
                toolsModule,
                helloJson,
                JSON.stringify([{ op: "insert_after", nodeId: "no-such-id", value: {} }]),
            ) as { ok: boolean; errors: Array<{ error: string; nodeId: string; patchIndex: number }> };
            expect(missingRel.ok).toBe(false);
            expect(missingRel.errors).toEqual([
                { error: "patch_node_not_found", nodeId: "no-such-id", patchIndex: 0 },
            ]);
        });

        // ---------------------------------------------------------------------
        // 4. edict_compose parity & fragment/module composition
        // ---------------------------------------------------------------------

        it("edict_compose matches TypeScript compose() on valid fragments, import dedup, unsatisfied requirements, duplicate provisions, and module composition", async () => {
            const addFrag: EdictFragment = {
                kind: "fragment",
                id: "frag-add-001",
                provides: ["add"],
                requires: [],
                imports: [{ kind: "import", id: "imp-std-a", module: "std", names: ["map", "filter"] }],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-add-001",
                        name: "add",
                        params: [
                            { kind: "param", id: "p-a", name: "a", type: INT_TYPE },
                            { kind: "param", id: "p-b", name: "b", type: INT_TYPE },
                        ],
                        effects: ["pure"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [
                            {
                                kind: "binop",
                                id: "bin-add",
                                op: "+",
                                left: { kind: "ident", id: "id-a", name: "a" },
                                right: { kind: "ident", id: "id-b", name: "b" },
                            },
                        ],
                    },
                ],
            };

            const mainFrag: EdictFragment = {
                kind: "fragment",
                id: "frag-main-001",
                provides: ["main"],
                requires: ["add"],
                imports: [
                    { kind: "import", id: "imp-std-b", module: "std", names: ["map", "reduce"] },
                    { kind: "import", id: "imp-math-b", module: "math_ext", names: ["clamp"] },
                ],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-main-001",
                        name: "main",
                        params: [],
                        effects: ["pure"],
                        returnType: INT_TYPE,
                        contracts: [],
                        body: [
                            {
                                kind: "call",
                                id: "c-add",
                                fn: { kind: "ident", id: "id-add", name: "add" },
                                args: [
                                    { kind: "literal", id: "l-1", value: 20 },
                                    { kind: "literal", id: "l-2", value: 22 },
                                ],
                            },
                        ],
                    },
                ],
            };

            // 1. Default array input -> matches compose([addFrag, mainFrag])
            const wasmOk = callComposeWasm(toolsModule, JSON.stringify([addFrag, mainFrag]));
            const tsOk = compose([addFrag, mainFrag]);
            expect(wasmOk).toEqual(tsOk);

            // 2. Envelope input with custom name & id -> matches compose([addFrag, mainFrag], "app", "mod-app-1")
            const wasmCustom = callComposeWasm(
                toolsModule,
                JSON.stringify({ fragments: [addFrag, mainFrag], name: "app", id: "mod-app-1" }),
            );
            expect(wasmCustom).toEqual(compose([addFrag, mainFrag], "app", "mod-app-1"));

            // 3. Empty array -> matches compose([])
            expect(callComposeWasm(toolsModule, "[]")).toEqual(compose([]));

            // 4. Unsatisfied requirement -> exact error parity
            expect(callComposeWasm(toolsModule, JSON.stringify([mainFrag]))).toEqual(compose([mainFrag]));

            // 5. Duplicate provision -> exact error parity
            const dupAddFrag: EdictFragment = {
                ...addFrag,
                id: "frag-add-dup",
                definitions: [
                    {
                        ...addFrag.definitions[0]!,
                        id: "fn-add-dup",
                    },
                ],
            };
            expect(callComposeWasm(toolsModule, JSON.stringify([addFrag, dupAddFrag]))).toEqual(
                compose([addFrag, dupAddFrag]),
            );

            // 6. Invalid fragment -> returns ok: false with structured error
            const badRes = callComposeWasm(
                toolsModule,
                JSON.stringify([{ kind: "fragment", id: "frag-bad" }]),
            ) as { ok: boolean; errors: Array<{ error: string }> };
            expect(badRes.ok).toBe(false);
            expect(badRes.errors.length).toBeGreaterThan(0);

            // 7. Composing two full EdictModules: disjoint defs succeed & pass check(); duplicate def name errors cleanly
            const helperMod: EdictModule = {
                kind: "module",
                id: "mod-helper",
                name: "helper",
                imports: [{ kind: "import", id: "imp-h", module: "ext", names: ["a", "b"] }],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-is-pos",
                        name: "isPositive",
                        export: true,
                        params: [{ kind: "param", id: "p-v", name: "v", type: INT_TYPE }],
                        effects: ["pure"],
                        returnType: BOOL_TYPE,
                        contracts: [],
                        body: [
                            {
                                kind: "binop",
                                id: "bin-gt",
                                op: ">",
                                left: { kind: "ident", id: "id-v", name: "v" },
                                right: { kind: "literal", id: "lit-0", value: 0 },
                            },
                        ],
                    },
                ],
            };
            const helloMod = loadExample("hello.edict.json");
            const modCompOk = callComposeWasm(toolsModule, JSON.stringify([helperMod, helloMod])) as {
                ok: boolean;
                module: EdictModule;
            };
            expect(modCompOk.ok).toBe(true);
            expect(modCompOk.module.definitions.map((d) => d.name)).toEqual(["isPositive", "main"]);
            const ckMod = await check({
                ...modCompOk.module,
                imports: [],
            });
            expect(ckMod.ok, JSON.stringify(ckMod.errors)).toBe(true);

            // Two real examples that both define `main` -> duplicate_definition error
            const arithMod = loadExample("arithmetic.edict.json");
            const modCompDup = callComposeWasm(toolsModule, JSON.stringify([helloMod, arithMod])) as {
                ok: boolean;
                errors: Array<{ error: string; name: string }>;
            };
            expect(modCompDup.ok).toBe(false);
            expect(modCompDup.errors.some((e) => e.error === "duplicate_definition" && e.name === "main")).toBe(true);
        });

        // ---------------------------------------------------------------------
        // 5. Performance Benchmark: Pure-Edict WASM vs TypeScript on real examples
        // ---------------------------------------------------------------------

        it("benchmarks pure-Edict WASM lint, patch, and compose vs TypeScript on real examples", () => {
            const exampleNames = [
                "arithmetic.edict.json",
                "fibonacci.edict.json",
                "arrays.edict.json",
                "complete.edict.json",
                "io.edict.json",
                "string-processing.edict.json",
                "random.edict.json",
            ];
            const exampleRaws = exampleNames.map((n) => loadExampleRaw(n));
            const exampleAsts = exampleRaws.map((r) => JSON.parse(r) as EdictModule);

            // Reuse a single WASM instance with __heap_reset (canonical production pattern)
            const inst = new WebAssembly.Instance(toolsModule, {});
            const heapReset = inst.exports.__heap_reset as () => void;
            const wasmLintFn = inst.exports.edict_lint as (p: number) => number;
            const wasmPatchFn = inst.exports.edict_patch as (a: number, b: number) => number;
            const wasmComposeFn = inst.exports.edict_compose as (p: number) => number;

            const patchPayload: AstPatch[] = [
                { nodeId: exampleAsts[0]!.definitions[0]!.id, op: "replace", field: "name", value: "bench_fn" },
            ];
            const patchPayloadJson = JSON.stringify(patchPayload);

            const frag1: EdictFragment = {
                kind: "fragment",
                id: "frag-b1",
                provides: ["f1"],
                requires: [],
                imports: [{ kind: "import", id: "imp-b1", module: "std", names: ["a", "b"] }],
                definitions: [exampleAsts[0]!.definitions[0]!],
            };
            const frag2: EdictFragment = {
                kind: "fragment",
                id: "frag-b2",
                provides: ["f2"],
                requires: ["f1"],
                imports: [{ kind: "import", id: "imp-b2", module: "std", names: ["b", "c"] }],
                definitions: [exampleAsts[1]!.definitions[0]!],
            };
            const composeInput = [frag1, frag2];
            const composeInputJson = JSON.stringify(composeInput);

            // Warmup both V8 JIT and WASM Liftoff/TurboFan
            for (let w = 0; w < 10; w++) {
                lint(exampleAsts[0]!);
                applyPatches(exampleAsts[0]!, patchPayload);
                compose(composeInput);
                heapReset();
                readEdictString(inst, wasmLintFn(writeEdictString(inst, exampleRaws[0]!)));
                heapReset();
                readEdictString(
                    inst,
                    wasmPatchFn(writeEdictString(inst, exampleRaws[0]!), writeEdictString(inst, patchPayloadJson)),
                );
                heapReset();
                readEdictString(inst, wasmComposeFn(writeEdictString(inst, composeInputJson)));
            }

            const ITERS = 50;

            // 1. Lint benchmark (7 real examples x ITERS)
            const tTsLint0 = performance.now();
            for (let it = 0; it < ITERS; it++) {
                for (let j = 0; j < exampleAsts.length; j++) {
                    lint(exampleAsts[j]!);
                }
            }
            const tsLintMs = performance.now() - tTsLint0;

            const tWasmLint0 = performance.now();
            for (let it = 0; it < ITERS; it++) {
                for (let j = 0; j < exampleRaws.length; j++) {
                    heapReset();
                    const p = writeEdictString(inst, exampleRaws[j]!);
                    readEdictString(inst, wasmLintFn(p));
                }
            }
            const wasmLintMs = performance.now() - tWasmLint0;

            // 2. Patch benchmark (ITERS x 5 on arithmetic.edict.json)
            const PATCH_ITERS = ITERS * 5;
            const tTsPatch0 = performance.now();
            for (let it = 0; it < PATCH_ITERS; it++) {
                applyPatches(exampleAsts[0]!, patchPayload);
            }
            const tsPatchMs = performance.now() - tTsPatch0;

            const tWasmPatch0 = performance.now();
            for (let it = 0; it < PATCH_ITERS; it++) {
                heapReset();
                const p1 = writeEdictString(inst, exampleRaws[0]!);
                const p2 = writeEdictString(inst, patchPayloadJson);
                readEdictString(inst, wasmPatchFn(p1, p2));
            }
            const wasmPatchMs = performance.now() - tWasmPatch0;

            // 3. Compose benchmark (ITERS x 5 on 2 fragments with import dedup)
            const COMP_ITERS = ITERS * 5;
            const tTsComp0 = performance.now();
            for (let it = 0; it < COMP_ITERS; it++) {
                compose(composeInput);
            }
            const tsCompMs = performance.now() - tTsComp0;

            const tWasmComp0 = performance.now();
            for (let it = 0; it < COMP_ITERS; it++) {
                heapReset();
                const p = writeEdictString(inst, composeInputJson);
                readEdictString(inst, wasmComposeFn(p));
            }
            const wasmCompMs = performance.now() - tWasmComp0;

            const lintOps = ITERS * exampleRaws.length;
            console.log(
                `[bench edict-tools (${stage2WasmBytes.byteLength}B, 0 imports)]\n` +
                `  lint    (${lintOps} ops across ${exampleNames.length} examples): TS=${tsLintMs.toFixed(2)}ms (${(tsLintMs / lintOps).toFixed(3)}ms/op) | WASM=${wasmLintMs.toFixed(2)}ms (${(wasmLintMs / lintOps).toFixed(3)}ms/op)\n` +
                `  patch   (${PATCH_ITERS} ops): TS=${tsPatchMs.toFixed(2)}ms (${(tsPatchMs / PATCH_ITERS).toFixed(3)}ms/op) | WASM=${wasmPatchMs.toFixed(2)}ms (${(wasmPatchMs / PATCH_ITERS).toFixed(3)}ms/op)\n` +
                `  compose (${COMP_ITERS} ops): TS=${tsCompMs.toFixed(2)}ms (${(tsCompMs / COMP_ITERS).toFixed(3)}ms/op) | WASM=${wasmCompMs.toFixed(2)}ms (${(wasmCompMs / COMP_ITERS).toFixed(3)}ms/op)`,
            );

            expect(wasmLintMs).toBeGreaterThan(0);
            expect(wasmPatchMs).toBeGreaterThan(0);
            expect(wasmCompMs).toBeGreaterThan(0);
        });
    },
);

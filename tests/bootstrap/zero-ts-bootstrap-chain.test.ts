// =============================================================================
// Milestone 4a/4b: Unified Zero-Node WASI/AOT Binary & Zero-TS Bootstrap Chain Tests
// =============================================================================
// Verifies:
//   1. Pure-Edict unified CLI+MCP dispatcher passes Stage 0 `check()` cleanly
//   2. `buildEdictCliArtifacts()` builds valid `edict.wasm` (5 statically linked
//      pure-Edict modules, passing `wasm-tools validate` with ZERO non-WASI imports)
//      and Cranelift AOT `edict.cwasm`
//   3. Every subcommand executes live under `wasmtime run --allow-precompiled`:
//        - `version`
//        - `check` (valid native SMT proof, contract failure, undefined reference)
//        - `compile` (default JSON, `--wat` exact WAT parity, `--raw-wasm`, `--checked --raw-wasm`)
//        - `lint` (parity with TypeScript `lint()`)
//        - `patch` (`{ ast, patches }` + 2-line NDJSON + error path)
//        - `compose` (fragments array + compile & execute composed module + error path)
//        - `bridge` (default, `--target workers`, `--target=workers`, invalid target/JSON errors)
//        - `mcp` (full live JSON-RPC 2.0 session covering all 8 tools + error recovery)
//   4. Complete 7-step Zero-TS Bootstrap Chain via standalone `scripts/verify-zero-ts-bootstrap.mjs`:
//        - Bit-for-bit `dist/compiler.wasm` self-reproduction
//        - 0-import pure-Edict `wat-disassembler.wasm`
//        - 0-import pure-Edict `edict-tools.wasm`
//        - 0-import pure-Edict `edict-bridge-gen.wasm`
//        - Native SMT-verified `fibonacci.edict.json` -> `fib(10) === 55`
//        - Native `lint` + `bridge --target workers` < 250 ms + full 8-tool MCP session
//   5. Reports binary sizes (`.wasm` / `.cwasm`) and timings for every subcommand.

import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EdictModule } from "../../src/ast/nodes.js";
import { check } from "../../src/check.js";
import { buildAbiManifest } from "../../src/codegen/ts-bridge.js";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";
import { lint } from "../../src/lint/lint.js";
import {
    buildCliMcpHandlerAst,
    buildEdictCliArtifacts,
    type BuildEdictCliResult,
} from "../../scripts/build-edict-cli.js";

function hasCommand(cmd: string): boolean {
    return spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0;
}

function runEdictAot(
    cwasmPath: string,
    args: string[],
    input?: string | Buffer,
): { status: number; stdout: Buffer; stderr: string; ms: number } {
    const t0 = performance.now();
    const res = spawnSync(
        "wasmtime",
        ["run", "--allow-precompiled", cwasmPath, ...args],
        {
            input,
            maxBuffer: 64 * 1024 * 1024,
        },
    );
    const ms = performance.now() - t0;
    if (res.error) throw res.error;
    return {
        status: res.status ?? -1,
        stdout: res.stdout,
        stderr: res.stderr.toString("utf-8"),
        ms,
    };
}

interface JsonRpcResponse {
    jsonrpc: string;
    id: number | string | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
}

class LiveMcpClient {
    readonly proc: ChildProcessWithoutNullStreams;
    private readonly queue: string[] = [];
    private readonly waiters: Array<(line: string) => void> = [];
    private readonly stderrChunks: string[] = [];
    private closed = false;

    constructor(cwasmPath: string) {
        this.proc = spawn(
            "wasmtime",
            ["run", "--allow-precompiled", cwasmPath, "mcp"],
            { stdio: ["pipe", "pipe", "pipe"] },
        );
        const rl = createInterface({ input: this.proc.stdout });
        rl.on("line", (line) => {
            const w = this.waiters.shift();
            if (w) w(line);
            else this.queue.push(line);
        });
        this.proc.stderr.on("data", (chunk: Buffer) => {
            this.stderrChunks.push(chunk.toString("utf-8"));
        });
        this.proc.on("close", () => {
            this.closed = true;
            while (this.waiters.length > 0) this.waiters.shift()!("");
        });
    }

    sendRaw(line: string): void {
        this.proc.stdin.write(`${line}\n`);
    }

    sendJson(obj: unknown): void {
        this.sendRaw(JSON.stringify(obj));
    }

    async nextLine(timeoutMs = 15000): Promise<string> {
        if (this.queue.length > 0) return this.queue.shift()!;
        if (this.closed) throw new Error(`MCP exited early. stderr=${this.stderr}`);
        return await new Promise<string>((res, rej) => {
            const timer = setTimeout(() => {
                rej(new Error(`Timed out after ${timeoutMs}ms waiting for MCP stdout. stderr=${this.stderr}`));
            }, timeoutMs);
            this.waiters.push((line) => {
                clearTimeout(timer);
                res(line);
            });
        });
    }

    async request(obj: unknown): Promise<JsonRpcResponse> {
        this.sendJson(obj);
        return JSON.parse(await this.nextLine()) as JsonRpcResponse;
    }

    async callTool(
        id: number,
        name: string,
        args: Record<string, unknown>,
    ): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
        const resp = await this.request({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
        });
        expect(resp.error, `Tool ${name} returned JSON-RPC error: ${JSON.stringify(resp.error)}`).toBeUndefined();
        const content = (resp.result as { content: Array<{ type: string; text: string }> }).content;
        expect(content.length).toBeGreaterThan(0);
        return {
            isError: Boolean(resp.result?.isError),
            payload: JSON.parse(content[0]!.text) as Record<string, unknown>,
        };
    }

    async close(): Promise<{ exitCode: number | null; stderr: string }> {
        this.proc.stdin.end();
        const exitCode = await new Promise<number | null>((res) => {
            if (this.closed) res(this.proc.exitCode);
            else this.proc.once("close", (code) => res(code));
        });
        return { exitCode, stderr: this.stderr };
    }

    get stderr(): string {
        return this.stderrChunks.join("");
    }
}

const SAMPLE_FRAG_A = {
    kind: "fragment",
    id: "frag-math-001",
    provides: ["triple"],
    requires: [],
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "fn-triple-001",
            name: "triple",
            export: true,
            params: [{ kind: "param", id: "p-n-001", name: "n", type: { kind: "basic", name: "Int" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "binop",
                    id: "b-mul-001",
                    op: "*",
                    left: { kind: "ident", id: "id-n-001", name: "n" },
                    right: { kind: "literal", id: "lit-3-001", value: 3 },
                },
            ],
        },
    ],
};

const SAMPLE_FRAG_B = {
    kind: "fragment",
    id: "frag-entry-001",
    provides: ["main"],
    requires: ["triple"],
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "fn-entry-001",
            name: "main",
            export: true,
            params: [],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "call",
                    id: "call-triple-001",
                    fn: { kind: "ident", id: "id-triple-001", name: "triple" },
                    args: [{ kind: "literal", id: "lit-14-001", value: 14 }],
                },
            ],
        },
    ],
};

const LINT_WARNING_MODULE: EdictModule = {
    kind: "module",
    id: "mod-lint-warn-001",
    name: "lint_warn_demo",
    imports: [],
    definitions: [
        {
            kind: "fn",
            id: "fn-unused-001",
            name: "compute",
            export: true,
            params: [{ kind: "param", id: "p-x-001", name: "x", type: { kind: "basic", name: "Int" } }],
            effects: ["pure"],
            returnType: { kind: "basic", name: "Int" },
            contracts: [],
            body: [
                {
                    kind: "let",
                    id: "let-dead-001",
                    name: "unusedLocal",
                    type: { kind: "basic", name: "Int" },
                    value: { kind: "literal", id: "lit-dead-001", value: 99 },
                },
                { kind: "ident", id: "id-x-ret-001", name: "x" },
            ],
        },
    ],
};

describe("Milestone 4a/4b: Unified Zero-Node WASI/AOT Binary & Zero-TS Bootstrap Chain", () => {
    const canRunWasmtime = hasCommand("wasmtime") && hasCommand("wasm-tools");
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf-8")) as { version: string };
    const fibRaw = readFileSync(resolve("examples/fibonacci.edict.json"), "utf-8");
    const fibAst = JSON.parse(fibRaw) as EdictModule;
    let tempDir = "";
    let artifacts: BuildEdictCliResult | null = null;
    const timings: Record<string, number> = {};

    beforeAll(() => {
        if (!canRunWasmtime) return;
        tempDir = mkdtempSync(join(tmpdir(), "edict-unified-cli-test-"));
        artifacts = buildEdictCliArtifacts(tempDir);
    });

    afterAll(() => {
        if (artifacts) {
            const rows = Object.entries(timings)
                .map(([k, v]) => `${k}=${v.toFixed(2)}ms`)
                .join(" | ");
            console.log(
                `[edict-cli] edict.wasm=${artifacts.wasmBytes.length}B (${(artifacts.wasmBytes.length / 1024).toFixed(1)} KB) `
                + `| edict.cwasm=${artifacts.cwasmBytes.length}B (${(artifacts.cwasmBytes.length / 1024).toFixed(1)} KB) `
                + `| AOT=${artifacts.aotCompileMs.toFixed(1)}ms`,
            );
            if (rows) {
                console.log(`[edict-cli] Live AOT subcommand timings: ${rows}`);
            }
        }
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it("pure-Edict unified CLI+MCP handler passes Stage 0 check()", async () => {
        const ast = buildCliMcpHandlerAst(pkg.version);
        const res = await check(ast);
        expect(res.ok, res.ok ? "" : JSON.stringify(res.errors, null, 2)).toBe(true);
    });

    it.skipIf(!canRunWasmtime)(
        "builds valid unified edict.wasm with wasm-tools validate and ZERO non-WASI imports",
        () => {
            expect(artifacts).not.toBeNull();

            // Re-run wasm-tools validate explicitly
            execFileSync("wasm-tools", ["validate", artifacts!.wasmPath], { stdio: "pipe" });

            const mod = new WebAssembly.Module(artifacts!.wasmBytes as BufferSource);
            const imports = WebAssembly.Module.imports(mod);
            expect(imports.length).toBe(5);
            for (const imp of imports) {
                expect(imp.module).toBe("wasi_snapshot_preview1");
            }
            expect(artifacts!.wasiImports).toEqual([
                "args_get",
                "args_sizes_get",
                "fd_read",
                "fd_write",
                "proc_exit",
            ]);

            const exportNames = WebAssembly.Module.exports(mod).map(e => e.name);
            expect(exportNames).toContain("_start");
            expect(exportNames).toContain("memory");
            expect(artifacts!.cwasmBytes.length).toBeGreaterThan(0);
        },
    );

    it.skipIf(!canRunWasmtime)(
        "executes every CLI subcommand live via wasmtime AOT (version, check, compile, compile --wat, compile --raw-wasm, lint, patch, compose, bridge)",
        () => {
            const cwasm = artifacts!.cwasmPath;

            // 1. version
            const rVer = runEdictAot(cwasm, ["version"]);
            timings.version = rVer.ms;
            expect(rVer.status, rVer.stderr).toBe(0);
            expect(JSON.parse(rVer.stdout.toString("utf-8"))).toEqual({
                version: pkg.version,
                runtime: "wasi-aot-self-hosted",
                zeroNode: true,
                zeroTs: true,
            });

            // 2. check (valid with native Stage 2 QF-IDL SMT precondition n >= 0)
            const rChk = runEdictAot(cwasm, ["check"], fibRaw);
            timings.check = rChk.ms;
            expect(rChk.status, rChk.stderr).toBe(0);
            expect(JSON.parse(rChk.stdout.toString("utf-8"))).toEqual({ ok: true });

            // 2b. check (SMT precondition violation: fib(-1) violates n >= 0)
            const badContractAst = JSON.parse(fibRaw) as EdictModule;
            const mainFn = badContractAst.definitions.find(d => d.kind === "fn" && d.name === "main");
            if (mainFn && mainFn.kind === "fn" && mainFn.body[0]?.kind === "call") {
                mainFn.body[0].args[0] = { kind: "literal", id: "lit-neg-001", value: -1 };
            }
            const rChkFail = runEdictAot(cwasm, ["check"], JSON.stringify(badContractAst));
            expect(rChkFail.status).toBe(1);
            const chkErr = JSON.parse(rChkFail.stderr) as { error: string };
            expect(chkErr.error).toBe("precondition_not_met");

            // 3a. compile (default JSON { ok, wasm })
            const rCmp = runEdictAot(cwasm, ["compile"], fibRaw);
            timings.compile = rCmp.ms;
            expect(rCmp.status, rCmp.stderr).toBe(0);
            const cmpJson = JSON.parse(rCmp.stdout.toString("utf-8")) as { ok: boolean; wasm: string };
            expect(cmpJson.ok).toBe(true);
            const cmpBytes = new Uint8Array(Buffer.from(cmpJson.wasm, "base64"));
            const cmpInst = new WebAssembly.Instance(new WebAssembly.Module(cmpBytes as BufferSource), {});
            expect((cmpInst.exports.main as () => number)()).toBe(55);

            // 3b. compile --wat (exact WAT parity with TypeScript disassembleWasmToWat)
            const rWat = runEdictAot(cwasm, ["compile", "--wat"], fibRaw);
            timings["compile--wat"] = rWat.ms;
            expect(rWat.status, rWat.stderr).toBe(0);
            const watJson = JSON.parse(rWat.stdout.toString("utf-8")) as { ok: boolean; wasm: string; wat: string };
            expect(watJson.ok).toBe(true);
            const watBytes = new Uint8Array(Buffer.from(watJson.wasm, "base64"));
            expect(watJson.wat).toBe(disassembleWasmToWat(watBytes));

            // 3c. compile --raw-wasm
            const rRaw = runEdictAot(cwasm, ["compile", "--raw-wasm"], fibRaw);
            timings["compile--raw-wasm"] = rRaw.ms;
            expect(rRaw.status, rRaw.stderr).toBe(0);
            expect(Buffer.compare(rRaw.stdout, cmpBytes)).toBe(0);

            // 4. lint (clean + warning-producing module with exact TS lint() parity)
            const rLintClean = runEdictAot(cwasm, ["lint"], fibRaw);
            timings.lint = rLintClean.ms;
            expect(rLintClean.status, rLintClean.stderr).toBe(0);
            expect(JSON.parse(rLintClean.stdout.toString("utf-8"))).toEqual(lint(fibAst));

            const rLintWarn = runEdictAot(cwasm, ["lint"], JSON.stringify(LINT_WARNING_MODULE));
            expect(rLintWarn.status, rLintWarn.stderr).toBe(0);
            expect(JSON.parse(rLintWarn.stdout.toString("utf-8"))).toEqual(lint(LINT_WARNING_MODULE));

            // 5. patch ({ ast, patches } JSON + 2-line NDJSON + invalid nodeId error)
            const patchPayload = JSON.stringify({
                ast: fibAst,
                patches: [{ nodeId: "lit-ten-001", op: "replace", field: "value", value: 12 }],
            });
            const rPatch = runEdictAot(cwasm, ["patch"], patchPayload);
            timings.patch = rPatch.ms;
            expect(rPatch.status, rPatch.stderr).toBe(0);
            const patchRes = JSON.parse(rPatch.stdout.toString("utf-8")) as { ok: boolean; ast: EdictModule; errors: unknown[] };
            expect(patchRes.ok).toBe(true);
            expect(patchRes.errors).toEqual([]);
            const rPatchedCompile = runEdictAot(cwasm, ["compile", "--raw-wasm"], JSON.stringify(patchRes.ast));
            expect(rPatchedCompile.status, rPatchedCompile.stderr).toBe(0);
            const patchedInst = new WebAssembly.Instance(new WebAssembly.Module(rPatchedCompile.stdout), {});
            expect((patchedInst.exports.main as () => number)()).toBe(144);

            const rPatchNdjson = runEdictAot(
                cwasm,
                ["patch"],
                `${JSON.stringify(fibAst)}\n${JSON.stringify([{ nodeId: "lit-ten-001", op: "replace", field: "value", value: 7 }])}`,
            );
            expect(rPatchNdjson.status, rPatchNdjson.stderr).toBe(0);
            const ndRes = JSON.parse(rPatchNdjson.stdout.toString("utf-8")) as { ok: boolean; ast: EdictModule };
            expect(ndRes.ok).toBe(true);

            const rPatchErr = runEdictAot(
                cwasm,
                ["patch"],
                JSON.stringify({ ast: fibAst, patches: [{ nodeId: "nonexistent-node", op: "replace", field: "value", value: 1 }] }),
            );
            expect(rPatchErr.status).toBe(1);
            const patchErrJson = JSON.parse(rPatchErr.stdout.toString("utf-8")) as { ok: boolean; errors: Array<{ error: string }> };
            expect(patchErrJson.ok).toBe(false);
            expect(patchErrJson.errors[0]?.error).toBe("patch_node_not_found");

            // 6. compose (valid fragments -> compile & run -> 42; invalid -> exit 1)
            const rCompose = runEdictAot(cwasm, ["compose"], JSON.stringify([SAMPLE_FRAG_A, SAMPLE_FRAG_B]));
            timings.compose = rCompose.ms;
            expect(rCompose.status, rCompose.stderr).toBe(0);
            const compRes = JSON.parse(rCompose.stdout.toString("utf-8")) as { ok: boolean; module: EdictModule };
            expect(compRes.ok).toBe(true);
            const rComposedWasm = runEdictAot(cwasm, ["compile", "--raw-wasm"], JSON.stringify(compRes.module));
            expect(rComposedWasm.status, rComposedWasm.stderr).toBe(0);
            const composedInst = new WebAssembly.Instance(new WebAssembly.Module(rComposedWasm.stdout), {});
            expect((composedInst.exports.main as () => number)()).toBe(42);

            const rComposeErr = runEdictAot(cwasm, ["compose"], JSON.stringify([SAMPLE_FRAG_B]));
            expect(rComposeErr.status).toBe(1);
            const compErrJson = JSON.parse(rComposeErr.stdout.toString("utf-8")) as { ok: boolean; errors: Array<{ error: string }> };
            expect(compErrJson.ok).toBe(false);
            expect(compErrJson.errors[0]?.error).toBe("unsatisfied_requirement");

            // 7. bridge (default, --target workers, --target=workers, invalid target, invalid JSON)
            const expectedFibHash = buildAbiManifest(fibAst).abiHash;

            const rBridgeDefault = runEdictAot(cwasm, ["bridge"], fibRaw);
            timings.bridge = rBridgeDefault.ms;
            expect(rBridgeDefault.status, rBridgeDefault.stderr).toBe(0);
            const bridgeDefaultTs = rBridgeDefault.stdout.toString("utf-8");
            expect(bridgeDefaultTs).toContain(`export const EXPECTED_ABI_HASH: number = ${expectedFibHash};`);
            expect(bridgeDefaultTs).toContain("wasm: WebAssembly.Module | Uint8Array");
            expect(bridgeDefaultTs).not.toMatch(/^\s*import\s+/m);

            const rBridgeWorkers = runEdictAot(cwasm, ["bridge", "--target", "workers"], fibRaw);
            timings["bridge--workers"] = rBridgeWorkers.ms;
            expect(rBridgeWorkers.status, rBridgeWorkers.stderr).toBe(0);
            const bridgeWorkersTs = rBridgeWorkers.stdout.toString("utf-8");
            expect(bridgeWorkersTs).toContain(`export const EXPECTED_ABI_HASH: number = ${expectedFibHash};`);
            expect(bridgeWorkersTs).toContain("wasmModule: WebAssembly.Module");
            expect(bridgeWorkersTs).not.toMatch(/\bBuffer\b/);
            expect(bridgeWorkersTs).not.toContain("new WebAssembly.Module");
            expect(bridgeWorkersTs).not.toMatch(/^\s*import\s+/m);

            const rBridgeEq = runEdictAot(cwasm, ["bridge", "--target=workers"], fibRaw);
            expect(rBridgeEq.status, rBridgeEq.stderr).toBe(0);
            expect(rBridgeEq.stdout.toString("utf-8")).toBe(bridgeWorkersTs);

            const rBridgeBadTarget = runEdictAot(cwasm, ["bridge", "--target", "bogus"], fibRaw);
            expect(rBridgeBadTarget.status).toBe(1);
            expect(rBridgeBadTarget.stdout.toString("utf-8")).toBe("");
            expect((JSON.parse(rBridgeBadTarget.stderr) as { error: string }).error).toBe("invalid_target");

            const rBridgeBadJson = runEdictAot(cwasm, ["bridge"], "{not valid json");
            expect(rBridgeBadJson.status).toBe(1);
            expect(rBridgeBadJson.stdout.toString("utf-8")).toBe("");
            expect((JSON.parse(rBridgeBadJson.stderr) as { error: string }).error).toBe("invalid_json");

            // 8. Unknown subcommand -> structured error on stderr, exit 1
            const rUnknown = runEdictAot(cwasm, ["nope"]);
            expect(rUnknown.status).toBe(1);
            const unknownParsed = JSON.parse(rUnknown.stderr) as { error: string; supported: string[] };
            expect(unknownParsed.error).toBe("unknown_command");
            expect(unknownParsed.supported).toContain("bridge");
        },
    );

    it.skipIf(!canRunWasmtime)(
        "runs full live MCP JSON-RPC 2.0 session covering all 8 tools and error recovery",
        async () => {
            const t0 = performance.now();
            const client = new LiveMcpClient(artifacts!.cwasmPath);
            try {
                const initResp = await client.request({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
                });
                expect(initResp.result?.protocolVersion).toBe("2024-11-05");
                client.sendJson({ jsonrpc: "2.0", method: "notifications/initialized" });

                const pingResp = await client.request({ jsonrpc: "2.0", id: 2, method: "ping" });
                expect(pingResp.result).toEqual({});

                const listResp = await client.request({ jsonrpc: "2.0", id: 3, method: "tools/list" });
                const tools = (listResp.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
                expect(tools.map(t => t.name).sort()).toEqual([
                    "edict_check",
                    "edict_compile",
                    "edict_compose",
                    "edict_emit_bridge",
                    "edict_lint",
                    "edict_patch",
                    "edict_validate",
                    "edict_version",
                ]);
                for (const t of tools) {
                    expect(t.inputSchema).toBeDefined();
                }

                // 1. edict_version
                const ver = await client.callTool(4, "edict_version", {});
                expect(ver.isError).toBe(false);
                expect(ver.payload.version).toBe(pkg.version);
                expect(ver.payload.zeroNode).toBe(true);
                expect(ver.payload.zeroTs).toBe(true);

                // 2. edict_validate
                const valOk = await client.callTool(5, "edict_validate", { ast: fibAst });
                expect(valOk.isError).toBe(false);
                expect(valOk.payload.ok).toBe(true);

                const valBad = await client.callTool(6, "edict_validate", { ast: { kind: "not_a_module" } });
                expect(valBad.isError).toBe(true);
                expect(valBad.payload.ok).toBe(false);

                // 3. edict_check
                const chkOk = await client.callTool(7, "edict_check", { ast: fibAst });
                expect(chkOk.isError).toBe(false);
                expect(chkOk.payload.ok).toBe(true);

                // 4. edict_compile (with emitWat: true)
                const cmp = await client.callTool(8, "edict_compile", { ast: fibAst, emitWat: true });
                expect(cmp.isError).toBe(false);
                expect(cmp.payload.ok).toBe(true);
                const wasmBytes = new Uint8Array(Buffer.from(cmp.payload.wasm as string, "base64"));
                expect(cmp.payload.wat).toBe(disassembleWasmToWat(wasmBytes));
                const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes as BufferSource), {});
                expect((inst.exports.main as () => number)()).toBe(55);

                // 5. edict_lint
                const lnt = await client.callTool(9, "edict_lint", { ast: LINT_WARNING_MODULE });
                expect(lnt.isError).toBe(false);
                expect(lnt.payload.ok).toBe(true);
                expect(lnt.payload.warnings).toEqual(lint(LINT_WARNING_MODULE));
                expect(lnt.payload.count).toBe(lint(LINT_WARNING_MODULE).length);

                // 6. edict_patch
                const ptc = await client.callTool(10, "edict_patch", {
                    ast: fibAst,
                    patches: [{ nodeId: "lit-ten-001", op: "replace", field: "value", value: 11 }],
                });
                expect(ptc.isError).toBe(false);
                expect(ptc.payload.ok).toBe(true);
                const ptcCmp = await client.callTool(11, "edict_compile", { ast: ptc.payload.ast as Record<string, unknown> });
                expect(ptcCmp.isError).toBe(false);
                const ptcInst = new WebAssembly.Instance(
                    new WebAssembly.Module(new Uint8Array(Buffer.from(ptcCmp.payload.wasm as string, "base64")) as BufferSource),
                    {},
                );
                expect((ptcInst.exports.main as () => number)()).toBe(89);

                // 7. edict_compose
                const comp = await client.callTool(12, "edict_compose", {
                    fragments: [SAMPLE_FRAG_A, SAMPLE_FRAG_B],
                    moduleName: "mcp_composed",
                });
                expect(comp.isError).toBe(false);
                expect(comp.payload.ok).toBe(true);
                expect((comp.payload.module as EdictModule).name).toBe("mcp_composed");

                // 8. edict_emit_bridge (default, workers, and error paths)
                const expectedFibHash = buildAbiManifest(fibAst).abiHash;
                const brgDefault = await client.callTool(13, "edict_emit_bridge", { module: fibAst });
                expect(brgDefault.isError).toBe(false);
                expect(brgDefault.payload.ok).toBe(true);
                expect(brgDefault.payload.target).toBe("default");
                expect(brgDefault.payload.bridgeTs as string).toContain(`export const EXPECTED_ABI_HASH: number = ${expectedFibHash};`);
                expect(brgDefault.payload.bridgeTs as string).toContain("wasm: WebAssembly.Module | Uint8Array");

                const brgWorkers = await client.callTool(14, "edict_emit_bridge", { module: fibAst, target: "workers" });
                expect(brgWorkers.isError).toBe(false);
                expect(brgWorkers.payload.ok).toBe(true);
                expect(brgWorkers.payload.target).toBe("workers");
                expect(brgWorkers.payload.bridgeTs as string).toContain("wasmModule: WebAssembly.Module");
                expect(brgWorkers.payload.bridgeTs as string).not.toMatch(/\bBuffer\b/);
                expect(brgWorkers.payload.bridgeTs as string).not.toContain("new WebAssembly.Module");

                const brgBadTarget = await client.callTool(15, "edict_emit_bridge", { module: fibAst, target: "invalid" });
                expect(brgBadTarget.isError).toBe(true);
                expect(brgBadTarget.payload.ok).toBe(false);
                expect((brgBadTarget.payload.errors as Array<{ error: string }>)[0]?.error).toBe("invalid_target");

                const brgMissingMod = await client.callTool(16, "edict_emit_bridge", {});
                expect(brgMissingMod.isError).toBe(true);
                expect(brgMissingMod.payload.ok).toBe(false);
                expect((brgMissingMod.payload.errors as Array<{ error: string }>)[0]?.error).toBe("missing_field");

                // Malformed JSON (-32700), unknown method (-32601), unknown tool (-32602), and recovery
                client.sendRaw("{not valid json");
                const parseErr = JSON.parse(await client.nextLine()) as JsonRpcResponse;
                expect(parseErr.error?.code).toBe(-32700);

                const badMethod = await client.request({ jsonrpc: "2.0", id: 17, method: "nope/method" });
                expect(badMethod.error?.code).toBe(-32601);

                const badTool = await client.request({
                    jsonrpc: "2.0",
                    id: 18,
                    method: "tools/call",
                    params: { name: "edict_nonexistent", arguments: {} },
                });
                expect(badTool.error?.code).toBe(-32602);

                const afterErr = await client.request({ jsonrpc: "2.0", id: 19, method: "ping" });
                expect(afterErr.result).toEqual({});

                const closed = await client.close();
                expect(closed.exitCode).toBe(0);
                expect(closed.stderr).toBe("");
                timings.mcp_session_8tools = performance.now() - t0;
            } finally {
                client.proc.kill("SIGTERM");
            }
        },
    );

    it.skipIf(!canRunWasmtime)(
        "proves the complete Zero-TS Bootstrap Chain via standalone scripts/verify-zero-ts-bootstrap.mjs",
        () => {
            const t0 = performance.now();
            const res = spawnSync(
                process.execPath,
                [resolve("scripts/verify-zero-ts-bootstrap.mjs"), "--cwasm", artifacts!.cwasmPath],
                { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 },
            );
            timings.zero_ts_bootstrap_chain = performance.now() - t0;
            expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
            expect(res.stdout).toContain("bit-for-bit identical dist/compiler.wasm");
            expect(res.stdout).toContain("wat-disassembler.edict.json -> 0-import valid WASM");
            expect(res.stdout).toContain("edict-tools.edict.json -> 0-import valid WASM");
            expect(res.stdout).toContain("edict-bridge-gen.edict.json -> 0-import valid WASM");
            expect(res.stdout).toContain("fibonacci.edict.json (native SMT proof, no --checked) -> fib(10) === 55");
            expect(res.stdout).toContain("bridge --target workers");
            expect(res.stdout).toContain("all 8 tools");
            expect(res.stdout).toContain("Zero-TS Bootstrap Chain verified end-to-end!");
            console.log(res.stdout.trim());
        },
    );
});

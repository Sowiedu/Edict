// =============================================================================
// Milestone 3b: Standalone Zero-Node WASI + Cranelift AOT MCP Server Tests
// =============================================================================
// Verifies `scripts/build-wasi-mcp.ts` end-to-end:
//   1. Pure-Edict MCP JSON-RPC 2.0 handler + `bootstrap/wat-disassembler.edict.json`
//      passes Stage 0 multi-module checking and compiles via Stage 2 with zero JS imports
//   2. Linked `edict-wasi-mcp.wasm` passes `wasm-tools validate` and imports ONLY
//      `wasi_snapshot_preview1` (`args_get`, `args_sizes_get`, `fd_read`, `fd_write`, `proc_exit`)
//   3. Live interactive `wasmtime run --allow-precompiled edict-wasi-mcp.cwasm`
//      stdio JSON-RPC 2.0 session covering:
//        - initialize + notifications/initialized + ping
//        - tools/list (4 tools with inputSchema)
//        - tools/call edict_version
//        - tools/call edict_validate (full v1.1, compact v1.0, invalid schema, semantic-only error)
//        - tools/call edict_check (valid fibonacci, valid arithmetic, undefined_reference, precondition_not_met)
//        - tools/call edict_compile on examples/fibonacci.edict.json -> fib(10) === 55
//        - tools/call edict_compile with emitWat: true -> exact WAT parity with disassembleWasmToWat
//        - tools/call edict_compile on compact AST with static regex -> 0 host imports & exact match
//        - Unknown method (-32601) + malformed JSON (-32700) + recovery on subsequent valid request
//   4. Cold-start + full `initialize -> edict_compile -> response` latency benchmark
//      comparing WASI Cranelift AOT vs Node MCP server startup.

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EdictModule } from "../../src/ast/nodes.js";
import { disassembleWasmToWat } from "../../src/codegen/wasm-disassembler.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { checkMultiModule } from "../../src/multi-module.js";
import {
    buildMcpHandlerAst,
    buildWasiMcpArtifacts,
    type BuildWasiMcpResult,
} from "../../scripts/build-wasi-mcp.js";

function hasCommand(cmd: string): boolean {
    const r = spawnSync(cmd, ["--version"], { stdio: "ignore" });
    return r.status === 0;
}

function writeWasmString(
    memory: WebAssembly.Memory,
    alloc: (size: number) => number,
    str: string,
): number {
    const encoded = new TextEncoder().encode(str);
    const ptr = alloc(4 + encoded.length);
    new DataView(memory.buffer).setInt32(ptr, encoded.length, true);
    new Uint8Array(memory.buffer, ptr + 4, encoded.length).set(encoded);
    return ptr;
}

interface JsonRpcResponse {
    jsonrpc: string;
    id: number | string | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
}

class LiveStdioMcpClient {
    readonly proc: ChildProcessWithoutNullStreams;
    private readonly lineQueue: string[] = [];
    private readonly waiters: Array<(line: string) => void> = [];
    private stderrChunks: string[] = [];
    private closed = false;

    constructor(command: string, args: string[]) {
        this.proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
        const rl = createInterface({ input: this.proc.stdout });
        rl.on("line", (line: string) => {
            const waiter = this.waiters.shift();
            if (waiter) {
                waiter(line);
            } else {
                this.lineQueue.push(line);
            }
        });
        this.proc.stderr.on("data", (chunk: Buffer) => {
            this.stderrChunks.push(chunk.toString("utf-8"));
        });
        this.proc.on("close", () => {
            this.closed = true;
            while (this.waiters.length > 0) {
                const w = this.waiters.shift()!;
                w("");
            }
        });
    }

    sendRaw(line: string): void {
        this.proc.stdin.write(`${line}\n`);
    }

    sendJson(obj: unknown): void {
        this.sendRaw(JSON.stringify(obj));
    }

    async nextLine(timeoutMs = 15000): Promise<string> {
        if (this.lineQueue.length > 0) {
            return this.lineQueue.shift()!;
        }
        if (this.closed) {
            throw new Error(`MCP server exited unexpectedly. stderr=${this.stderr}`);
        }
        return await new Promise<string>((resolvePromise, rejectPromise) => {
            const timer = setTimeout(() => {
                rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for MCP stdout line. stderr=${this.stderr}`));
            }, timeoutMs);
            this.waiters.push((line: string) => {
                clearTimeout(timer);
                resolvePromise(line);
            });
        });
    }

    async request(obj: unknown, timeoutMs = 15000): Promise<JsonRpcResponse> {
        this.sendJson(obj);
        const line = await this.nextLine(timeoutMs);
        return JSON.parse(line) as JsonRpcResponse;
    }

    async close(): Promise<{ exitCode: number | null; stderr: string }> {
        this.proc.stdin.end();
        const exitCode = await new Promise<number | null>((resolvePromise) => {
            if (this.closed) {
                resolvePromise(this.proc.exitCode);
                return;
            }
            this.proc.once("close", (code) => resolvePromise(code));
        });
        return { exitCode, stderr: this.stderr };
    }

    get stderr(): string {
        return this.stderrChunks.join("");
    }
}

async function runOneShotMcpCompileLatency(
    command: string,
    args: string[],
    astObj: unknown,
): Promise<{ totalMs: number; initMs: number; compileMs: number; wasmBytes: Uint8Array }> {
    const t0 = performance.now();
    const client = new LiveStdioMcpClient(command, args);
    try {
        const initResp = await client.request({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "bench-client", version: "1.0.0" },
            },
        }, 30000);
        const tInit = performance.now();
        expect(initResp.result).toBeDefined();

        client.sendJson({ jsonrpc: "2.0", method: "notifications/initialized" });

        const compResp = await client.request({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "edict_compile", arguments: { ast: astObj } },
        }, 30000);
        const tEnd = performance.now();

        const content = (compResp.result as { content: Array<{ type: string; text: string }> }).content;
        const payload = JSON.parse(content[0]!.text) as { wasm: string };
        expect(typeof payload.wasm).toBe("string");
        const wasmBytes = new Uint8Array(Buffer.from(payload.wasm, "base64"));

        return {
            totalMs: tEnd - t0,
            initMs: tInit - t0,
            compileMs: tEnd - tInit,
            wasmBytes,
        };
    } finally {
        client.proc.kill("SIGTERM");
    }
}

describe("Milestone 3b: Standalone Zero-Node WASI + Cranelift AOT MCP Server", () => {
    const canRunWasmtime = hasCommand("wasmtime") && hasCommand("wasm-tools");
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf-8")) as { version: string };
    let tempDir = "";
    let artifacts: BuildWasiMcpResult | null = null;

    beforeAll(() => {
        if (!canRunWasmtime) return;
        tempDir = mkdtempSync(join(tmpdir(), "edict-wasi-mcp-test-"));
        artifacts = buildWasiMcpArtifacts({
            compilerWasmPath: resolve("dist/compiler.wasm"),
            watDisassemblerAstPath: resolve("bootstrap/wat-disassembler.edict.json"),
            packageJsonPath: resolve("package.json"),
            wasmOutPath: join(tempDir, "edict-wasi-mcp.wasm"),
            cwasmOutPath: join(tempDir, "edict-wasi-mcp.cwasm"),
        });
    });

    afterAll(() => {
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it("pure-Edict MCP handler + wat-disassembler passes Stage 0 multi-module check()", async () => {
        const watAst = JSON.parse(
            readFileSync(resolve("bootstrap/wat-disassembler.edict.json"), "utf-8"),
        ) as EdictModule;
        const mcpAst = buildMcpHandlerAst(pkg.version);
        const checked = await checkMultiModule([watAst, mcpAst]);
        expect(checked.ok, checked.ok ? "" : JSON.stringify(checked.errors, null, 2)).toBe(true);
    });

    it.skipIf(!canRunWasmtime)(
        "builds valid WASI binary with ZERO non-WASI imports and Cranelift AOT .cwasm",
        () => {
            expect(artifacts).not.toBeNull();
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

            const exports = WebAssembly.Module.exports(mod).map((e) => e.name);
            expect(exports).toContain("_start");
            expect(exports).toContain("memory");
            expect(artifacts!.cwasmBytes.length).toBeGreaterThan(0);
        },
    );

    it.skipIf(!canRunWasmtime)(
        "handles full live multi-request MCP stdio session over wasmtime AOT (init, tools/list, version, validate, check, compile, emitWat, compact+regex, errors & recovery)",
        async () => {
            const fibAst = JSON.parse(readFileSync(resolve("examples/fibonacci.edict.json"), "utf-8")) as EdictModule;
            const arithAst = JSON.parse(readFileSync(resolve("examples/arithmetic.edict.json"), "utf-8")) as EdictModule;

            const client = new LiveStdioMcpClient("wasmtime", [
                "run",
                "--allow-precompiled",
                artifacts!.cwasmPath,
            ]);

            try {
                // 1. initialize + notifications/initialized + ping
                const initResp = await client.request({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                        protocolVersion: "2024-11-05",
                        capabilities: {},
                        clientInfo: { name: "vitest-mcp-client", version: "1.0.0" },
                    },
                });
                expect(initResp).toEqual({
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                        protocolVersion: "2024-11-05",
                        capabilities: { tools: {} },
                        serverInfo: {
                            name: "edict-wasi-mcp",
                            version: pkg.version,
                        },
                    },
                });

                // Notification without "id" MUST be ignored (no stdout line emitted)
                client.sendJson({ jsonrpc: "2.0", method: "notifications/initialized" });

                // ping immediately after notification proves notification emitted no response
                const pingResp = await client.request({
                    jsonrpc: "2.0",
                    id: "ping-1",
                    method: "ping",
                });
                expect(pingResp).toEqual({
                    jsonrpc: "2.0",
                    id: "ping-1",
                    result: {},
                });

                // 2. tools/list
                const listResp = await client.request({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/list",
                });
                const tools = (listResp.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
                expect(tools.map((t) => t.name)).toEqual([
                    "edict_version",
                    "edict_validate",
                    "edict_check",
                    "edict_compile",
                ]);
                for (const tool of tools) {
                    expect(tool.inputSchema).toBeDefined();
                    expect(tool.inputSchema.type).toBe("object");
                }

                // 3. tools/call edict_version
                const verResp = await client.request({
                    jsonrpc: "2.0",
                    id: 3,
                    method: "tools/call",
                    params: { name: "edict_version", arguments: {} },
                });
                const verResult = verResp.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
                expect(verResult.isError).toBeUndefined();
                expect(verResult.content).toHaveLength(1);
                expect(verResult.content[0]!.type).toBe("text");
                const verJson = JSON.parse(verResult.content[0]!.text) as Record<string, unknown>;
                expect(verJson.version).toBe(pkg.version);
                expect(verJson.runtime).toBe("wasi-aot-self-hosted");
                expect(verJson.nodeRequired).toBe(false);
                expect(verJson.typescriptRequired).toBe(false);

                // 4a. tools/call edict_validate (full v1.1, compact v1.0, invalid schema, semantic-only error)
                const valFullResp = await client.request({
                    jsonrpc: "2.0",
                    id: 40,
                    method: "tools/call",
                    params: { name: "edict_validate", arguments: { ast: fibAst } },
                });
                const valFullRes = valFullResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(valFullRes.isError).toBeUndefined();
                expect(JSON.parse(valFullRes.content[0]!.text)).toEqual({ ok: true });

                const compactV10Ast = {
                    schemaVersion: "1.0",
                    k: "mod",
                    n: "compact_v10",
                    im: [],
                    ds: [
                        {
                            k: "fn",
                            n: "main",
                            ps: [],
                            fx: ["pure"],
                            rt: { k: "b", n: "Int" },
                            b: [{ k: "lit", v: 42 }],
                        },
                    ],
                };
                const valCompactResp = await client.request({
                    jsonrpc: "2.0",
                    id: 41,
                    method: "tools/call",
                    params: { name: "edict_validate", arguments: { ast: compactV10Ast } },
                });
                expect((valCompactResp.result as { isError?: boolean }).isError).toBeUndefined();
                expect(JSON.parse((valCompactResp.result as { content: Array<{ text: string }> }).content[0]!.text)).toEqual({ ok: true });

                const valBadResp = await client.request({
                    jsonrpc: "2.0",
                    id: 42,
                    method: "tools/call",
                    params: { name: "edict_validate", arguments: { ast: { kind: "not_a_module" } } },
                });
                const valBadRes = valBadResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(valBadRes.isError).toBe(true);
                const valBadPayload = JSON.parse(valBadRes.content[0]!.text) as { ok: boolean; errors: Array<{ error: string }> };
                expect(valBadPayload.ok).toBe(false);
                expect(valBadPayload.errors[0]!.error).toBe("invalid_module");

                const undefAst = {
                    kind: "module",
                    id: "mod-undef-001",
                    name: "undef_mod",
                    imports: [],
                    definitions: [
                        {
                            kind: "fn",
                            id: "fn-main-undef",
                            name: "main",
                            params: [],
                            effects: ["pure"],
                            returnType: { kind: "basic", name: "Int" },
                            contracts: [],
                            body: [{ kind: "ident", id: "id-missing-001", name: "missing_symbol" }],
                        },
                    ],
                };
                // Schema-valid AST with only a semantic error passes edict_validate
                const valSemOnlyResp = await client.request({
                    jsonrpc: "2.0",
                    id: 421,
                    method: "tools/call",
                    params: { name: "edict_validate", arguments: { ast: undefAst } },
                });
                expect((valSemOnlyResp.result as { isError?: boolean }).isError).toBeUndefined();
                expect(
                    JSON.parse((valSemOnlyResp.result as { content: Array<{ text: string }> }).content[0]!.text),
                ).toEqual({ ok: true });

                // 4b. tools/call edict_check (valid fibonacci, valid arithmetic, undefined_reference, precondition_not_met)
                const chkFibResp = await client.request({
                    jsonrpc: "2.0",
                    id: 4,
                    method: "tools/call",
                    params: { name: "edict_check", arguments: { ast: fibAst } },
                });
                const chkFibRes = chkFibResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(chkFibRes.isError).toBeUndefined();
                expect(JSON.parse(chkFibRes.content[0]!.text).ok).toBe(true);

                const chkArithResp = await client.request({
                    jsonrpc: "2.0",
                    id: 43,
                    method: "tools/call",
                    params: { name: "edict_check", arguments: { ast: arithAst } },
                });
                const chkArithRes = chkArithResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(chkArithRes.isError).toBeUndefined();
                expect(JSON.parse(chkArithRes.content[0]!.text)).toEqual({ ok: true });

                const chkBadResp = await client.request({
                    jsonrpc: "2.0",
                    id: 44,
                    method: "tools/call",
                    params: { name: "edict_check", arguments: { ast: undefAst } },
                });
                const chkBadRes = chkBadResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(chkBadRes.isError).toBe(true);
                const chkBadPayload = JSON.parse(chkBadRes.content[0]!.text) as {
                    ok: boolean;
                    errors: Array<{ error: string; name?: string }>;
                };
                expect(chkBadPayload.ok).toBe(false);
                expect(chkBadPayload.errors[0]!.error).toBe("undefined_reference");
                expect(chkBadPayload.errors[0]!.name).toBe("missing_symbol");

                // Violated contract (fib(-1) violates pre: n >= 0) must still fail edict_check!
                const badFibAst = JSON.parse(
                    readFileSync(resolve("examples/fibonacci.edict.json"), "utf-8").replace('"value": 10', '"value": -1'),
                );
                const chkPreFailResp = await client.request({
                    jsonrpc: "2.0",
                    id: 45,
                    method: "tools/call",
                    params: { name: "edict_check", arguments: { ast: badFibAst } },
                });
                const chkPreFailRes = chkPreFailResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(chkPreFailRes.isError).toBe(true);
                const chkPreFailPayload = JSON.parse(chkPreFailRes.content[0]!.text) as {
                    ok: boolean;
                    errors: Array<{ error: string }>;
                };
                expect(chkPreFailPayload.ok).toBe(false);
                expect(chkPreFailPayload.errors[0]!.error).toBe("precondition_not_met");

                // 5. tools/call edict_compile on examples/fibonacci.edict.json -> fib(10) === 55
                const compFibResp = await client.request({
                    jsonrpc: "2.0",
                    id: 5,
                    method: "tools/call",
                    params: { name: "edict_compile", arguments: { ast: fibAst } },
                });
                const compFibRes = compFibResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(compFibRes.isError).toBeUndefined();
                const compFibPayload = JSON.parse(compFibRes.content[0]!.text) as {
                    ok: boolean;
                    wasm: string;
                    sizeBytes: number;
                    wat?: string;
                };
                expect(compFibPayload.ok).toBe(true);
                expect(compFibPayload.wat).toBeUndefined();
                const fibWasm = new Uint8Array(Buffer.from(compFibPayload.wasm, "base64"));
                expect(compFibPayload.sizeBytes).toBe(fibWasm.length);

                const fibV8 = new WebAssembly.Instance(new WebAssembly.Module(fibWasm));
                expect((fibV8.exports.main as () => number)()).toBe(55);
                const fibInterp = wasmInstantiate(fibWasm).instance;
                expect((fibInterp.exports.main as () => number)()).toBe(55);

                // 6. tools/call edict_compile with emitWat: true -> pure-Edict WAT matches TS disassembler
                const compWatResp = await client.request({
                    jsonrpc: "2.0",
                    id: 6,
                    method: "tools/call",
                    params: { name: "edict_compile", arguments: { ast: fibAst, emitWat: true } },
                });
                const compWatRes = compWatResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(compWatRes.isError).toBeUndefined();
                const compWatPayload = JSON.parse(compWatRes.content[0]!.text) as {
                    ok: boolean;
                    wasm: string;
                    sizeBytes: number;
                    wat: string;
                };
                expect(compWatPayload.ok).toBe(true);
                const fibWasm2 = new Uint8Array(Buffer.from(compWatPayload.wasm, "base64"));
                expect(Buffer.compare(fibWasm, fibWasm2)).toBe(0);
                expect(compWatPayload.wat.startsWith("(module")).toBe(true);
                expect(compWatPayload.wat).toBe(disassembleWasmToWat(fibWasm2));

                // 7. tools/call edict_compile on compact AST with static regex -> 0 host imports & exact match
                const compactRegexAst = {
                    k: "mod",
                    n: "compact_regex_mcp",
                    im: [],
                    ds: [
                        {
                            k: "fn",
                            n: "matchesCode",
                            ex: true,
                            ps: [{ n: "s", t: { k: "b", n: "String" } }],
                            fx: ["pure"],
                            rt: { k: "b", n: "Bool" },
                            b: [
                                {
                                    k: "c",
                                    fn: { k: "id", n: "regexTest" },
                                    as: [
                                        { k: "lit", v: "^[a-z]+-[0-9]+$" },
                                        { k: "id", n: "s" },
                                    ],
                                },
                            ],
                        },
                        {
                            k: "fn",
                            n: "main",
                            ps: [],
                            fx: ["pure"],
                            rt: { k: "b", n: "Int" },
                            b: [
                                {
                                    k: "if",
                                    cd: {
                                        k: "bin",
                                        op: "and",
                                        l: { k: "c", fn: { k: "id", n: "matchesCode" }, as: [{ k: "lit", v: "item-42" }] },
                                        r: {
                                            k: "un",
                                            op: "not",
                                            od: { k: "c", fn: { k: "id", n: "matchesCode" }, as: [{ k: "lit", v: "BAD_99" }] },
                                        },
                                    },
                                    th: [{ k: "lit", v: 1 }],
                                    el: [{ k: "lit", v: 0 }],
                                },
                            ],
                        },
                    ],
                };
                const compRegexResp = await client.request({
                    jsonrpc: "2.0",
                    id: 7,
                    method: "tools/call",
                    params: { name: "edict_compile", arguments: { ast: compactRegexAst } },
                });
                const compRegexRes = compRegexResp.result as { content: Array<{ text: string }>; isError?: boolean };
                expect(compRegexRes.isError).toBeUndefined();
                const compRegexPayload = JSON.parse(compRegexRes.content[0]!.text) as {
                    ok: boolean;
                    wasm: string;
                    sizeBytes: number;
                };
                expect(compRegexPayload.ok).toBe(true);
                const regexWasm = new Uint8Array(Buffer.from(compRegexPayload.wasm, "base64"));
                expect(compRegexPayload.sizeBytes).toBe(regexWasm.length);

                const regexMod = new WebAssembly.Module(regexWasm);
                expect(WebAssembly.Module.imports(regexMod)).toEqual([]);
                const regexInst = new WebAssembly.Instance(regexMod);
                const mem = regexInst.exports.memory as WebAssembly.Memory;
                const alloc = regexInst.exports.__alloc as (n: number) => number;
                const matchesCode = regexInst.exports.matchesCode as (p: number) => number;
                expect((regexInst.exports.main as () => number)()).toBe(1);
                expect(matchesCode(writeWasmString(mem, alloc, "abc-123"))).toBe(1);
                expect(matchesCode(writeWasmString(mem, alloc, "abc-"))).toBe(0);
                expect(matchesCode(writeWasmString(mem, alloc, "ABC-123"))).toBe(0);

                // 8. Unknown method (-32601) + malformed JSON (-32700) + recovery on subsequent valid request!
                const unknownResp = await client.request({
                    jsonrpc: "2.0",
                    id: 8,
                    method: "nonexistent/method",
                });
                expect(unknownResp.id).toBe(8);
                expect(unknownResp.error?.code).toBe(-32601);

                client.sendRaw("{not valid json!!!");
                const parseErrLine = await client.nextLine();
                const parseErrResp = JSON.parse(parseErrLine) as JsonRpcResponse;
                expect(parseErrResp.id).toBeNull();
                expect(parseErrResp.error?.code).toBe(-32700);

                // Recovery: subsequent valid ping AND edict_compile still succeed cleanly!
                const recoveryPing = await client.request({
                    jsonrpc: "2.0",
                    id: 9,
                    method: "ping",
                });
                expect(recoveryPing).toEqual({ jsonrpc: "2.0", id: 9, result: {} });

                const recoveryCompile = await client.request({
                    jsonrpc: "2.0",
                    id: 10,
                    method: "tools/call",
                    params: { name: "edict_compile", arguments: { ast: arithAst } },
                });
                const recPayload = JSON.parse(
                    (recoveryCompile.result as { content: Array<{ text: string }> }).content[0]!.text,
                ) as { ok: boolean; wasm: string };
                expect(recPayload.ok).toBe(true);
                const arithInst = new WebAssembly.Instance(
                    new WebAssembly.Module(new Uint8Array(Buffer.from(recPayload.wasm, "base64"))),
                );
                expect((arithInst.exports.main as () => number)()).toBe(7);

                // 9. Large (>64KB) single-line request stress test: compile 508KB bootstrap/wat-disassembler.edict.json
                const bigAst = JSON.parse(
                    readFileSync(resolve("bootstrap/wat-disassembler.edict.json"), "utf-8"),
                ) as EdictModule;
                const bigCompResp = await client.request({
                    jsonrpc: "2.0",
                    id: 11,
                    method: "tools/call",
                    params: { name: "edict_compile", arguments: { ast: bigAst } },
                });
                const bigPayload = JSON.parse(
                    (bigCompResp.result as { content: Array<{ text: string }> }).content[0]!.text,
                ) as { ok: boolean; wasm: string; sizeBytes: number };
                expect(bigPayload.ok).toBe(true);
                const bigWasm = new Uint8Array(Buffer.from(bigPayload.wasm, "base64"));
                expect(bigPayload.sizeBytes).toBe(bigWasm.length);
                expect(WebAssembly.validate(bigWasm as BufferSource)).toBe(true);
                expect(WebAssembly.Module.imports(new WebAssembly.Module(bigWasm))).toEqual([]);

                // Clean EOF exit
                const { exitCode, stderr } = await client.close();
                expect(exitCode).toBe(0);
                expect(stderr).toBe("");
            } finally {
                if (!client.proc.killed && client.proc.exitCode === null) {
                    client.proc.kill("SIGTERM");
                }
            }
        },
    );

    it.skipIf(!canRunWasmtime)(
        "benchmarks cold-start + initialize -> edict_compile latency: WASI Cranelift AOT vs Node MCP server",
        async () => {
            const fibAst = JSON.parse(readFileSync(resolve("examples/fibonacci.edict.json"), "utf-8")) as EdictModule;

            // Warm up OS page cache for fair comparison, then average 3 runs
            const RUNS = 3;
            const aotRuns: number[] = [];
            const aotInitRuns: number[] = [];
            const aotCompileRuns: number[] = [];
            for (let i = 0; i < RUNS; i++) {
                const r = await runOneShotMcpCompileLatency(
                    "wasmtime",
                    ["run", "--allow-precompiled", artifacts!.cwasmPath],
                    fibAst,
                );
                const inst = new WebAssembly.Instance(new WebAssembly.Module(r.wasmBytes));
                expect((inst.exports.main as () => number)()).toBe(55);
                aotRuns.push(r.totalMs);
                aotInitRuns.push(r.initMs);
                aotCompileRuns.push(r.compileMs);
            }

            // Benchmark Node MCP server (compiled dist/mcp/server.js if present, else tsx src/mcp/server.ts)
            const distServerPath = resolve("dist/mcp/server.js");
            const useDistNode = existsSync(distServerPath);
            const nodeCmd = useDistNode ? process.execPath : resolve("node_modules/.bin/tsx");
            const nodeArgs = useDistNode ? [distServerPath] : [resolve("src/mcp/server.ts")];
            const nodeLabel = useDistNode ? "node dist/mcp/server.js" : "tsx src/mcp/server.ts";

            const nodeRuns: number[] = [];
            const nodeInitRuns: number[] = [];
            const nodeCompileRuns: number[] = [];
            for (let i = 0; i < RUNS; i++) {
                const r = await runOneShotMcpCompileLatency(nodeCmd, nodeArgs, fibAst);
                const inst = new WebAssembly.Instance(new WebAssembly.Module(r.wasmBytes));
                expect((inst.exports.main as () => number)()).toBe(55);
                nodeRuns.push(r.totalMs);
                nodeInitRuns.push(r.initMs);
                nodeCompileRuns.push(r.compileMs);
            }

            const avg = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
            const aotAvg = avg(aotRuns);
            const nodeAvg = avg(nodeRuns);

            console.log(
                `[WASI AOT MCP Benchmark] ` +
                `binary: .wasm=${artifacts!.wasmBytes.length}B (${(artifacts!.wasmBytes.length / 1024).toFixed(1)}KB), ` +
                `.cwasm=${artifacts!.cwasmBytes.length}B (${(artifacts!.cwasmBytes.length / 1024).toFixed(1)}KB) | ` +
                `WASI AOT cold-start+init+compile=${aotAvg.toFixed(1)}ms (init=${avg(aotInitRuns).toFixed(1)}ms, compile=${avg(aotCompileRuns).toFixed(1)}ms) ` +
                `vs Node (${nodeLabel})=${nodeAvg.toFixed(1)}ms (init=${avg(nodeInitRuns).toFixed(1)}ms, compile=${avg(nodeCompileRuns).toFixed(1)}ms) ` +
                `-> ${(nodeAvg / aotAvg).toFixed(1)}x faster`,
            );

            // WASI Cranelift AOT cold-start + compile must be dramatically faster than Node MCP startup
            expect(aotAvg).toBeLessThan(nodeAvg);
        },
        60000,
    );
});

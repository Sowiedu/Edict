#!/usr/bin/env node
// =============================================================================
// Zero-TS Bootstrap Chain Verifier (Pure Node + Wasmtime AOT, ZERO TypeScript)
// =============================================================================
// Proves the complete self-hosted Zero-TS Bootstrap Chain using ONLY
// `wasmtime run --allow-precompiled dist/edict.cwasm` (zero Stage 0 code, zero
// TypeScript compiler imports):
//   1. `edict.cwasm compile --checked --raw-wasm < bootstrap/compiler.edict.json`
//      reproduces `dist/compiler.wasm` bit-for-bit (identical SHA-256)
//   2. `edict.cwasm compile --raw-wasm < bootstrap/wat-disassembler.edict.json`
//      emits valid 0-import WASM exporting `disassemble_wasm`
//   3. `edict.cwasm compile --raw-wasm < bootstrap/edict-tools.edict.json`
//      emits valid 0-import WASM exporting `edict_lint`, `edict_patch`, `edict_compose`
//   4. `edict.cwasm compile --raw-wasm < examples/fibonacci.edict.json`
//      (full Stage 2 check + native QF-IDL SMT proof, NO `--checked`) emits
//      runnable WASM where `fib(10) === 55` and `main() === 55`
//   5. `edict.cwasm lint < examples/fibonacci.edict.json` runs natively in < 10 ms
//   6. `edict.cwasm mcp` completes a full live JSON-RPC 2.0 session across all 7 tools
//
// Usage:
//   node scripts/verify-zero-ts-bootstrap.mjs [--cwasm dist/edict.cwasm]

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

function sha256Hex(buf) {
    return createHash("sha256").update(buf).digest("hex");
}

function assert(cond, msg) {
    if (!cond) {
        throw new Error(`Zero-TS bootstrap verification failed: ${msg}`);
    }
}

function runEdictSync(cwasmPath, args, input) {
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

async function runLiveMcpSession(cwasmPath, fibAst) {
    const t0 = performance.now();
    const proc = spawn(
        "wasmtime",
        ["run", "--allow-precompiled", cwasmPath, "mcp"],
        { stdio: ["pipe", "pipe", "pipe"] },
    );

    const queue = [];
    const waiters = [];
    const stderrChunks = [];
    let closed = false;

    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
        const w = waiters.shift();
        if (w) w(line);
        else queue.push(line);
    });
    proc.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf-8")));
    proc.on("close", () => {
        closed = true;
        while (waiters.length > 0) waiters.shift()("");
    });

    const nextLine = () => {
        if (queue.length > 0) return Promise.resolve(queue.shift());
        if (closed) return Promise.reject(new Error(`MCP exited early: ${stderrChunks.join("")}`));
        return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`MCP timeout. stderr=${stderrChunks.join("")}`)), 15000);
            waiters.push((line) => {
                clearTimeout(timer);
                res(line);
            });
        });
    };

    const request = async (obj) => {
        proc.stdin.write(`${JSON.stringify(obj)}\n`);
        return JSON.parse(await nextLine());
    };

    try {
        // 1. initialize + notification + tools/list
        const initResp = await request({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "zero-ts-verifier", version: "1.0.0" } },
        });
        assert(initResp.result && initResp.result.protocolVersion === "2024-11-05", "MCP initialize failed");

        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

        const listResp = await request({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const toolNames = (listResp.result?.tools ?? []).map((t) => t.name).sort();
        const expectedTools = [
            "edict_check",
            "edict_compile",
            "edict_compose",
            "edict_lint",
            "edict_patch",
            "edict_validate",
            "edict_version",
        ];
        assert(JSON.stringify(toolNames) === JSON.stringify(expectedTools), `Unexpected tools/list: ${JSON.stringify(toolNames)}`);

        const callTool = async (id, name, args) => {
            const resp = await request({
                jsonrpc: "2.0",
                id,
                method: "tools/call",
                params: { name, arguments: args },
            });
            assert(resp.result && Array.isArray(resp.result.content) && resp.result.content.length > 0, `Tool ${name} returned invalid result`);
            return {
                isError: Boolean(resp.result.isError),
                payload: JSON.parse(resp.result.content[0].text),
            };
        };

        // Tool 1: edict_version
        const ver = await callTool(3, "edict_version", {});
        assert(!ver.isError && ver.payload.runtime === "wasi-aot-self-hosted" && ver.payload.zeroNode === true && ver.payload.zeroTs === true, "edict_version mismatch");

        // Tool 2: edict_validate
        const val = await callTool(4, "edict_validate", { ast: fibAst });
        assert(!val.isError && val.payload.ok === true, `edict_validate failed: ${JSON.stringify(val.payload)}`);

        // Tool 3: edict_check
        const chk = await callTool(5, "edict_check", { ast: fibAst });
        assert(!chk.isError && chk.payload.ok === true, `edict_check failed: ${JSON.stringify(chk.payload)}`);

        // Tool 4: edict_compile (with emitWat: true)
        const cmp = await callTool(6, "edict_compile", { ast: fibAst, emitWat: true });
        assert(!cmp.isError && cmp.payload.ok === true && typeof cmp.payload.wasm === "string" && typeof cmp.payload.wat === "string", "edict_compile failed");
        assert(cmp.payload.wat.includes("(module"), "edict_compile emitWat missing (module");
        const fibWasm = new Uint8Array(Buffer.from(cmp.payload.wasm, "base64"));
        const fibInst = new WebAssembly.Instance(new WebAssembly.Module(fibWasm), {});
        assert(fibInst.exports.main() === 55, `MCP compiled fib(10) via main() !== 55`);

        // Tool 5: edict_lint
        const lnt = await callTool(7, "edict_lint", { ast: fibAst });
        assert(!lnt.isError && lnt.payload.ok === true && Array.isArray(lnt.payload.warnings), "edict_lint failed");

        // Tool 6: edict_patch
        const ptc = await callTool(8, "edict_patch", {
            ast: fibAst,
            patches: [{ nodeId: "lit-ten-001", op: "replace", field: "value", value: 12 }],
        });
        assert(!ptc.isError && ptc.payload.ok === true && ptc.payload.ast, "edict_patch failed");
        const patchedCmp = await callTool(9, "edict_compile", { ast: ptc.payload.ast });
        const patchedInst = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(Buffer.from(patchedCmp.payload.wasm, "base64"))), {});
        assert(patchedInst.exports.main() === 144, `Patched fib(12) expected 144, got ${patchedInst.exports.main()}`);

        // Tool 7: edict_compose
        const fragA = {
            kind: "fragment",
            id: "frag-a-001",
            provides: ["inc"],
            requires: [],
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-inc-001",
                    name: "inc",
                    export: true,
                    params: [{ kind: "param", id: "p-x-001", name: "x", type: { kind: "basic", name: "Int" } }],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "binop", id: "b-inc-001", op: "+", left: { kind: "ident", id: "id-x-001", name: "x" }, right: { kind: "literal", id: "lit-1-001", value: 1 } }],
                },
            ],
        };
        const fragB = {
            kind: "fragment",
            id: "frag-b-001",
            provides: ["main"],
            requires: ["inc"],
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main-002",
                    name: "main",
                    export: true,
                    params: [],
                    effects: ["pure"],
                    returnType: { kind: "basic", name: "Int" },
                    contracts: [],
                    body: [{ kind: "call", id: "c-inc-001", fn: { kind: "ident", id: "id-inc-001", name: "inc" }, args: [{ kind: "literal", id: "lit-41-001", value: 41 }] }],
                },
            ],
        };
        const comp = await callTool(10, "edict_compose", { fragments: [fragA, fragB], moduleName: "composed_demo" });
        assert(!comp.isError && comp.payload.ok === true && comp.payload.module?.name === "composed_demo", `edict_compose failed: ${JSON.stringify(comp.payload)}`);

        proc.stdin.end();
        const exitCode = await new Promise((res) => {
            if (closed) res(proc.exitCode);
            else proc.once("close", (c) => res(c));
        });
        assert(exitCode === 0, `MCP exited with code ${exitCode}. stderr=${stderrChunks.join("")}`);

        return {
            ms: performance.now() - t0,
            toolCount: toolNames.length,
        };
    } catch (err) {
        proc.kill("SIGTERM");
        throw err;
    }
}

/**
 * Run the full Zero-TS Bootstrap Chain verification against `cwasmPath`.
 */
export async function verifyZeroTsBootstrap(options = {}) {
    const cwasmPath = resolve(options.cwasmPath ?? "dist/edict.cwasm");
    const compilerWasmPath = resolve(options.compilerWasmPath ?? "dist/compiler.wasm");
    const maxLintMs = options.maxLintMs ?? 10;

    assert(existsSync(cwasmPath), `Standalone AOT binary missing at ${cwasmPath}`);
    assert(existsSync(compilerWasmPath), `Stage 2 compiler missing at ${compilerWasmPath}`);

    const expectedCompilerWasm = readFileSync(compilerWasmPath);
    const compilerAstBytes = readFileSync(resolve("bootstrap/compiler.edict.json"));
    const watAstBytes = readFileSync(resolve("bootstrap/wat-disassembler.edict.json"));
    const toolsAstBytes = readFileSync(resolve("bootstrap/edict-tools.edict.json"));
    const fibAstBytes = readFileSync(resolve("examples/fibonacci.edict.json"));
    const fibAst = JSON.parse(fibAstBytes.toString("utf-8"));

    // 1. Self-reproduce dist/compiler.wasm bit-for-bit
    const rComp = runEdictSync(cwasmPath, ["compile", "--checked", "--raw-wasm"], compilerAstBytes);
    assert(rComp.status === 0, `compiler.edict.json failed (status=${rComp.status}): ${rComp.stderr}`);
    assert(
        Buffer.compare(rComp.stdout, expectedCompilerWasm) === 0,
        `compiler.wasm mismatch: expected ${expectedCompilerWasm.length}B (${sha256Hex(expectedCompilerWasm)}), got ${rComp.stdout.length}B (${sha256Hex(rComp.stdout)})`,
    );

    // 2. Compile bootstrap/wat-disassembler.edict.json -> valid 0-import WASM
    const rWat = runEdictSync(cwasmPath, ["compile", "--raw-wasm"], watAstBytes);
    assert(rWat.status === 0, `wat-disassembler.edict.json failed: ${rWat.stderr}`);
    const watMod = new WebAssembly.Module(rWat.stdout);
    assert(WebAssembly.Module.imports(watMod).length === 0, "wat-disassembler.wasm must have 0 imports");
    assert(WebAssembly.Module.exports(watMod).some((e) => e.name === "disassemble_wasm"), "wat-disassembler.wasm missing disassemble_wasm export");

    // 3. Compile bootstrap/edict-tools.edict.json -> valid 0-import WASM
    const rTools = runEdictSync(cwasmPath, ["compile", "--raw-wasm"], toolsAstBytes);
    assert(rTools.status === 0, `edict-tools.edict.json failed: ${rTools.stderr}`);
    const toolsMod = new WebAssembly.Module(rTools.stdout);
    assert(WebAssembly.Module.imports(toolsMod).length === 0, "edict-tools.wasm must have 0 imports");
    const toolsExports = WebAssembly.Module.exports(toolsMod).map((e) => e.name);
    for (const expName of ["edict_lint", "edict_patch", "edict_compose"]) {
        assert(toolsExports.includes(expName), `edict-tools.wasm missing ${expName} export`);
    }

    // 4. Compile examples/fibonacci.edict.json WITH full native Stage 2 SMT proof (NO --checked)
    const rFib = runEdictSync(cwasmPath, ["compile", "--raw-wasm"], fibAstBytes);
    assert(rFib.status === 0, `fibonacci.edict.json failed: ${rFib.stderr}`);
    const fibMod = new WebAssembly.Module(rFib.stdout);
    assert(WebAssembly.Module.imports(fibMod).length === 0, "fibonacci.wasm must have 0 imports");
    const fibInst = new WebAssembly.Instance(fibMod, {});
    assert(fibInst.exports.main() === 55, `Expected fib(10) via main() === 55, got ${fibInst.exports.main()}`);

    // 5. Native lint < 10 ms
    const rLint = runEdictSync(cwasmPath, ["lint"], fibAstBytes);
    assert(rLint.status === 0, `lint failed: ${rLint.stderr}`);
    const lintWarnings = JSON.parse(rLint.stdout.toString("utf-8"));
    assert(Array.isArray(lintWarnings), "lint output must be a JSON array");
    assert(rLint.ms < maxLintMs, `Native lint took ${rLint.ms.toFixed(2)}ms (expected < ${maxLintMs}ms)`);

    // 6. Live MCP stdio session across all 7 tools
    const mcpRes = await runLiveMcpSession(cwasmPath, fibAst);

    return {
        compilerWasmBytes: rComp.stdout.length,
        compilerSha256: sha256Hex(rComp.stdout),
        compilerMs: rComp.ms,
        watWasmBytes: rWat.stdout.length,
        watMs: rWat.ms,
        toolsWasmBytes: rTools.stdout.length,
        toolsMs: rTools.ms,
        fibWasmBytes: rFib.stdout.length,
        fibMs: rFib.ms,
        lintMs: rLint.ms,
        lintWarningCount: lintWarnings.length,
        mcpMs: mcpRes.ms,
        mcpToolCount: mcpRes.toolCount,
    };
}

const isMain =
    typeof process !== "undefined"
    && process.argv[1] !== undefined
    && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    let cwasmPath;
    for (let i = 2; i < process.argv.length; i++) {
        if (process.argv[i] === "--cwasm" && process.argv[i + 1]) {
            cwasmPath = process.argv[++i];
        }
    }
    const res = await verifyZeroTsBootstrap({ cwasmPath });
    console.log(`✓ [1/6] compiler.edict.json -> bit-for-bit identical dist/compiler.wasm (${res.compilerWasmBytes}B, sha256=${res.compilerSha256.slice(0, 16)}…, ${res.compilerMs.toFixed(1)}ms)`);
    console.log(`✓ [2/6] wat-disassembler.edict.json -> 0-import valid WASM (${res.watWasmBytes}B, ${res.watMs.toFixed(1)}ms)`);
    console.log(`✓ [3/6] edict-tools.edict.json -> 0-import valid WASM (${res.toolsWasmBytes}B, ${res.toolsMs.toFixed(1)}ms)`);
    console.log(`✓ [4/6] fibonacci.edict.json (native SMT proof, no --checked) -> fib(10) === 55 (${res.fibWasmBytes}B, ${res.fibMs.toFixed(1)}ms)`);
    console.log(`✓ [5/6] lint fibonacci.edict.json -> ${res.lintWarningCount} warnings in ${res.lintMs.toFixed(2)}ms (< 10ms)`);
    console.log(`✓ [6/6] mcp live JSON-RPC 2.0 session across all ${res.mcpToolCount} tools in ${res.mcpMs.toFixed(1)}ms`);
    console.log(`✓ Zero-TS Bootstrap Chain verified end-to-end!`);
}

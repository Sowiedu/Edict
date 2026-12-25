// =============================================================================
// Shipped-Build End-to-End Tests (F1–F8)
// =============================================================================
// Exercises every core Edict user flow exclusively through shipped build
// artifacts (dist/index.js, dist/compiler.wasm, dist/mcp/server.js,
// dist/browser.bundle.js, dist/quickjs/index.js, dist/edict-quickjs-check.js)
// with zero stand-ins and realistic domain inputs.

import { it, expect } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const DIST_INDEX_URL = pathToFileURL(resolve(ROOT, "dist/index.js")).href;
const DIST_BROWSER_BUNDLE_PATH = resolve(ROOT, "dist/browser.bundle.js");
const DIST_BROWSER_BUNDLE_URL = pathToFileURL(DIST_BROWSER_BUNDLE_PATH).href;
const DIST_QUICKJS_INDEX_URL = pathToFileURL(resolve(ROOT, "dist/quickjs/index.js")).href;
const DIST_QUICKJS_CHECK_BUNDLE = resolve(ROOT, "dist/edict-quickjs-check.js");
const DIST_COMPILER_WASM = resolve(ROOT, "dist/compiler.wasm");
const DIST_MCP_SERVER = resolve(ROOT, "dist/mcp/server.js");
const BOOTSTRAP_COMPILER_AST = resolve(ROOT, "bootstrap/compiler.edict.json");

type DistIndexModule = typeof import("../../src/index.js");
type DistBrowserModule = typeof import("../../src/browser.js");
type DistQuickJSModule = typeof import("../../src/quickjs/index.js");

let cachedDistIndex: DistIndexModule | null = null;
async function loadDistIndex(): Promise<DistIndexModule> {
    if (!cachedDistIndex) {
        cachedDistIndex = (await import(DIST_INDEX_URL)) as DistIndexModule;
    }
    return cachedDistIndex;
}

// =============================================================================
// Realistic AST Builder Helpers (no placeholders, deterministic unique IDs)
// =============================================================================

const INT_T = { kind: "basic", name: "Int" } as const;
const BOOL_T = { kind: "basic", name: "Bool" } as const;
const STR_T = { kind: "basic", name: "String" } as const;
const INT_ARR_T = { kind: "array", element: INT_T } as const;

function makeBuilder(prefix: string) {
    let seq = 0;
    const uid = (tag: string) => `${prefix}_${tag}_${++seq}`;
    const lit = (value: number | string | boolean) => ({ kind: "literal", id: uid("lit"), value });
    const id = (name: string) => ({ kind: "ident", id: uid("id"), name });
    const bin = (op: string, left: unknown, right: unknown) => ({
        kind: "binop",
        id: uid("bin"),
        op,
        left,
        right,
    });
    const call = (fnName: string, args: unknown[], customId?: string) => ({
        kind: "call",
        id: customId ?? uid("call"),
        fn: id(fnName),
        args,
    });
    const iff = (condition: unknown, thenBody: unknown[], elseBody: unknown[]) => ({
        kind: "if",
        id: uid("if"),
        condition,
        then: thenBody,
        else: elseBody,
    });
    const let_ = (name: string, type: unknown, value: unknown) => ({
        kind: "let",
        id: uid("let"),
        name,
        type,
        value,
    });
    const arr = (...elements: unknown[]) => ({ kind: "array", id: uid("arr"), elements });
    const pre = (condition: unknown, customId?: string) => ({
        kind: "pre",
        id: customId ?? uid("pre"),
        condition,
    });
    const post = (condition: unknown, customId?: string) => ({
        kind: "post",
        id: customId ?? uid("post"),
        condition,
    });
    const fn = (
        name: string,
        params: [string, unknown][],
        returnType: unknown,
        body: unknown[],
        opts: {
            effects?: string[];
            contracts?: unknown[];
            export?: boolean;
            total?: boolean;
        } = {},
    ) => ({
        kind: "fn",
        id: uid(`fn_${name}`),
        name,
        params: params.map(([pName, type]) => ({ kind: "param", id: uid(`p_${pName}`), name: pName, type })),
        effects: opts.effects ?? ["pure"],
        returnType,
        contracts: opts.contracts ?? [],
        ...(opts.export !== undefined ? { export: opts.export } : {}),
        ...(opts.total !== undefined ? { total: opts.total } : {}),
        body,
    });
    const mod = (name: string, definitions: unknown[]) => ({
        kind: "module",
        id: uid(`mod_${name}`),
        name,
        imports: [],
        definitions,
    });
    return { uid, lit, id, bin, call, iff, let_, arr, pre, post, fn, mod };
}

// =============================================================================
// F2 Helper: Real stdio JSON-RPC client for spawned `node dist/mcp/server.js`
// =============================================================================

interface JsonRpcResponse {
    jsonrpc: "2.0";
    id?: number | string;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
}

class StdioMcpClient {
    private readonly child;
    private buffer = "";
    private stderrText = "";
    private readonly pending = new Map<
        number,
        { resolve: (msg: JsonRpcResponse) => void; reject: (err: Error) => void }
    >();

    constructor(serverScriptPath: string) {
        this.child = spawn(process.execPath, [serverScriptPath], {
            cwd: ROOT,
            stdio: ["pipe", "pipe", "pipe"],
        });

        this.child.stdout.setEncoding("utf8");
        this.child.stdout.on("data", (chunk: string) => {
            this.buffer += chunk;
            let nlIdx = this.buffer.indexOf("\n");
            while (nlIdx !== -1) {
                const line = this.buffer.slice(0, nlIdx).trim();
                this.buffer = this.buffer.slice(nlIdx + 1);
                if (line.length > 0) {
                    const parsed = JSON.parse(line) as JsonRpcResponse;
                    if (typeof parsed.id === "number") {
                        const waiter = this.pending.get(parsed.id);
                        if (waiter) {
                            this.pending.delete(parsed.id);
                            waiter.resolve(parsed);
                        }
                    }
                }
                nlIdx = this.buffer.indexOf("\n");
            }
        });

        this.child.stderr.setEncoding("utf8");
        this.child.stderr.on("data", (chunk: string) => {
            this.stderrText += chunk;
        });

        this.child.on("exit", (code, signal) => {
            for (const [id, waiter] of this.pending) {
                this.pending.delete(id);
                waiter.reject(
                    new Error(
                        `MCP server exited (code=${code}, signal=${signal}) while waiting for request ${id}. stderr: ${this.stderrText}`,
                    ),
                );
            }
        });
    }

    request(id: number, method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
        return new Promise((resolvePromise, rejectPromise) => {
            this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
            const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
            this.child.stdin.write(payload + "\n");
        });
    }

    notify(method: string, params?: Record<string, unknown>): void {
        const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
        this.child.stdin.write(payload + "\n");
    }

    async close(): Promise<void> {
        this.child.stdin.end();
        await new Promise<void>((resolveClose) => {
            if (this.child.exitCode !== null || this.child.killed) {
                resolveClose();
                return;
            }
            const timer = setTimeout(() => {
                this.child.kill("SIGTERM");
                resolveClose();
            }, 2_000);
            this.child.once("exit", () => {
                clearTimeout(timer);
                resolveClose();
            });
        });
    }
}

// =============================================================================
// F1–F8 Shipped-Build End-to-End Flow Tests
// =============================================================================

it("F1: dist/index.js checks, verifies verdict integrity, compiles via dist/compiler.wasm, and executes via runDirect", async () => {
        const edict = await loadDistIndex();
        expect(edict.isSelfHostedCompilerAvailable()).toBe(true);

        const h = makeBuilder("f1");
        const missionAst = h.mod("mission_readiness", [
            h.fn(
                "readiness_percent",
                [
                    ["operationalUnits", INT_T],
                    ["authorizedUnits", INT_T],
                ],
                INT_T,
                [
                    h.bin(
                        "/",
                        h.bin("*", h.id("operationalUnits"), h.lit(100)),
                        h.id("authorizedUnits"),
                    ),
                ],
                {
                    contracts: [
                        h.pre(h.bin(">=", h.id("operationalUnits"), h.lit(0))),
                        h.pre(h.bin(">", h.id("authorizedUnits"), h.lit(0))),
                        h.post(h.bin(">=", h.id("result"), h.lit(0))),
                    ],
                },
            ),
            h.fn(
                "main",
                [],
                INT_T,
                [
                    h.call("print", [h.lit("OPCON-3 READY")]),
                    h.call("readiness_percent", [h.lit(48), h.lit(60)]),
                ],
                { effects: ["io"] },
            ),
        ]);

        const checked = await edict.check(missionAst);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        expect(checked.module).toBeDefined();
        expect(checked.verdict).toBeDefined();
        expect(checked.verdict!.provenContracts.length).toBeGreaterThanOrEqual(3);

        // Tamper-evident certificate passes on genuine module and rejects modified AST
        expect(edict.verifyVerdictIntegrity(checked.module!, checked.verdict!)).toBe(true);
        const tampered = structuredClone(checked.module!);
        const mainDef = tampered.definitions.find((d) => d.kind === "fn" && d.name === "main");
        if (mainDef && mainDef.kind === "fn") {
            const callExpr = mainDef.body[1];
            if (callExpr && callExpr.kind === "call" && callExpr.args[0]?.kind === "literal") {
                callExpr.args[0].value = 54;
            }
        }
        expect(edict.verifyVerdictIntegrity(tampered, checked.verdict!)).toBe(false);

        // Compile through default shipped self-hosted dist/compiler.wasm backend
        const compiled = edict.compile(checked.module!, { typeInfo: checked.typeInfo });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(`F1 compile failed: ${JSON.stringify(compiled.errors)}`);
        expect(Array.from(compiled.wasm.slice(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d]);

        // Execute real WASM binary and read back stdout + returnValue
        const runRes = await edict.runDirect(compiled.wasm, "main");
        expect(runRes.exitCode, runRes.error).toBe(0);
        expect(runRes.output).toBe("OPCON-3 READY");
        expect(runRes.returnValue).toBe(80);
    });

    it("F2: spawned node dist/mcp/server.js speaks stdio JSON-RPC for schema, check, compile, and run", async () => {
        const h = makeBuilder("f2");
        const dispatchAst = h.mod("warehouse_dispatch", [
            h.fn(
                "total_pallets",
                [
                    ["inbound", INT_T],
                    ["reserved", INT_T],
                ],
                INT_T,
                [h.bin("+", h.id("inbound"), h.id("reserved"))],
            ),
            h.fn(
                "main",
                [],
                INT_T,
                [
                    h.call("print", [h.lit("DISPATCH-742 CLEARED")]),
                    h.call("total_pallets", [h.lit(518), h.lit(224)]),
                ],
                { effects: ["io"] },
            ),
        ]);

        const client = new StdioMcpClient(DIST_MCP_SERVER);
        try {
            const initResp = await client.request(1, "initialize", {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "edict-shipped-e2e", version: "1.0.0" },
            });
            expect(initResp.error).toBeUndefined();
            const initResult = initResp.result as {
                serverInfo: { name: string };
                capabilities: { tools?: unknown };
            };
            expect(initResult.serverInfo.name).toBe("edict-compiler");
            expect(initResult.capabilities.tools).toBeDefined();

            client.notify("notifications/initialized");

            // 1. edict_schema
            const schemaResp = await client.request(2, "tools/call", {
                name: "edict_schema",
                arguments: { format: "minimal" },
            });
            expect(schemaResp.error).toBeUndefined();
            const schemaPayload = JSON.parse(
                ((schemaResp.result as { content: { text: string }[] }).content[0]!).text,
            ) as { format: string; tokenEstimate: number; schema: Record<string, unknown> };
            expect(schemaPayload.format).toBe("minimal");
            expect(schemaPayload.tokenEstimate).toBeGreaterThan(0);
            expect(schemaPayload.schema).toBeDefined();

            // 2. edict_check
            const checkResp = await client.request(3, "tools/call", {
                name: "edict_check",
                arguments: { ast: dispatchAst },
            });
            expect(checkResp.error).toBeUndefined();
            const checkToolRes = checkResp.result as { isError?: boolean; content: { text: string }[] };
            expect(checkToolRes.isError).toBeFalsy();
            expect(checkToolRes.content[0]!.text).toContain("passed all semantic checks");

            // 3. edict_compile
            const compileResp = await client.request(4, "tools/call", {
                name: "edict_compile",
                arguments: { ast: dispatchAst },
            });
            expect(compileResp.error).toBeUndefined();
            const compileToolRes = compileResp.result as { isError?: boolean; content: { text: string }[] };
            expect(compileToolRes.isError).toBeFalsy();
            const compiledPayload = JSON.parse(compileToolRes.content[0]!.text) as { wasm: string };
            expect(compiledPayload.wasm.startsWith("AGFzbQ")).toBe(true);

            // 4. edict_run
            const runResp = await client.request(5, "tools/call", {
                name: "edict_run",
                arguments: { wasmBase64: compiledPayload.wasm },
            });
            expect(runResp.error).toBeUndefined();
            const runToolRes = runResp.result as { isError?: boolean; content: { text: string }[] };
            expect(runToolRes.isError).toBeFalsy();
            const runPayload = JSON.parse(runToolRes.content[0]!.text) as {
                exitCode: number;
                output: string;
                returnValue: number;
            };
            expect(runPayload.exitCode).toBe(0);
            expect(runPayload.output).toBe("DISPATCH-742 CLEARED");
            expect(runPayload.returnValue).toBe(742);
        } finally {
            await client.close();
        }
    });

    it("F3: multi-export zero-import pure string+enum+record WASM library runs through compiled TS bridge", async () => {
        const edict = await loadDistIndex();
        const h = makeBuilder("f3");

        const manifestRecord = {
            kind: "record",
            id: h.uid("rec_manifest"),
            name: "CargoManifest",
            fields: [
                { kind: "field", id: h.uid("fld_callsign"), name: "callsign", type: STR_T },
                { kind: "field", id: h.uid("fld_tonnage"), name: "tonnage", type: INT_T },
                { kind: "field", id: h.uid("fld_priority"), name: "priority", type: BOOL_T },
            ],
        };

        const clearanceEnum = {
            kind: "enum",
            id: h.uid("enum_clearance"),
            name: "ClearanceStatus",
            variants: [
                { kind: "variant", id: h.uid("var_cleared"), name: "Cleared", fields: [] },
                {
                    kind: "variant",
                    id: h.uid("var_quarantined"),
                    name: "Quarantined",
                    fields: [
                        { kind: "field", id: h.uid("fld_reason"), name: "reason", type: STR_T },
                        { kind: "field", id: h.uid("fld_hold"), name: "holdHours", type: INT_T },
                    ],
                },
            ],
        };

        const libraryAst = h.mod("logistics_manifest", [
            manifestRecord,
            clearanceEnum,
            h.fn(
                "format_dispatch_label",
                [["manifest", { kind: "named", name: "CargoManifest" }]],
                STR_T,
                [
                    h.iff(
                        { kind: "access", id: h.uid("acc_prio"), target: h.id("manifest"), field: "priority" },
                        [
                            h.bin(
                                "+",
                                h.lit("PRIORITY:"),
                                { kind: "access", id: h.uid("acc_cs1"), target: h.id("manifest"), field: "callsign" },
                            ),
                        ],
                        [
                            h.bin(
                                "+",
                                h.lit("STANDARD:"),
                                { kind: "access", id: h.uid("acc_cs2"), target: h.id("manifest"), field: "callsign" },
                            ),
                        ],
                    ),
                ],
                { export: true },
            ),
            h.fn(
                "evaluate_clearance",
                [["manifest", { kind: "named", name: "CargoManifest" }]],
                { kind: "named", name: "ClearanceStatus" },
                [
                    h.iff(
                        h.bin(
                            "<=",
                            { kind: "access", id: h.uid("acc_ton"), target: h.id("manifest"), field: "tonnage" },
                            h.lit(2500),
                        ),
                        [
                            {
                                kind: "enum_constructor",
                                id: h.uid("ec_cleared"),
                                enumName: "ClearanceStatus",
                                variant: "Cleared",
                                fields: [],
                            },
                        ],
                        [
                            {
                                kind: "enum_constructor",
                                id: h.uid("ec_quar"),
                                enumName: "ClearanceStatus",
                                variant: "Quarantined",
                                fields: [
                                    { kind: "field_init", name: "reason", value: h.lit("OVERWEIGHT") },
                                    { kind: "field_init", name: "holdHours", value: h.lit(12) },
                                ],
                            },
                        ],
                    ),
                ],
                { export: true },
            ),
            h.fn(
                "estimate_fuel_liters",
                [
                    ["tonnage", INT_T],
                    ["priority", BOOL_T],
                ],
                INT_T,
                [
                    h.iff(
                        h.id("priority"),
                        [h.bin("+", h.bin("*", h.id("tonnage"), h.lit(3)), h.lit(400))],
                        [h.bin("*", h.id("tonnage"), h.lit(2))],
                    ),
                ],
                { export: true },
            ),
            h.fn("main", [], INT_T, [h.lit(0)]),
        ]);

        const checked = await edict.check(libraryAst);
        expect(checked.ok, JSON.stringify(checked.errors)).toBe(true);
        expect(checked.verdict?.guarantees.zeroImportWasm).toBe(true);

        const compiled = edict.compile(checked.module!, { typeInfo: checked.typeInfo });
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error(`F3 compile failed: ${JSON.stringify(compiled.errors)}`);

        // Strictly zero host imports required
        const wasmMod = new WebAssembly.Module(compiled.wasm);
        expect(WebAssembly.Module.imports(wasmMod)).toHaveLength(0);
        const instance = new WebAssembly.Instance(wasmMod, {});

        // Generate zero-dependency TypeScript bridge and compile it with the real tsc compiler
        const tsBridgeSource = edict.generateTsBridge(checked.module!);
        expect(tsBridgeSource).not.toMatch(/^\s*import\s+/m);
        expect(tsBridgeSource).not.toContain("edict-lang");

        const bridgeDir = mkdtempSync(join(tmpdir(), "edict-f3-bridge-"));
        try {
            const tsPath = join(bridgeDir, "manifest-bridge.ts");
            const jsPath = join(bridgeDir, "manifest-bridge.js");
            writeFileSync(tsPath, tsBridgeSource, "utf8");
            writeFileSync(join(bridgeDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");

            const tscBin = resolve(ROOT, "node_modules/.bin/tsc");
            execFileSync(
                tscBin,
                [
                    "--strict",
                    "--noUnusedLocals",
                    "--noUnusedParameters",
                    "--noUncheckedIndexedAccess",
                    "--target",
                    "ES2022",
                    "--module",
                    "ESNext",
                    "--lib",
                    "ES2022,DOM",
                    "--outDir",
                    bridgeDir,
                    tsPath,
                ],
                { cwd: bridgeDir, encoding: "utf8", stdio: "pipe" },
            );

            const bridgeMod = (await import(pathToFileURL(jsPath).href)) as {
                createBridge: (inst: WebAssembly.Instance) => {
                    format_dispatch_label: (m: { callsign: string; tonnage: number; priority: boolean }) => string;
                    evaluate_clearance: (m: { callsign: string; tonnage: number; priority: boolean }) =>
                        | { tag: "Cleared" }
                        | { tag: "Quarantined"; reason: string; holdHours: number };
                    estimate_fuel_liters: (tonnage: number, priority: boolean) => number;
                };
            };

            const bridge = bridgeMod.createBridge(instance);
            expect(
                bridge.format_dispatch_label({ callsign: "ATLAS-9", tonnage: 1850, priority: true }),
            ).toBe("PRIORITY:ATLAS-9");
            expect(
                bridge.format_dispatch_label({ callsign: "CONVOY-4", tonnage: 3100, priority: false }),
            ).toBe("STANDARD:CONVOY-4");
            expect(
                bridge.evaluate_clearance({ callsign: "ATLAS-9", tonnage: 1850, priority: true }),
            ).toEqual({ tag: "Cleared" });
            expect(
                bridge.evaluate_clearance({ callsign: "CONVOY-4", tonnage: 3100, priority: false }),
            ).toEqual({ tag: "Quarantined", reason: "OVERWEIGHT", holdHours: 12 });
            expect(bridge.estimate_fuel_liters(1850, true)).toBe(5950);
            expect(bridge.estimate_fuel_liters(1850, false)).toBe(3700);
        } finally {
            rmSync(bridgeDir, { recursive: true, force: true });
        }
    });

    it("F4: check() rejects violated multi-param contract, RecordDef invariant, non-terminating total fn, and Stage 2 fails closed", async () => {
        const edict = await loadDistIndex();

        // 1. Violated multi-param contract
        const h1 = makeBuilder("f4_contract");
        const badContractAst = h1.mod("opcon_panels", [
            h1.fn(
                "total_flagged_panels",
                [
                    ["radarAlerts", INT_T],
                    ["commsAlerts", INT_T],
                    ["powerAlerts", INT_T],
                ],
                INT_T,
                [h1.bin("+", h1.bin("+", h1.id("radarAlerts"), h1.id("commsAlerts")), h1.id("powerAlerts"))],
                {
                    contracts: [
                        h1.pre(h1.bin("and", h1.bin(">=", h1.id("radarAlerts"), h1.lit(0)), h1.bin("<=", h1.id("radarAlerts"), h1.lit(5)))),
                        h1.pre(h1.bin("and", h1.bin(">=", h1.id("commsAlerts"), h1.lit(0)), h1.bin("<=", h1.id("commsAlerts"), h1.lit(5)))),
                        h1.pre(h1.bin("and", h1.bin(">=", h1.id("powerAlerts"), h1.lit(0)), h1.bin("<=", h1.id("powerAlerts"), h1.lit(5)))),
                        h1.post(h1.bin("<=", h1.id("result"), h1.lit(6))),
                    ],
                },
            ),
            h1.fn("main", [], INT_T, [h1.call("total_flagged_panels", [h1.lit(1), h1.lit(1), h1.lit(1)])]),
        ]);

        const contractRes = await edict.check(badContractAst);
        expect(contractRes.ok).toBe(false);
        const contractErr = contractRes.errors.find((e) => e.error === "contract_failure") as
            | { error: string; functionName: string; counterexample: Record<string, number> }
            | undefined;
        expect(contractErr).toBeDefined();
        expect(contractErr!.functionName).toBe("total_flagged_panels");
        const ceSum =
            Number(contractErr!.counterexample.radarAlerts) +
            Number(contractErr!.counterexample.commsAlerts) +
            Number(contractErr!.counterexample.powerAlerts);
        expect(ceSum).toBeGreaterThan(6);

        // 2. Violated RecordDef invariant
        const h2 = makeBuilder("f4_inv");
        const badInvariantAst = h2.mod("sitrep_limits", [
            {
                kind: "record",
                id: h2.uid("rec_sitrep"),
                name: "OpconSitrep",
                fields: [
                    { kind: "field", id: h2.uid("fld_red"), name: "redAlerts", type: INT_T },
                    { kind: "field", id: h2.uid("fld_amber"), name: "amberAlerts", type: INT_T },
                    { kind: "field", id: h2.uid("fld_stale"), name: "staleFeeds", type: INT_T },
                ],
                invariants: [
                    h2.post(
                        h2.bin(
                            "<=",
                            h2.bin("+", h2.bin("+", h2.id("redAlerts"), h2.id("amberAlerts")), h2.id("staleFeeds")),
                            h2.lit(7),
                        ),
                        "inv_sitrep_cap_7",
                    ),
                ],
            },
            h2.fn(
                "build_overloaded_sitrep",
                [],
                { kind: "named", name: "OpconSitrep" },
                [
                    {
                        kind: "record_expr",
                        id: "re_overloaded_sitrep",
                        name: "OpconSitrep",
                        fields: [
                            { kind: "field_init", name: "redAlerts", value: h2.lit(4) },
                            { kind: "field_init", name: "amberAlerts", value: h2.lit(3) },
                            { kind: "field_init", name: "staleFeeds", value: h2.lit(2) },
                        ],
                    },
                ],
            ),
        ]);

        const invRes = await edict.check(badInvariantAst);
        expect(invRes.ok).toBe(false);
        const invErr = invRes.errors.find((e) => e.error === "record_invariant_violation") as
            | { error: string; recordName: string; invariantId: string; counterexample: Record<string, unknown> }
            | undefined;
        expect(invErr).toBeDefined();
        expect(invErr!.recordName).toBe("OpconSitrep");
        expect(invErr!.invariantId).toBe("inv_sitrep_cap_7");
        expect(Number(invErr!.counterexample.redAlerts)).toBe(4);

        // 3. Non-terminating total: true function
        const h3 = makeBuilder("f4_term");
        const nonTerminatingAst = h3.mod("telemetry_poller", [
            h3.fn(
                "poll_forever",
                [["cycle", INT_T]],
                INT_T,
                [
                    h3.iff(
                        h3.bin(">", h3.id("cycle"), h3.lit(0)),
                        [h3.call("poll_forever", [h3.bin("+", h3.id("cycle"), h3.lit(1))])],
                        [h3.lit(0)],
                    ),
                ],
                { total: true },
            ),
        ]);

        const termRes = await edict.check(nonTerminatingAst);
        expect(termRes.ok).toBe(false);
        const termErr = termRes.errors.find((e) => e.error === "termination_not_proven") as
            | { error: string; functionName: string; reason: string }
            | undefined;
        expect(termErr).toBeDefined();
        expect(termErr!.functionName).toBe("poll_forever");
        expect(termErr!.reason).toBe("no_decreasing_measure");

        // 4. Stage 2 checkAndCompileWithSelfHosted() fails closed on violated & unproved contracts
        const s2Violated = edict.checkAndCompileWithSelfHosted(badContractAst as never);
        expect(s2Violated).not.toBeNull();
        expect(s2Violated!.ok).toBe(false);
        if (!s2Violated!.ok) {
            expect(s2Violated!.errors[0]!.error).toBe("contract_failure");
        }

        const h4 = makeBuilder("f4_unproved");
        const nonlinearContractAst = h4.mod("orbital_energy", [
            h4.fn(
                "kinetic_scale",
                [["x", INT_T], ["y", INT_T]],
                INT_T,
                [
                    h4.bin(
                        "+",
                        h4.bin(
                            "-",
                            h4.bin("*", h4.id("x"), h4.id("x")),
                            h4.bin("*", h4.lit(2), h4.bin("*", h4.id("x"), h4.id("y"))),
                        ),
                        h4.bin("*", h4.id("y"), h4.id("y")),
                    ),
                ],
                {
                    contracts: [h4.post(h4.bin(">=", h4.id("result"), h4.lit(0)))],
                },
            ),
            h4.fn("main", [], INT_T, [h4.call("kinetic_scale", [h4.lit(12), h4.lit(5)])]),
        ]);
        const s2Unproved = edict.checkAndCompileWithSelfHosted(nonlinearContractAst as never);
        expect(s2Unproved).not.toBeNull();
        expect(s2Unproved!.ok).toBe(false);
        if (!s2Unproved!.ok) {
            expect(["contract_verification_unsupported", "contract_failure"]).toContain(
                s2Unproved!.errors[0]!.error,
            );
        }
    });

    it("F5: bounds-check elimination removes array_get call in WAT and 100,000-push COW TCO loop succeeds without OOM", async () => {
        const edict = await loadDistIndex();

        // Part A: Proven-safe array_get bounds-check erasure
        const h1 = makeBuilder("f5_bce");
        const safeGetCallId = "call_sensor_array_get";
        const bceAst = h1.mod("sensor_window", [
            h1.fn(
                "read_sensor_slot",
                [
                    ["samples", INT_ARR_T],
                    ["slot", INT_T],
                ],
                INT_T,
                [h1.call("array_get", [h1.id("samples"), h1.id("slot")], safeGetCallId)],
                {
                    contracts: [
                        h1.pre(
                            h1.bin(
                                "and",
                                h1.bin("<=", h1.lit(0), h1.id("slot")),
                                h1.bin("<", h1.id("slot"), h1.call("array_length", [h1.id("samples")])),
                            ),
                        ),
                    ],
                },
            ),
            h1.fn("main", [], INT_T, [
                h1.let_("samples", INT_ARR_T, h1.arr(h1.lit(140), h1.lit(215), h1.lit(390), h1.lit(505))),
                h1.bin(
                    "+",
                    h1.call("read_sensor_slot", [h1.id("samples"), h1.lit(0)]),
                    h1.bin(
                        "+",
                        h1.call("read_sensor_slot", [h1.id("samples"), h1.lit(2)]),
                        h1.call("read_sensor_slot", [h1.id("samples"), h1.lit(3)]),
                    ),
                ),
            ]),
        ]);

        const bceChecked = await edict.check(bceAst);
        expect(bceChecked.ok, JSON.stringify(bceChecked.errors)).toBe(true);
        expect(bceChecked.provenSafeNodes).toBeDefined();
        expect(bceChecked.provenSafeNodes!.size).toBeGreaterThanOrEqual(1);
        expect(bceChecked.provenSafeNodes!.has(safeGetCallId)).toBe(true);

        const bceCompiled = edict.compile(bceChecked.module!, {
            typeInfo: bceChecked.typeInfo,
            provenSafeNodes: bceChecked.provenSafeNodes,
            emitWat: true,
        });
        expect(bceCompiled.ok).toBe(true);
        if (!bceCompiled.ok) throw new Error(`F5 BCE compile failed: ${JSON.stringify(bceCompiled.errors)}`);
        expect(bceCompiled.wat).toBeDefined();
        expect(bceCompiled.wat!).not.toContain("call $array_get");
        expect(bceCompiled.wat!).not.toContain("(func $array_get");
        expect(bceCompiled.wat!).toContain("i32.load offset=4");

        const bceRun = await edict.runDirect(bceCompiled.wasm, "main");
        expect(bceRun.exitCode, bceRun.error).toBe(0);
        expect(bceRun.returnValue).toBe(1035);

        // Part B: 100,000-push COW tail-recursive loop without OOM
        const h2 = makeBuilder("f5_cow");
        const cowAst = h2.mod("telemetry_ring", [
            h2.fn(
                "append_readings",
                [
                    ["remaining", INT_T],
                    ["readings", INT_ARR_T],
                ],
                INT_ARR_T,
                [
                    h2.iff(
                        h2.bin("<=", h2.id("remaining"), h2.lit(0)),
                        [h2.id("readings")],
                        [
                            h2.call("append_readings", [
                                h2.bin("-", h2.id("remaining"), h2.lit(1)),
                                h2.call("array_push", [h2.id("readings"), h2.id("remaining")]),
                            ]),
                        ],
                    ),
                ],
            ),
            h2.fn("main", [], INT_T, [
                h2.let_("filled", INT_ARR_T, h2.call("append_readings", [h2.lit(100_000), h2.arr()])),
                h2.call("array_length", [h2.id("filled")]),
            ]),
        ]);

        const cowChecked = await edict.check(cowAst);
        expect(cowChecked.ok, JSON.stringify(cowChecked.errors)).toBe(true);

        const cowCompiled = edict.compile(cowChecked.module!, { typeInfo: cowChecked.typeInfo });
        expect(cowCompiled.ok).toBe(true);
        if (!cowCompiled.ok) throw new Error(`F5 COW compile failed: ${JSON.stringify(cowCompiled.errors)}`);

        const cowRun = await edict.runDirect(cowCompiled.wasm, "main");
        expect(cowRun.exitCode, cowRun.error).toBe(0);
        expect(cowRun.returnValue).toBe(100_000);
    });

    it("F6: compact zero-ID AST expands, checks, patches surgically, runs incrementalCheck, and compiles with Stage 2", async () => {
        const edict = await loadDistIndex();

        // Compact AST with zero manual IDs
        const compactAst = {
            k: "mod",
            n: "freight_tariff",
            im: [],
            ds: [
                {
                    k: "fn",
                    n: "base_tariff_cents",
                    ps: [],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [{ k: "lit", v: 450 }],
                },
                {
                    k: "fn",
                    n: "audit_checksum",
                    ps: [{ k: "p", n: "seed", t: { k: "b", n: "Int" } }],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [{ k: "bin", op: "*", l: { k: "id", n: "seed" }, r: { k: "lit", v: 31 } }],
                },
                {
                    k: "fn",
                    n: "main",
                    ps: [],
                    fx: ["pure"],
                    rt: { k: "b", n: "Int" },
                    ct: [],
                    b: [
                        {
                            k: "bin",
                            op: "+",
                            l: { k: "c", fn: { k: "id", n: "base_tariff_cents" }, as: [] },
                            r: { k: "lit", v: 75 },
                        },
                    ],
                },
            ],
        };

        const expanded = edict.expandCompact(compactAst);
        const initialCheck = await edict.check(expanded);
        expect(initialCheck.ok, JSON.stringify(initialCheck.errors)).toBe(true);
        expect(initialCheck.module).toBeDefined();

        // Locate auto-assigned literal node ID in base_tariff_cents (450 -> 620)
        const baseTariffFn = initialCheck.module!.definitions.find(
            (d) => d.kind === "fn" && d.name === "base_tariff_cents",
        );
        expect(baseTariffFn && baseTariffFn.kind === "fn").toBe(true);
        const tariffLiteralNode = baseTariffFn!.kind === "fn" ? baseTariffFn!.body[0] : undefined;
        expect(tariffLiteralNode?.id).toMatch(/^auto_/);

        const patched = edict.applyPatches(initialCheck.module!, [
            { nodeId: tariffLiteralNode!.id, op: "replace", field: "value", value: 620 },
        ]);
        expect(patched.ok, JSON.stringify(patched.errors)).toBe(true);

        const incr = await edict.incrementalCheck(initialCheck.module!, patched.ast as never);
        expect(incr.ok, JSON.stringify(incr.errors)).toBe(true);
        expect(incr.rechecked).toContain("base_tariff_cents");
        expect(incr.rechecked).toContain("main");
        expect(incr.skipped).toContain("audit_checksum");

        const shCompiled = edict.compileWithSelfHosted(incr.module!);
        expect(shCompiled).not.toBeNull();
        expect(shCompiled!.ok).toBe(true);
        if (!shCompiled!.ok) throw new Error(`F6 self-hosted compile failed: ${JSON.stringify(shCompiled!.errors)}`);

        const runRes = await edict.runDirect(shCompiled!.wasm, "main");
        expect(runRes.exitCode, runRes.error).toBe(0);
        // 620 + 75 = 695
        expect(runRes.returnValue).toBe(695);
    });

    it("F7: shipped dist/compiler.wasm compiles bootstrap/compiler.edict.json to byte-for-byte identical Stage 3 binary", async () => {
        const edict = await loadDistIndex();
        const stage2Bytes = new Uint8Array(readFileSync(DIST_COMPILER_WASM));
        const compilerSourceJson = readFileSync(BOOTSTRAP_COMPILER_AST, "utf8");

        const sandboxDir = mkdtempSync(join(tmpdir(), "edict-f7-fixedpoint-"));
        try {
            writeFileSync(join(sandboxDir, "input.edict.json"), compilerSourceJson, "utf8");
            const stage3Run = await edict.runDirect(stage2Bytes, "main", { sandboxDir });
            expect(stage3Run.exitCode, stage3Run.error).toBe(0);
            expect(stage3Run.returnValue, stage3Run.output.slice(0, 300)).toBe(0);

            const stage3Bytes = new Uint8Array(Buffer.from(stage3Run.output, "base64"));
            expect(stage3Bytes.length).toBe(stage2Bytes.length);
            expect(Buffer.compare(stage2Bytes, stage3Bytes)).toBe(0);

            // Confirm Stage 3 bytes form a valid WebAssembly module
            const validatedMod = await WebAssembly.compile(stage3Bytes);
            expect(validatedMod).toBeInstanceOf(WebAssembly.Module);
        } finally {
            rmSync(sandboxDir, { recursive: true, force: true });
        }
    });

    it("F8: shipped dist/browser.bundle.js has zero node: imports & runs checkBrowser(), and dist/edict-quickjs-check.js runs inside QuickJS", async () => {
        // Part A: Browser bundle zero node: imports + live checkBrowser()
        const bundleText = readFileSync(DIST_BROWSER_BUNDLE_PATH, "utf8");
        const topLevelNodeImports = bundleText.split("\n").filter((line) => {
            if (line.length === 0 || line[0] === " " || line[0] === "\t") return false;
            const trimmed = line.trim();
            return (
                (trimmed.startsWith("import ") && trimmed.includes('"node:')) ||
                trimmed.includes('require("node:')
            );
        });
        expect(topLevelNodeImports).toEqual([]);

        const browserMod = (await import(DIST_BROWSER_BUNDLE_URL)) as DistBrowserModule;
        const h = makeBuilder("f8");
        const validTelemetryAst = h.mod("satcom_health", [
            h.fn(
                "signal_margin_db",
                [
                    ["receivedDb", INT_T],
                    ["noiseFloorDb", INT_T],
                ],
                INT_T,
                [h.bin("-", h.id("receivedDb"), h.id("noiseFloorDb"))],
            ),
            h.fn("main", [], INT_T, [h.call("signal_margin_db", [h.lit(-62), h.lit(-95)])]),
        ]);

        const browserOk = browserMod.checkBrowser(validTelemetryAst);
        expect(browserOk).not.toBeInstanceOf(Promise);
        expect(browserOk.ok, JSON.stringify(browserOk.errors)).toBe(true);
        expect(browserOk.module?.name).toBe("satcom_health");

        const typeMismatchAst = h.mod("satcom_bad_type", [
            h.fn("main", [], INT_T, [h.lit("NOMINAL")]),
        ]);
        const browserFail = browserMod.checkBrowser(typeMismatchAst);
        expect(browserFail.ok).toBe(false);
        expect(browserFail.errors.some((e) => e.error === "type_mismatch")).toBe(true);

        // Part B: QuickJS shipped check bundle inside QuickJS-WASM runtime
        const qjsMod = (await import(DIST_QUICKJS_INDEX_URL)) as DistQuickJSModule;
        const qjs = await qjsMod.EdictQuickJS.create({ bundlePath: DIST_QUICKJS_CHECK_BUNDLE });
        try {
            const qjsOk = qjs.check(validTelemetryAst);
            expect(qjsOk.ok, JSON.stringify(qjsOk.errors)).toBe(true);
            expect(qjsOk.module?.name).toBe("satcom_health");

            const effectViolationAst = h.mod("satcom_bad_effect", [
                h.fn("main", [], STR_T, [h.call("print", [h.lit("UNEXPECTED_IO")])], {
                    effects: ["pure"],
                }),
            ]);
            const qjsFail = qjs.check(effectViolationAst);
            expect(qjsFail.ok).toBe(false);
            expect(
                qjsFail.errors.some((e) => e.error === "effect_in_pure" || e.error === "effect_violation"),
            ).toBe(true);
        } finally {
            qjs.dispose();
        }
    });

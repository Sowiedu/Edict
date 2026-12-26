// =============================================================================
// End-to-End Tests & Benchmarks: WASI Preview 2 HTTP Server (wasmtime serve)
// and Outgoing HTTP Client Components (wasmtime run -S http)
// =============================================================================

import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, it, expect } from "vitest";
import type {
    Definition,
    EdictModule,
    Expression,
    FunctionDef,
    Pattern,
    RecordDef,
} from "../../src/ast/nodes.js";
import type { TypeExpr } from "../../src/ast/types.js";
import {
    check,
    compileToWasiHttpServer,
    compileToWasiHttpClient,
    runWasiHttpClient,
    startWasiHttpServer,
} from "../../src/index.js";

// =============================================================================
// Tooling Availability Guard
// =============================================================================

function detectWasmtimeAndTools(): boolean {
    try {
        execFileSync("wasmtime", ["--version"], { stdio: "ignore" });
        execFileSync("wasm-tools", ["--version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
}

const canRunWasmtime = detectWasmtimeAndTools();

// =============================================================================
// Compact AST Builders (unique deterministic node IDs per module)
// =============================================================================

function makeBuilder() {
    let seq = 0;
    const id = (prefix: string) => `${prefix}-${++seq}`;

    const T = {
        Int: { kind: "basic", name: "Int" } as TypeExpr,
        Int64: { kind: "basic", name: "Int64" } as TypeExpr,
        String: { kind: "basic", name: "String" } as TypeExpr,
        Bool: { kind: "basic", name: "Bool" } as TypeExpr,
        Void: { kind: "basic", name: "Void" } as TypeExpr,
        Named: (name: string): TypeExpr => ({ kind: "named", name }),
        Array: (element: TypeExpr): TypeExpr => ({ kind: "array", element }),
        Option: (inner: TypeExpr): TypeExpr => ({ kind: "option", inner }),
        Result: (ok: TypeExpr, err: TypeExpr): TypeExpr => ({ kind: "result", ok, err }),
    };

    const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
        kind: "literal",
        id: id("lit"),
        value,
        ...(type ? { type } : {}),
    });

    const ident = (name: string): Expression => ({
        kind: "ident",
        id: id("id"),
        name,
    });

    const call = (fnName: string, args: Expression[]): Expression => ({
        kind: "call",
        id: id("call"),
        fn: ident(fnName),
        args,
    });

    const binop = (
        op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or",
        left: Expression,
        right: Expression,
    ): Expression => ({
        kind: "binop",
        id: id("binop"),
        op,
        left,
        right,
    });

    const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
        kind: "let",
        id: id("let"),
        name,
        value,
        ...(type ? { type } : {}),
    });

    const ifExpr = (condition: Expression, thenBody: Expression[], elseBody?: Expression[]): Expression => ({
        kind: "if",
        id: id("if"),
        condition,
        then: thenBody,
        ...(elseBody ? { else: elseBody } : {}),
    });

    const matchExpr = (
        target: Expression,
        arms: Array<{ pattern: Pattern; body: Expression[] }>,
    ): Expression => ({
        kind: "match",
        id: id("match"),
        target,
        arms: arms.map(a => ({
            kind: "arm",
            id: id("arm"),
            pattern: a.pattern,
            body: a.body,
        })),
    });

    const recordExpr = (name: string, fields: Record<string, Expression>): Expression => ({
        kind: "record_expr",
        id: id("rec"),
        name,
        fields: Object.entries(fields).map(([fieldName, value]) => ({
            kind: "field_init",
            name: fieldName,
            value,
        })),
    });

    const recordDef = (name: string, fields: Array<{ name: string; type: TypeExpr }>): RecordDef => ({
        kind: "record",
        id: id(`recdef-${name}`),
        name,
        fields: fields.map(f => ({
            kind: "field",
            id: id(`field-${f.name}`),
            name: f.name,
            type: f.type,
        })),
    });

    const fn = (
        name: string,
        params: Array<{ name: string; type: TypeExpr }>,
        returnType: TypeExpr,
        effects: FunctionDef["effects"],
        body: Expression[],
    ): FunctionDef => ({
        kind: "fn",
        id: id(`fn-${name}`),
        name,
        params: params.map(p => ({ kind: "param", id: id(`param-${p.name}`), name: p.name, type: p.type })),
        effects,
        returnType,
        contracts: [],
        body,
    });

    const mod = (name: string, definitions: Definition[]): EdictModule => ({
        kind: "module",
        id: id(`mod-${name}`),
        name,
        imports: [],
        definitions,
    });

    return { T, lit, ident, call, binop, letExpr, ifExpr, matchExpr, recordExpr, recordDef, fn, mod };
}

async function assertChecked(m: EdictModule): Promise<void> {
    const res = await check(m);
    if (!res.ok) {
        throw new Error(`check() failed: ${JSON.stringify(res.errors, null, 2)}`);
    }
}

/** Build a real Edict HTTP API router module with GET /health, GET /fib?n=<k>, POST /echo, and 404. */
function buildRouterModule(): EdictModule {
    const b = makeBuilder();
    const Resp = b.T.Named("HttpResponse");
    const makeResp = (status: number, contentType: string, body: Expression) =>
        b.recordExpr("HttpResponse", {
            status: b.lit(status),
            contentType: b.lit(contentType),
            body,
        });

    return b.mod("http_api_router", [
        b.recordDef("HttpResponse", [
            { name: "status", type: b.T.Int },
            { name: "contentType", type: b.T.String },
            { name: "body", type: b.T.String },
        ]),
        b.fn(
            "fib",
            [{ name: "n", type: b.T.Int }],
            b.T.Int,
            ["pure"],
            [
                b.ifExpr(
                    b.binop("<=", b.ident("n"), b.lit(1)),
                    [b.ident("n")],
                    [
                        b.binop(
                            "+",
                            b.call("fib", [b.binop("-", b.ident("n"), b.lit(1))]),
                            b.call("fib", [b.binop("-", b.ident("n"), b.lit(2))]),
                        ),
                    ],
                ),
            ],
        ),
        b.fn(
            "handle_request",
            [
                { name: "method", type: b.T.String },
                { name: "path", type: b.T.String },
                { name: "body", type: b.T.String },
            ],
            Resp,
            ["pure"],
            [
                b.ifExpr(
                    b.binop(
                        "and",
                        b.binop("==", b.ident("method"), b.lit("GET")),
                        b.binop("==", b.ident("path"), b.lit("/health")),
                    ),
                    [makeResp(200, "application/json", b.lit('{"ok":true,"engine":"edict-wasi-http"}'))],
                    [
                        b.ifExpr(
                            b.binop(
                                "and",
                                b.binop("==", b.ident("method"), b.lit("GET")),
                                b.call("string_startsWith", [b.ident("path"), b.lit("/fib?n=")]),
                            ),
                            [
                                b.letExpr(
                                    "nStr",
                                    b.call("substring", [
                                        b.ident("path"),
                                        b.lit(7),
                                        b.call("string_length", [b.ident("path")]),
                                    ]),
                                    b.T.String,
                                ),
                                b.letExpr(
                                    "parsed",
                                    b.call("stringToInt", [b.ident("nStr")]),
                                    b.T.Option(b.T.Int),
                                ),
                                b.matchExpr(b.ident("parsed"), [
                                    {
                                        pattern: {
                                            kind: "constructor",
                                            name: "Some",
                                            fields: [{ kind: "binding", name: "n" }],
                                        },
                                        body: [
                                            b.letExpr("val", b.call("fib", [b.ident("n")]), b.T.Int),
                                            makeResp(
                                                200,
                                                "application/json",
                                                b.binop(
                                                    "+",
                                                    b.binop(
                                                        "+",
                                                        b.lit('{"n":'),
                                                        b.call("intToString", [b.ident("n")]),
                                                    ),
                                                    b.binop(
                                                        "+",
                                                        b.lit(',"fib":'),
                                                        b.binop(
                                                            "+",
                                                            b.call("intToString", [b.ident("val")]),
                                                            b.lit("}"),
                                                        ),
                                                    ),
                                                ),
                                            ),
                                        ],
                                    },
                                    {
                                        pattern: { kind: "wildcard" },
                                        body: [makeResp(400, "application/json", b.lit('{"error":"invalid_n"}'))],
                                    },
                                ]),
                            ],
                            [
                                b.ifExpr(
                                    b.binop(
                                        "and",
                                        b.binop("==", b.ident("method"), b.lit("POST")),
                                        b.binop("==", b.ident("path"), b.lit("/echo")),
                                    ),
                                    [makeResp(200, "text/plain; charset=utf-8", b.ident("body"))],
                                    [
                                        makeResp(
                                            404,
                                            "application/json",
                                            b.binop(
                                                "+",
                                                b.lit('{"error":"not_found","path":"'),
                                                b.binop("+", b.ident("path"), b.lit('"}')),
                                            ),
                                        ),
                                    ],
                                ),
                            ],
                        ),
                    ],
                ),
            ],
        ),
    ]);
}

function startLocalEchoServer(): Promise<{ url: string; close: () => Promise<void> }> {
    return new Promise((resolveSrv, rejectSrv) => {
        const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                const body = Buffer.concat(chunks).toString("utf-8");
                const path = req.url ?? "/";
                if (req.method === "GET" && path === "/greet?name=edict") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end('{"greeting":"hello edict"}');
                } else if (req.method === "POST" && path === "/echo") {
                    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
                    res.end(`POST:${body}`);
                } else if (req.method === "PUT" && path === "/item") {
                    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
                    res.end(`PUT:${body}`);
                } else if (req.method === "DELETE" && path === "/item") {
                    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
                    res.end("DELETED");
                } else {
                    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
                    res.end("missing");
                }
            });
        });
        srv.once("error", rejectSrv);
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            if (!addr || typeof addr === "string") {
                rejectSrv(new Error("Failed to bind local test HTTP server"));
                return;
            }
            resolveSrv({
                url: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise<void>(r => srv.close(() => r())),
            });
        });
    });
}

// =============================================================================
// 1. Live WASI Preview 2 HTTP Server Tests (wasmtime serve)
// =============================================================================

describe("WASI Preview 2 HTTP server components (wasi:http/proxy@0.2.0)", () => {
    it.skipIf(!canRunWasmtime)(
        "compiles an Edict HTTP router (GET /health, GET /fib?n=10, POST /echo, 404) and serves live via wasmtime serve + Cranelift AOT",
        async () => {
            const module = buildRouterModule();
            await assertChecked(module);

            const built = compileToWasiHttpServer(module, { compileAot: true });
            expect(built.ok).toBe(true);
            if (!built.ok) return;

            expect(built.validated).toBe(true);
            expect(built.handlerName).toBe("handle_request");
            expect(built.responseKind).toBe("record");
            expect(built.component.byteLength).toBeGreaterThan(0);
            expect(built.cwasm?.byteLength).toBeGreaterThan(0);
            expect(built.wasiInterfaces).toContain("wasi:http/types@0.2.0");
            expect(built.wasiInterfaces).toContain("wasi:io/streams@0.2.0");

            const verifyServer = async (bytes: Uint8Array, precompiled: boolean): Promise<void> => {
                const srv = await startWasiHttpServer(bytes, { precompiled });
                try {
                    // 1. GET /health
                    const rHealth = await fetch(`${srv.url}/health`);
                    expect(rHealth.status).toBe(200);
                    expect(rHealth.headers.get("content-type")).toBe("application/json");
                    expect(await rHealth.text()).toBe('{"ok":true,"engine":"edict-wasi-http"}');

                    // 2. GET /fib?n=10 and GET /fib?n=20
                    const rFib10 = await fetch(`${srv.url}/fib?n=10`);
                    expect(rFib10.status).toBe(200);
                    expect(rFib10.headers.get("content-type")).toBe("application/json");
                    expect(await rFib10.text()).toBe('{"n":10,"fib":55}');

                    const rFib20 = await fetch(`${srv.url}/fib?n=20`);
                    expect(rFib20.status).toBe(200);
                    expect(await rFib20.text()).toBe('{"n":20,"fib":6765}');

                    // 3. POST /echo with multi-byte UTF-8 body > 4096 bytes (exercises WASI P2 stream chunking!)
                    const payload = "Edict-WASI-HTTP-héllo-世界-0123456789\n".repeat(160);
                    expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(5000);
                    const rEcho = await fetch(`${srv.url}/echo`, {
                        method: "POST",
                        headers: { "content-type": "text/plain; charset=utf-8" },
                        body: payload,
                    });
                    expect(rEcho.status).toBe(200);
                    expect(rEcho.headers.get("content-type")).toBe("text/plain; charset=utf-8");
                    expect(await rEcho.text()).toBe(payload);

                    // 4. 404 route
                    const r404 = await fetch(`${srv.url}/does-not-exist`);
                    expect(r404.status).toBe(404);
                    expect(r404.headers.get("content-type")).toBe("application/json");
                    expect(await r404.text()).toBe('{"error":"not_found","path":"/does-not-exist"}');
                } finally {
                    await srv.stop();
                }
            };

            // Verify both JIT component (.wasm) and Cranelift AOT native (.cwasm) under wasmtime serve
            await verifyServer(built.component, false);
            await verifyServer(built.cwasm!, true);
        },
        30_000,
    );

    it.skipIf(!canRunWasmtime)(
        "supports plain String-returning handlers cleanly with custom default content-type",
        async () => {
            const b = makeBuilder();
            const module = b.mod("plain_string_http", [
                b.fn(
                    "handle_request",
                    [
                        { name: "method", type: b.T.String },
                        { name: "path", type: b.T.String },
                        { name: "body", type: b.T.String },
                    ],
                    b.T.String,
                    ["pure"],
                    [
                        b.binop(
                            "+",
                            b.ident("method"),
                            b.binop("+", b.lit(" "), b.binop("+", b.ident("path"), b.binop("+", b.lit("|"), b.ident("body")))),
                        ),
                    ],
                ),
            ]);
            await assertChecked(module);

            const built = compileToWasiHttpServer(module, {
                defaultStatus: 201,
                defaultContentType: "text/plain",
            });
            expect(built.ok).toBe(true);
            if (!built.ok) return;
            expect(built.responseKind).toBe("string");

            const srv = await startWasiHttpServer(built.component);
            try {
                const res = await fetch(`${srv.url}/hello?x=1`, {
                    method: "POST",
                    body: "world",
                });
                expect(res.status).toBe(201);
                expect(res.headers.get("content-type")).toBe("text/plain");
                expect(await res.text()).toBe("POST /hello?x=1|world");
            } finally {
                await srv.stop();
            }
        },
        20_000,
    );

    it.skipIf(!canRunWasmtime)(
        "benchmarks 100 sequential HTTP requests against wasmtime serve (.wasm and AOT .cwasm)",
        async () => {
            const module = buildRouterModule();
            await assertChecked(module);

            const built = compileToWasiHttpServer(module, { compileAot: true });
            expect(built.ok).toBe(true);
            if (!built.ok) return;

            const bench = async (label: string, bytes: Uint8Array, precompiled: boolean) => {
                const srv = await startWasiHttpServer(bytes, { precompiled });
                try {
                    // Warm up 5 requests
                    for (let i = 0; i < 5; i++) {
                        const r = await fetch(`${srv.url}/fib?n=10`);
                        expect(r.status).toBe(200);
                        await r.text();
                    }

                    const samples: number[] = [];
                    for (let i = 0; i < 100; i++) {
                        const t0 = performance.now();
                        const r = await fetch(`${srv.url}/fib?n=10`);
                        const body = await r.text();
                        const dt = performance.now() - t0;
                        expect(r.status).toBe(200);
                        expect(body).toBe('{"n":10,"fib":55}');
                        samples.push(dt);
                    }

                    samples.sort((a, b) => a - b);
                    const p50 = samples[Math.floor(samples.length * 0.5)]!;
                    const p95 = samples[Math.floor(samples.length * 0.95)]!;
                    const mean = samples.reduce((acc, x) => acc + x, 0) / samples.length;

                    console.log(
                        `[WASI HTTP Serve Benchmark (${label})] ` +
                        `component=${built.component.byteLength}B, ` +
                        `core=${built.coreWasm.byteLength}B, ` +
                        `cwasm=${built.cwasm?.byteLength ?? 0}B, ` +
                        `p50=${p50.toFixed(2)}ms, mean=${mean.toFixed(2)}ms, p95=${p95.toFixed(2)}ms (100 reqs)`,
                    );
                    expect(p50).toBeLessThan(100);
                } finally {
                    await srv.stop();
                }
            };

            await bench("component.wasm", built.component, false);
            await bench("aot.cwasm", built.cwasm!, true);
        },
        30_000,
    );
});

// =============================================================================
// 2. Live WASI Preview 2 Outgoing HTTP Client Tests (wasmtime run -S http)
// =============================================================================

describe("WASI Preview 2 outgoing HTTP client components (wasmtime run -S http)", () => {
    it.skipIf(!canRunWasmtime)(
        "executes real native httpGet, httpPost, httpPut, httpDelete, and 404 error handling via wasmtime run -S http",
        async () => {
            const upstream = await startLocalEchoServer();
            try {
                const b = makeBuilder();
                const unwrapResult = (expr: Expression) =>
                    b.matchExpr(expr, [
                        {
                            pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "v" }] },
                            body: [b.binop("+", b.lit("OK:"), b.ident("v"))],
                        },
                        {
                            pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "e" }] },
                            body: [b.binop("+", b.lit("ERR:"), b.ident("e"))],
                        },
                    ]);

                const largeBody = "chunk-payload-0123456789-".repeat(250);
                expect(largeBody.length).toBeGreaterThan(5000);

                const module = b.mod("wasi_http_client_e2e", [
                    b.fn("main", [], b.T.String, ["io"], [
                        b.call("println", [
                            unwrapResult(b.call("httpGet", [b.lit(`${upstream.url}/greet?name=edict`)])),
                        ]),
                        b.call("println", [
                            unwrapResult(b.call("httpPost", [b.lit(`${upstream.url}/echo`), b.lit("hello café 🚀")])),
                        ]),
                        b.call("println", [
                            unwrapResult(b.call("httpPost", [b.lit(`${upstream.url}/echo`), b.lit(largeBody)])),
                        ]),
                        b.call("println", [
                            unwrapResult(b.call("httpPut", [b.lit(`${upstream.url}/item`), b.lit("updated-42")])),
                        ]),
                        b.call("println", [
                            unwrapResult(b.call("httpDelete", [b.lit(`${upstream.url}/item`)])),
                        ]),
                        b.call("println", [
                            unwrapResult(b.call("httpGet", [b.lit(`${upstream.url}/nope`)])),
                        ]),
                    ]),
                ]);
                await assertChecked(module);

                const built = compileToWasiHttpClient(module, { compileAot: true });
                expect(built.ok).toBe(true);
                if (!built.ok) return;

                expect(built.validated).toBe(true);
                expect(built.wasiInterfaces).toContain("wasi:http/outgoing-handler@0.2.0");
                expect(built.wasiInterfaces).toContain("wasi:http/types@0.2.0");

                const expectedOut = [
                    'OK:{"greeting":"hello edict"}',
                    "OK:POST:hello café 🚀",
                    `OK:POST:${largeBody}`,
                    "OK:PUT:updated-42",
                    "OK:DELETED",
                    "ERR:404 missing",
                    "",
                ].join("\n");

                // Execute .wasm component under wasmtime run -S http
                const jitRes = await runWasiHttpClient(built.component);
                expect(jitRes.error).toBeUndefined();
                expect(jitRes.stderr).toBe("");
                expect(jitRes.exitCode).toBe(0);
                expect(jitRes.stdout).toBe(expectedOut);

                // Execute Cranelift AOT .cwasm under wasmtime run -S http --allow-precompiled
                const aotRes = await runWasiHttpClient(built.cwasm!, { precompiled: true });
                expect(aotRes.error).toBeUndefined();
                expect(aotRes.stderr).toBe("");
                expect(aotRes.exitCode).toBe(0);
                expect(aotRes.stdout).toBe(expectedOut);

                console.log(
                    `[WASI HTTP Client Benchmark] component=${built.component.byteLength}B, ` +
                    `cwasm=${built.cwasm?.byteLength ?? 0}B, ` +
                    `jit_run=${jitRes.durationMs.toFixed(1)}ms, aot_run=${aotRes.durationMs.toFixed(1)}ms`,
                );
            } finally {
                await upstream.close();
            }
        },
        30_000,
    );

    it.skipIf(!canRunWasmtime)(
        "enables outbound httpGet inside a live wasmtime serve proxy component",
        async () => {
            const upstream = await startLocalEchoServer();
            try {
                const b = makeBuilder();
                const module = b.mod("wasi_http_proxy_upstream", [
                    b.fn(
                        "handle_request",
                        [
                            { name: "method", type: b.T.String },
                            { name: "path", type: b.T.String },
                            { name: "body", type: b.T.String },
                        ],
                        b.T.String,
                        ["io"],
                        [
                            b.matchExpr(b.call("httpGet", [b.lit(`${upstream.url}/greet?name=edict`)]), [
                                {
                                    pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "v" }] },
                                    body: [b.binop("+", b.lit("PROXY:"), b.ident("v"))],
                                },
                                {
                                    pattern: { kind: "constructor", name: "Err", fields: [{ kind: "binding", name: "e" }] },
                                    body: [b.binop("+", b.lit("PROXY_ERR:"), b.ident("e"))],
                                },
                            ]),
                        ],
                    ),
                ]);
                await assertChecked(module);

                const built = compileToWasiHttpServer(module);
                expect(built.ok).toBe(true);
                if (!built.ok) return;

                const srv = await startWasiHttpServer(built.component);
                try {
                    const res = await fetch(`${srv.url}/proxy`);
                    expect(res.status).toBe(200);
                    expect(await res.text()).toBe('PROXY:{"greeting":"hello edict"}');
                } finally {
                    await srv.stop();
                }
            } finally {
                await upstream.close();
            }
        },
        20_000,
    );
});

// =============================================================================
// 3. Structured Error Handling Tests
// =============================================================================

describe("WASI Preview 2 HTTP component validation & error handling", () => {
    it("returns handler_not_found when no handler function exists", async () => {
        const b = makeBuilder();
        const module = b.mod("no_handler", [
            b.fn("helper", [{ name: "x", type: b.T.Int }], b.T.Int, ["pure"], [b.ident("x")]),
        ]);
        await assertChecked(module);

        const res = compileToWasiHttpServer(module);
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.error).toBe("handler_not_found");
        }
    });

    it("returns invalid_handler_signature when handler parameters or return type are unsupported", async () => {
        const b = makeBuilder();
        const module = b.mod("bad_sig", [
            b.fn("handle_request", [{ name: "x", type: b.T.Int }], b.T.Int, ["pure"], [b.ident("x")]),
        ]);
        await assertChecked(module);

        const res = compileToWasiHttpServer(module);
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.error).toBe("invalid_handler_signature");
        }
    });

    it("returns wasm_tools_not_found cleanly when wasm-tools binary is missing", async () => {
        const b = makeBuilder();
        const module = b.mod("missing_tools", [
            b.fn("handle_request", [], b.T.String, ["pure"], [b.lit("ok")]),
        ]);
        await assertChecked(module);

        const res = compileToWasiHttpServer(module, { wasmToolsBin: "nonexistent-wasm-tools-xyz" });
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.error).toBe("wasm_tools_not_found");
        }
    });
});

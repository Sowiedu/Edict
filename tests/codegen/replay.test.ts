import { describe, it, expect } from "vitest";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import type { EdictModule, FunctionDef, Expression } from "../../src/ast/nodes.js";
import type { ReplayToken } from "../../src/codegen/replay-types.js";
import type { EdictHostAdapter } from "../../src/codegen/host-adapter.js";
import { NodeHostAdapter } from "../../src/codegen/node-host-adapter.js";

// ---------------------------------------------------------------------------
// Helpers (same as runner.test.ts)
// ---------------------------------------------------------------------------

function mkLiteral(value: number | string | boolean, id = "l-1"): Expression {
    return { kind: "literal", id, value };
}

function mkFn(
    name: string,
    body: Expression[],
    overrides: Partial<FunctionDef> = {},
): FunctionDef {
    return {
        kind: "fn",
        id: `fn-${name}`,
        name,
        params: [],
        effects: ["pure"],
        returnType: { kind: "basic", name: "Int" },
        contracts: [],
        body,
        ...overrides,
    };
}

function mkModule(
    defs: EdictModule["definitions"],
): EdictModule {
    return {
        kind: "module",
        id: "mod-test",
        name: "test",
        imports: [],
        definitions: defs,
    };
}

async function compileAndRunModule(
    mod: EdictModule,
    opts?: { record?: boolean; replayToken?: ReplayToken; adapter?: EdictHostAdapter },
) {
    const compiled = compile(mod);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) throw new Error(compiled.errors.join(", "));
    return runDirect(compiled.wasm, "main", {
        record: opts?.record,
        replayToken: opts?.replayToken,
        adapter: opts?.adapter,
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("replay — recording", () => {
    it("pure program produces empty replay token", async () => {
        const mod = mkModule([mkFn("main", [mkLiteral(42)])]);
        const result = await compileAndRunModule(mod, { record: true });

        expect(result.exitCode).toBe(0);
        expect(result.returnValue).toBe(42);
        expect(result.replayToken).toBeDefined();
        expect(result.replayToken!.responses).toEqual([]);
        expect(result.replayToken!.recordedAt).toBeTruthy();
    });

    it("print output is NOT recorded (deterministic)", async () => {
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-1",
                        fn: { kind: "ident", id: "i-print", name: "print" },
                        args: [mkLiteral("hello", "l-s")],
                    },
                    mkLiteral(0, "l-ret"),
                ],
                { effects: ["io"] },
            ),
        ]);
        const result = await compileAndRunModule(mod, { record: true });

        expect(result.exitCode).toBe(0);
        expect(result.output).toBe("hello");
        expect(result.replayToken).toBeDefined();
        // print is deterministic — not recorded
        expect(result.replayToken!.responses).toEqual([]);
    });

    it("non-record run does NOT include replay token", async () => {
        const mod = mkModule([mkFn("main", [mkLiteral(42)])]);
        const result = await compileAndRunModule(mod);

        expect(result.exitCode).toBe(0);
        expect(result.replayToken).toBeUndefined();
    });
});

describe("replay — round-trip recording and replay", () => {
    it("pure program replay produces identical result", async () => {
        const mod = mkModule([mkFn("main", [mkLiteral(42)])]);

        // Record
        const recordResult = await compileAndRunModule(mod, { record: true });
        expect(recordResult.replayToken).toBeDefined();

        // Replay
        const replayResult = await compileAndRunModule(mod, {
            replayToken: recordResult.replayToken!,
        });

        expect(replayResult.exitCode).toBe(recordResult.exitCode);
        expect(replayResult.returnValue).toBe(recordResult.returnValue);
        expect(replayResult.output).toBe(recordResult.output);
    });

    it("replay token is serializable (JSON round-trip)", async () => {
        const mod = mkModule([mkFn("main", [mkLiteral(99)])]);

        // Record
        const recordResult = await compileAndRunModule(mod, { record: true });
        expect(recordResult.replayToken).toBeDefined();

        // Serialize and deserialize the token
        const serialized = JSON.stringify(recordResult.replayToken);
        const deserialized = JSON.parse(serialized) as ReplayToken;

        // Replay with deserialized token
        const replayResult = await compileAndRunModule(mod, {
            replayToken: deserialized,
        });

        expect(replayResult.exitCode).toBe(recordResult.exitCode);
        expect(replayResult.returnValue).toBe(recordResult.returnValue);
    });
});

describe("replay — token exhaustion", () => {
    it("truncated replay token returns structured error on domain builtin call", async () => {
        // A program that calls a nondeterministic builtin — for this test
        // we use a program that calls randomInt
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-1",
                        fn: { kind: "ident", id: "i-rng", name: "randomInt" },
                        args: [mkLiteral(1, "l-min"), mkLiteral(100, "l-max")],
                    },
                ],
                { effects: ["reads"] },
            ),
        ]);

        // Provide an empty replay token — randomInt will try to read from it
        const emptyToken: ReplayToken = {
            responses: [],
            recordedAt: new Date().toISOString(),
        };

        const result = await compileAndRunModule(mod, { replayToken: emptyToken });

        // Should fail with a structured error, not crash
        expect(result.exitCode).toBe(1);
        expect(result.output).toContain("replay_token_exhausted");
    });
});

describe("replay — nondeterministic builtin recording", () => {
    it("randomInt call is recorded in the replay token", async () => {
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-1",
                        fn: { kind: "ident", id: "i-rng", name: "randomInt" },
                        args: [mkLiteral(1, "l-min"), mkLiteral(100, "l-max")],
                    },
                ],
                { effects: ["reads"] },
            ),
        ]);

        const result = await compileAndRunModule(mod, { record: true });

        expect(result.exitCode).toBe(0);
        expect(result.replayToken).toBeDefined();
        expect(result.replayToken!.responses.length).toBeGreaterThanOrEqual(1);

        const rngEntry = result.replayToken!.responses.find(e => e.kind === "randomInt");
        expect(rngEntry).toBeDefined();
        expect(typeof rngEntry!.result).toBe("number");
        expect(rngEntry!.result as number).toBeGreaterThanOrEqual(1);
        expect(rngEntry!.result as number).toBeLessThanOrEqual(100);
    });

    it("randomInt replay produces identical return value", async () => {
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-1",
                        fn: { kind: "ident", id: "i-rng", name: "randomInt" },
                        args: [mkLiteral(1, "l-min"), mkLiteral(100, "l-max")],
                    },
                ],
                { effects: ["reads"] },
            ),
        ]);

        // Record
        const recordResult = await compileAndRunModule(mod, { record: true });
        expect(recordResult.exitCode).toBe(0);

        // Replay — should produce same return value
        const replayResult = await compileAndRunModule(mod, {
            replayToken: recordResult.replayToken!,
        });

        expect(replayResult.exitCode).toBe(0);
        expect(replayResult.returnValue).toBe(recordResult.returnValue);
    });
});

describe("BUG-6: record/replay for env, args, randomUuid, and now", () => {
    it("env is recorded once (no double-recording) and replays cleanly after JSON round-trip", async () => {
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-print",
                        fn: { kind: "ident", id: "i-print", name: "print" },
                        args: [{
                            kind: "call", id: "c-env",
                            fn: { kind: "ident", id: "i-env", name: "env" },
                            args: [mkLiteral("EDICT_TEST_VAR", "l-key")],
                        }],
                    },
                    mkLiteral(0, "l-ret"),
                ],
                { effects: ["io", "reads"] },
            ),
        ]);

        const baseAdapter = new NodeHostAdapter();
        let currentEnvValue = "recorded-secret-value";
        const customAdapter: EdictHostAdapter = {
            sha256: d => baseAdapter.sha256(d),
            md5: d => baseAdapter.md5(d),
            hmac: (a, k, d) => baseAdapter.hmac(a, k, d),
            fetch: (u, m, b) => baseAdapter.fetch(u, m, b),
            readFile: p => baseAdapter.readFile(p),
            writeFile: (p, c) => baseAdapter.writeFile(p, c),
            env: name => (name === "EDICT_TEST_VAR" ? currentEnvValue : ""),
            args: () => baseAdapter.args(),
            exit: c => baseAdapter.exit(c),
        };

        const recordResult = await compileAndRunModule(mod, { record: true, adapter: customAdapter });
        expect(recordResult.exitCode).toBe(0);
        expect(recordResult.output).toBe("recorded-secret-value");
        expect(recordResult.replayToken).toBeDefined();

        // Must be recorded ONCE, not double-recorded
        const envEntries = recordResult.replayToken!.responses.filter(e => e.kind === "env");
        expect(envEntries).toHaveLength(1);
        expect(envEntries[0]!.result).toBe("recorded-secret-value");

        // JSON round-trip and mutate live env value before replay
        const roundTripped = JSON.parse(JSON.stringify(recordResult.replayToken)) as ReplayToken;
        currentEnvValue = "mutated-live-value";

        const replayResult = await compileAndRunModule(mod, { replayToken: roundTripped });
        expect(replayResult.exitCode).toBe(0);
        expect(replayResult.output).toBe("recorded-secret-value");
    });

    it("args is recorded once and replays cleanly after JSON round-trip", async () => {
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-print",
                        fn: { kind: "ident", id: "i-print", name: "print" },
                        args: [{
                            kind: "call", id: "c-args",
                            fn: { kind: "ident", id: "i-args", name: "args" },
                            args: [],
                        }],
                    },
                    mkLiteral(0, "l-ret"),
                ],
                { effects: ["io", "reads"] },
            ),
        ]);

        const baseAdapter = new NodeHostAdapter();
        const customAdapter: EdictHostAdapter = {
            sha256: d => baseAdapter.sha256(d),
            md5: d => baseAdapter.md5(d),
            hmac: (a, k, d) => baseAdapter.hmac(a, k, d),
            fetch: (u, m, b) => baseAdapter.fetch(u, m, b),
            readFile: p => baseAdapter.readFile(p),
            writeFile: (p, c) => baseAdapter.writeFile(p, c),
            env: n => baseAdapter.env(n),
            args: () => ["--flag", "alpha"],
            exit: c => baseAdapter.exit(c),
        };

        const recordResult = await compileAndRunModule(mod, { record: true, adapter: customAdapter });
        expect(recordResult.exitCode).toBe(0);
        expect(recordResult.output).toBe(JSON.stringify(["--flag", "alpha"]));

        const argsEntries = recordResult.replayToken!.responses.filter(e => e.kind === "args");
        expect(argsEntries).toHaveLength(1);
        expect(argsEntries[0]!.result).toEqual(["--flag", "alpha"]);

        const roundTripped = JSON.parse(JSON.stringify(recordResult.replayToken)) as ReplayToken;
        const replayResult = await compileAndRunModule(mod, { replayToken: roundTripped });
        expect(replayResult.exitCode).toBe(0);
        expect(replayResult.output).toBe(JSON.stringify(["--flag", "alpha"]));
    });

    it("randomUuid records the UUID string (not a heap ptr) and writes it into WASM memory on replay", async () => {
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-print",
                        fn: { kind: "ident", id: "i-print", name: "print" },
                        args: [{
                            kind: "call", id: "c-uuid",
                            fn: { kind: "ident", id: "i-uuid", name: "randomUuid" },
                            args: [],
                        }],
                    },
                    mkLiteral(0, "l-ret"),
                ],
                { effects: ["io", "reads"] },
            ),
        ]);

        const recordResult = await compileAndRunModule(mod, { record: true });
        expect(recordResult.exitCode).toBe(0);
        expect(recordResult.output).toMatch(/^[0-9a-f-]{36}$/i);

        const uuidEntry = recordResult.replayToken!.responses.find(e => e.kind === "randomUuid");
        expect(uuidEntry).toBeDefined();
        expect(typeof uuidEntry!.result).toBe("string");
        expect(uuidEntry!.result).toBe(recordResult.output);

        // Replay with JSON round-tripped token in a brand new WASM instance
        const roundTripped = JSON.parse(JSON.stringify(recordResult.replayToken)) as ReplayToken;
        const replayResult = await compileAndRunModule(mod, { replayToken: roundTripped });
        expect(replayResult.exitCode).toBe(0);
        expect(replayResult.output).toBe(recordResult.output);

        // Also replay with a synthetic token to prove WASM heap is written from string, not stale ptr
        const syntheticToken: ReplayToken = {
            responses: [{ kind: "randomUuid", args: [], result: "12345678-1234-4123-8123-123456789abc" }],
            recordedAt: new Date().toISOString(),
        };
        const syntheticReplay = await compileAndRunModule(mod, { replayToken: syntheticToken });
        expect(syntheticReplay.exitCode).toBe(0);
        expect(syntheticReplay.output).toBe("12345678-1234-4123-8123-123456789abc");
    });

    it("now() serializes BigInt timestamp safely for JSON.stringify and replays identical Int64", async () => {
        const mod = mkModule([
            mkFn(
                "main",
                [
                    {
                        kind: "call", id: "c-print",
                        fn: { kind: "ident", id: "i-print", name: "print" },
                        args: [{
                            kind: "call", id: "c-i64s",
                            fn: { kind: "ident", id: "i-i64s", name: "int64ToString" },
                            args: [{
                                kind: "call", id: "c-now",
                                fn: { kind: "ident", id: "i-now", name: "now" },
                                args: [],
                            }],
                        }],
                    },
                    mkLiteral(0, "l-ret"),
                ],
                { effects: ["io", "reads"] },
            ),
        ]);

        const recordResult = await compileAndRunModule(mod, { record: true });
        expect(recordResult.exitCode).toBe(0);
        expect(recordResult.output).toMatch(/^\d+$/);
        expect(recordResult.replayToken).toBeDefined();

        // Must NOT throw TypeError: Do not know how to serialize a BigInt
        const serialized = JSON.stringify(recordResult.replayToken);
        const deserialized = JSON.parse(serialized) as ReplayToken;

        const nowEntry = deserialized.responses.find(e => e.kind === "now");
        expect(nowEntry).toBeDefined();
        expect(nowEntry!.result).toBe(recordResult.output);

        const replayResult = await compileAndRunModule(mod, { replayToken: deserialized });
        expect(replayResult.exitCode).toBe(0);
        expect(replayResult.output).toBe(recordResult.output);
    });
});

// =============================================================================
// Contract Verification Worker Thread Tests
// =============================================================================
// Uses Z3-only quantifier contracts (forall/exists) so Tier 1 (SoundBuiltinSolver)
// routes every verification to Tier 2 (verifyInWorker in the persistent Z3 worker).

import { describe, it, expect, beforeEach } from "vitest";
import { contractVerify, clearVerificationCache } from "../../src/contracts/verify.js";
import type { EdictModule, FunctionDef, Expression, Contract, Param } from "../../src/ast/nodes.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let idCounter = 0;
function uid(): string { return `worker-test-${++idCounter}`; }

function mkLit(value: number | boolean): Expression {
    const id = uid();
    if (typeof value === "number") {
        return { kind: "literal", id, value, type: { kind: "basic", name: "Int" } } as any;
    }
    return { kind: "literal", id, value, type: { kind: "basic", name: "Bool" } } as any;
}

function mkIdent(name: string): Expression {
    return { kind: "ident", id: uid(), name };
}

function mkBinop(op: string, left: Expression, right: Expression): Expression {
    return { kind: "binop", id: uid(), op, left, right } as any;
}

function mkForall(variable: string, from: Expression, to: Expression, body: Expression): Expression {
    return {
        kind: "forall",
        id: uid(),
        variable,
        range: { from, to },
        body,
    } as any;
}

function mkParam(name: string, typeName: string): Param {
    return { kind: "param", id: uid(), name, type: { kind: "basic", name: typeName } } as any;
}

function mkPre(condition: Expression): Contract {
    return { kind: "pre", id: uid(), condition };
}

function mkPost(condition: Expression): Contract {
    return { kind: "post", id: uid(), condition };
}

function mkFn(opts: {
    name?: string;
    params?: Param[];
    contracts?: Contract[];
    body?: Expression[];
}): FunctionDef {
    return {
        kind: "fn",
        id: uid(),
        name: opts.name ?? "testFn",
        params: opts.params ?? [],
        effects: ["pure"],
        returnType: { kind: "basic", name: "Int" },
        contracts: opts.contracts ?? [],
        body: opts.body ?? [mkLit(0)],
    };
}

function mkModule(defs: FunctionDef[]): EdictModule {
    return {
        kind: "module",
        id: uid(),
        name: "test",
        imports: [],
        definitions: defs,
    };
}

/** Provable Z3-only quantifier function: pre n >= 0, post forall i in [0, n): i >= 0 */
function mkProvableQuantifierFn(name = "qProven"): FunctionDef {
    return mkFn({
        name,
        params: [mkParam("n", "Int")],
        contracts: [
            mkPre(mkBinop(">=", mkIdent("n"), mkLit(0))),
            mkPost(mkForall("i", mkLit(0), mkIdent("n"), mkBinop(">=", mkIdent("i"), mkLit(0)))),
        ],
        body: [mkIdent("n")],
    });
}

/** Failing Z3-only quantifier function: pre n > 0, post forall i in [0, n): i > 0 (fails at i = 0) */
function mkFailingQuantifierFn(name = "qFailing"): FunctionDef {
    return mkFn({
        name,
        params: [mkParam("n", "Int")],
        contracts: [
            mkPre(mkBinop(">", mkIdent("n"), mkLit(0))),
            mkPost(mkForall("i", mkLit(0), mkIdent("n"), mkBinop(">", mkIdent("i"), mkLit(0)))),
        ],
        body: [mkIdent("n")],
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("contract verification worker thread (Z3-only quantifiers)", () => {
    beforeEach(() => {
        clearVerificationCache();
        idCounter = 0;
    });

    it("1. worker produces same results as direct verification on Z3-only quantifiers", async () => {
        const workerResult = await contractVerify(mkModule([mkProvableQuantifierFn()]), { useWorker: true });

        clearVerificationCache();
        idCounter = 0;

        const directResult = await contractVerify(mkModule([mkProvableQuantifierFn()]), { useWorker: false });

        expect(workerResult.errors).toHaveLength(directResult.errors.length);
        expect(workerResult.errors).toHaveLength(0);
    }, 20_000);

    it("2. cache + worker integration — first miss runs Z3 worker, second hit uses cache", async () => {
        const r1 = await contractVerify(mkModule([mkProvableQuantifierFn()]), { useWorker: true });
        expect(r1.errors).toHaveLength(0);
        expect(r1.cacheStats?.hits).toBe(0);
        expect(r1.cacheStats?.misses).toBeGreaterThan(0);

        idCounter = 0;
        const start = performance.now();
        const r2 = await contractVerify(mkModule([mkProvableQuantifierFn()]), { useWorker: true });
        const elapsed = performance.now() - start;

        expect(r2.errors).toHaveLength(0);
        expect(r2.cacheStats?.hits).toBeGreaterThan(0);
        expect(r2.cacheStats?.misses).toBe(0);
        expect(elapsed).toBeLessThan(100);
    }, 20_000);

    it("3. quantifier contract failure via worker returns counterexample", async () => {
        const result = await contractVerify(mkModule([mkFailingQuantifierFn()]), { useWorker: true });
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors[0]!.error).toBe("contract_failure");
    }, 20_000);

    it("4. no worker for empty contracts", async () => {
        const fn = mkFn({
            name: "simple",
            params: [mkParam("x", "Int")],
            contracts: [],
            body: [mkIdent("x")],
        });

        const start = performance.now();
        const result = await contractVerify(mkModule([fn]), { useWorker: true });
        const elapsed = performance.now() - start;

        expect(result.errors).toHaveLength(0);
        expect(elapsed).toBeLessThan(50);
    }, 15_000);

    it("5. worker handles multiple Z3-only functions with mixed results", async () => {
        const result = await contractVerify(
            mkModule([mkProvableQuantifierFn("proven"), mkFailingQuantifierFn("failing")]),
            { useWorker: true },
        );
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]!.error).toBe("contract_failure");
    }, 20_000);

    it("6. BUG-1: worker timeout returns verification_timeout and never poisons verificationCache", async () => {
        const mod = mkModule([mkFailingQuantifierFn("badAfterTimeout")]);

        // Force worker timeout (1ms) on an uncached Z3-only function
        const timedOut = await contractVerify(mod, { useWorker: true, workerTimeoutMs: 1 });
        expect(timedOut.errors.length).toBeGreaterThan(0);
        expect(timedOut.errors[0]!.error).toBe("verification_timeout");

        // Next verification of the EXACT same module must NOT hit the cache —
        // it must actually re-run Z3 and catch the real contract violation!
        const retry = await contractVerify(mod, { useWorker: true });
        expect(retry.cacheStats?.hits).toBe(0);
        expect(retry.errors.length).toBeGreaterThan(0);
        expect(retry.errors[0]!.error).toBe("contract_failure");
    }, 30_000);
});

// =============================================================================
// BUG-1 Regression Tests — Persistent Z3 Worker Failure Soundness
// =============================================================================
// Verifies that worker error messages, worker 'error' events, and worker 'exit'
// events NEVER silently resolve { errors: [], diagnostics: [] } and NEVER poison
// verificationCache.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { EdictModule, FunctionDef, Expression, Contract, Param } from "../../src/ast/nodes.js";

type FakeBehavior = "error_msg" | "emit_error" | "emit_exit" | "contract_failure";
let nextBehavior: FakeBehavior = "error_msg";

class FakeWorker extends EventEmitter {
    ref() {}
    unref() {}
    async terminate() {
        return 0;
    }
    postMessage(req: { id: number; workItems: { fnName: string }[] }) {
        queueMicrotask(() => {
            const behavior = nextBehavior;
            if (behavior === "error_msg") {
                this.emit("message", { id: req.id, type: "error", message: "simulated z3 wasm failure" });
            } else if (behavior === "emit_error") {
                this.emit("error", new Error("simulated worker crash"));
            } else if (behavior === "emit_exit") {
                this.emit("exit", 1);
            } else {
                this.emit("message", {
                    id: req.id,
                    type: "result",
                    data: {
                        errors: [{
                            error: "contract_failure",
                            nodeId: "fn-bad",
                            contractId: "post-bad",
                            functionName: req.workItems[0]?.fnName ?? "badFn",
                            contractKind: "post",
                            counterexample: { n: "1" },
                        }],
                        diagnostics: [],
                    },
                });
            }
        });
    }
}

vi.mock("node:worker_threads", () => ({
    Worker: FakeWorker,
}));

const { contractVerify, clearVerificationCache } = await import("../../src/contracts/verify.js");

function mkFailingQuantifierModule(fnName: string): EdictModule {
    const fn: FunctionDef = {
        kind: "fn",
        id: "fn-bad",
        name: fnName,
        params: [{ kind: "param", id: "p-n", name: "n", type: { kind: "basic", name: "Int" } } as Param],
        effects: ["pure"],
        returnType: { kind: "basic", name: "Int" },
        contracts: [
            {
                kind: "pre",
                id: "pre-1",
                condition: {
                    kind: "binop",
                    id: "b-pre",
                    op: ">",
                    left: { kind: "ident", id: "i-n1", name: "n" },
                    right: { kind: "literal", id: "l-0", value: 0 },
                } as Expression,
            } as Contract,
            {
                kind: "post",
                id: "post-bad",
                condition: {
                    kind: "forall",
                    id: "fa-1",
                    variable: "i",
                    range: {
                        from: { kind: "literal", id: "l-0b", value: 0 },
                        to: { kind: "ident", id: "i-n2", name: "n" },
                    },
                    body: {
                        kind: "binop",
                        id: "b-body",
                        op: ">",
                        left: { kind: "ident", id: "i-i", name: "i" },
                        right: { kind: "literal", id: "l-0c", value: 0 },
                    },
                } as unknown as Expression,
            } as Contract,
        ],
        body: [{ kind: "ident", id: "i-ret", name: "n" }],
    };

    return {
        kind: "module",
        id: "mod-worker-fail",
        name: "worker_fail_test",
        imports: [],
        definitions: [fn],
    };
}

describe("BUG-1: Z3 worker failures never silently pass or poison verificationCache", () => {
    beforeEach(() => {
        clearVerificationCache();
    });

    it.each([
        ["worker error message", "error_msg", "worker_error"],
        ["worker 'error' event", "emit_error", "worker_error"],
        ["worker 'exit' event", "emit_exit", "worker_exit:1"],
    ] as const)("%s returns structured error and leaves cache unpoisoned", async (_label, behavior, expectedReasonSubstr) => {
        const mod = mkFailingQuantifierModule("badFn");

        // 1. Trigger worker failure
        nextBehavior = behavior;
        const failedRes = await contractVerify(mod, { useWorker: true });
        expect(failedRes.errors.length).toBeGreaterThan(0);
        expect(failedRes.errors[0]!.error).toBe("contract_verification_unsupported");
        if (failedRes.errors[0]!.error === "contract_verification_unsupported") {
            expect(failedRes.errors[0]!.nodeId).toBe("worker");
            expect(failedRes.errors[0]!.functionName).toBe("<worker>");
            expect(failedRes.errors[0]!.reason).toContain(expectedReasonSubstr);
        }

        // 2. Worker recovers — second call must NOT be a cache hit and MUST report contract_failure
        nextBehavior = "contract_failure";
        const recoveredRes = await contractVerify(mod, { useWorker: true });
        expect(recoveredRes.cacheStats?.hits).toBe(0);
        expect(recoveredRes.errors).toHaveLength(1);
        expect(recoveredRes.errors[0]!.error).toBe("contract_failure");
    });
});

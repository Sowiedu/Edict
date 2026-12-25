// =============================================================================
// BUG-8 Regression Tests — Non-Boolean Callsite Preconditions
// =============================================================================
// Verifies that both verifyCallSitePreconditions (async/Z3) and
// verifyCallSitePreconditionsSync (Tier 1 sound solver) emit
// `undecidable_predicate` ("non_boolean_precondition") instead of silently
// continuing when a callee precondition translates to a non-Boolean sort.

import { describe, it, expect, beforeEach } from "vitest";
import {
    contractVerify,
    contractVerifySync,
    clearVerificationCache,
} from "../../src/contracts/verify.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type { EdictModule } from "../../src/ast/nodes.js";

function mkNonBoolPreconditionModule(): EdictModule {
    return {
        kind: "module",
        id: "mod-nonbool-pre",
        name: "nonbool_pre",
        imports: [],
        definitions: [
            {
                kind: "fn",
                id: "fn-callee",
                name: "callee",
                params: [{ kind: "param", id: "p-x", name: "x", type: { kind: "basic", name: "Int" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [
                    {
                        kind: "pre",
                        id: "pre-nonbool",
                        // Deliberately Int-typed (non-Boolean) precondition: `x + 1`
                        condition: {
                            kind: "binop",
                            id: "bin-pre",
                            op: "+",
                            left: { kind: "ident", id: "id-x-pre", name: "x" },
                            right: { kind: "literal", id: "lit-1", value: 1 },
                        },
                    },
                ],
                body: [{ kind: "ident", id: "id-x-ret", name: "x" }],
            },
            {
                kind: "fn",
                id: "fn-caller",
                name: "caller",
                params: [{ kind: "param", id: "p-y", name: "y", type: { kind: "basic", name: "Int" } }],
                effects: ["pure"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        id: "call-callee-001",
                        fn: { kind: "ident", id: "id-callee", name: "callee" },
                        args: [{ kind: "ident", id: "id-y", name: "y" }],
                    },
                ],
            },
        ],
    };
}

describe("BUG-8: non-boolean callsite preconditions emit undecidable_predicate", () => {
    beforeEach(() => {
        clearVerificationCache();
    });

    it("contractVerifySync (verifyCallSitePreconditionsSync) reports non_boolean_precondition", () => {
        const mod = mkNonBoolPreconditionModule();
        const res = contractVerifySync(mod, createSoundBuiltinSolver());

        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toEqual({
            error: "undecidable_predicate",
            nodeId: "call-callee-001",
            contractId: "pre-nonbool",
            functionName: "caller",
            unsupportedNodeKind: "non_boolean_precondition",
        });
    });

    it("contractVerify async/Z3 (verifyCallSitePreconditions) reports non_boolean_precondition", async () => {
        const mod = mkNonBoolPreconditionModule();
        const res = await contractVerify(mod, { useWorker: false });

        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]).toEqual({
            error: "undecidable_predicate",
            nodeId: "call-callee-001",
            contractId: "pre-nonbool",
            functionName: "caller",
            unsupportedNodeKind: "non_boolean_precondition",
        });
    });
});

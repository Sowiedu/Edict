// =============================================================================
// Verification Verdict & Trust Certificate Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { check } from "../../src/check.js";
import {
    buildVerificationVerdict,
    computeModuleContentHash,
    verifyVerdictIntegrity,
    type VerificationVerdict,
} from "../../src/contracts/verdict.js";
import {
    analysisDiagnostic,
    contractFailure,
    typeMismatch,
} from "../../src/errors/structured-errors.js";
import type {
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
    TypeExpr,
} from "../../src/ast/nodes.js";

// =============================================================================
// AST Helpers
// =============================================================================

const INT: TypeExpr = { kind: "basic", name: "Int" };
const STRING: TypeExpr = { kind: "basic", name: "String" };

function lit(id: string, value: number | string | boolean): Expression {
    return { kind: "literal", id, value };
}

function ident(id: string, name: string): Expression {
    return { kind: "ident", id, name };
}

function binop(
    id: string,
    op: "+" | "-" | "*" | "/" | ">=" | ">" | "<=" | "<" | "==" | "!=",
    left: Expression,
    right: Expression,
): Expression {
    return { kind: "binop", id, op, left, right };
}

function call(id: string, fnName: string, args: Expression[]): Expression {
    return { kind: "call", id, fn: ident(`${id}-fn`, fnName), args };
}

function param(id: string, name: string, type: TypeExpr): Param {
    return { kind: "param", id, name, type };
}

function pre(id: string, condition: Expression): Contract {
    return { kind: "pre", id, condition };
}

function post(id: string, condition: Expression): Contract {
    return { kind: "post", id, condition };
}

function makePureContractedModule(): EdictModule {
    const absAddFn: FunctionDef = {
        kind: "fn",
        id: "fn-add-nonneg",
        name: "add_nonneg",
        export: true,
        params: [param("p-a", "a", INT), param("p-b", "b", INT)],
        effects: ["pure"],
        returnType: INT,
        contracts: [
            pre("c-pre-a", binop("b-pre-a", ">=", ident("id-pre-a", "a"), lit("l-zero-a", 0))),
            pre("c-pre-b", binop("b-pre-b", ">=", ident("id-pre-b", "b"), lit("l-zero-b", 0))),
            post("c-post-res", binop("b-post-res", ">=", ident("id-post-res", "result"), lit("l-zero-r", 0))),
        ],
        body: [binop("b-body", "+", ident("id-a", "a"), ident("id-b", "b"))],
    };

    return {
        kind: "module",
        id: "mod-pure-math",
        name: "pure_math",
        imports: [],
        definitions: [absAddFn],
    };
}

function reorderObjectKeysReverse(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(reorderObjectKeysReverse);
    }
    if (value !== null && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(obj).reverse()) {
            out[key] = reorderObjectKeysReverse(obj[key]);
        }
        return out;
    }
    return value;
}

// =============================================================================
// Tests
// =============================================================================

describe("Verification Verdict & Trust Certificate", () => {
    it("produces status 'verified' with zeroImportWasm and deterministic true for a pure, contracted, zero-import module", async () => {
        const mod = makePureContractedModule();
        const checkResult = await check(mod);
        expect(checkResult.ok).toBe(true);
        expect(checkResult.errors).toEqual([]);
        expect(checkResult.diagnostics ?? []).toEqual([]);

        const verdict = buildVerificationVerdict({
            module: checkResult.module!,
            diagnostics: checkResult.diagnostics ?? [],
            errors: checkResult.errors,
            totalFunctions: ["add_nonneg"],
            boundsChecksEliminated: 2,
            divChecksEliminated: 1,
        });

        expect(verdict.schemaVersion).toBe("1.0");
        expect(verdict.moduleName).toBe("pure_math");
        expect(verdict.contentHash).toMatch(/^[0-9a-f]{64}$/);
        expect(verdict.status).toBe("verified");
        expect(verdict.trustedAxioms).toEqual([]);
        expect(verdict.skippedContracts).toEqual([]);
        expect(verdict.provenContracts).toEqual([
            { functionName: "add_nonneg", contractId: "c-pre-a", kind: "pre", status: "proven" },
            { functionName: "add_nonneg", contractId: "c-pre-b", kind: "pre", status: "proven" },
            { functionName: "add_nonneg", contractId: "c-post-res", kind: "post", status: "proven" },
        ]);
        expect(verdict.guarantees).toEqual({
            memorySafe: true,
            deterministic: true,
            totalFunctions: ["add_nonneg"],
            zeroImportWasm: true,
            boundsChecksEliminated: 2,
            divChecksEliminated: 1,
        });
    });

    it("lists exact trustedAxioms, sets zeroImportWasm=false and status='partial' when calling a host builtin (println)", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-io",
            name: "greeter",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["io"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        call("call-print-1", "println", [lit("l-hi", "hello")]),
                        call("call-print-2", "println", [lit("l-bye", "world")]),
                        lit("l-ret", 0),
                    ],
                },
            ],
        };

        const checkResult = await check(mod);
        expect(checkResult.ok).toBe(true);

        const verdict = buildVerificationVerdict({
            module: checkResult.module!,
            diagnostics: checkResult.diagnostics ?? [],
            errors: checkResult.errors,
        });

        expect(verdict.status).toBe("partial");
        expect(verdict.guarantees.zeroImportWasm).toBe(false);
        expect(verdict.guarantees.deterministic).toBe(false);
        expect(verdict.guarantees.memorySafe).toBe(true);
        // Deduplicated even though println was called twice
        expect(verdict.trustedAxioms).toEqual([
            {
                kind: "host_builtin",
                module: "host",
                name: "println",
                reason: "Host runtime builtin assumed without WASM proof",
            },
        ]);
    });

    it("marks pure host builtins as host_builtin axioms while keeping deterministic=true", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-pure-host",
            name: "upper_mod",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-shout",
                    name: "shout",
                    params: [param("p-s", "s", STRING)],
                    effects: ["pure"],
                    returnType: STRING,
                    contracts: [],
                    body: [call("call-repeat", "string_repeat", [ident("id-s", "s"), lit("l-2", 2)])],
                },
            ],
        };

        const checkResult = await check(mod);
        expect(checkResult.ok).toBe(true);

        const verdict = buildVerificationVerdict({
            module: checkResult.module!,
            diagnostics: checkResult.diagnostics ?? [],
            errors: checkResult.errors,
        });

        expect(verdict.status).toBe("partial");
        expect(verdict.guarantees.zeroImportWasm).toBe(false);
        expect(verdict.guarantees.deterministic).toBe(true);
        expect(verdict.trustedAxioms).toEqual([
            {
                kind: "host_builtin",
                module: "host",
                name: "string_repeat",
                reason: "Host runtime builtin assumed without WASM proof",
            },
        ]);
    });

    it("records non-builtin external imports as external_import axioms with zeroImportWasm=false and status='partial'", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-ext",
            name: "price_consumer",
            imports: [
                {
                    kind: "import",
                    id: "imp-oracle",
                    module: "oracle_host",
                    names: ["fetch_price"],
                    types: {
                        fetch_price: {
                            kind: "fn_type",
                            params: [INT],
                            effects: ["reads"],
                            returnType: INT,
                        },
                    },
                },
            ],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-get",
                    name: "get_price",
                    params: [param("p-id", "asset_id", INT)],
                    effects: ["reads"],
                    returnType: INT,
                    contracts: [],
                    body: [call("call-fp", "fetch_price", [ident("id-asset", "asset_id")])],
                },
            ],
        };

        const checkResult = await check(mod);
        expect(checkResult.ok).toBe(true);

        const verdict = buildVerificationVerdict({
            module: checkResult.module!,
            diagnostics: checkResult.diagnostics ?? [],
            errors: checkResult.errors,
        });

        expect(verdict.status).toBe("partial");
        expect(verdict.guarantees.zeroImportWasm).toBe(false);
        expect(verdict.guarantees.deterministic).toBe(false);
        expect(verdict.trustedAxioms).toEqual([
            {
                kind: "external_import",
                module: "oracle_host",
                name: "fetch_price",
                reason: "External host import assumed without proof",
            },
        ]);
    });

    it("marks modules calling nondeterministic builtins (randomInt, now, env) as deterministic=false", () => {
        for (const [builtinName, args] of [
            ["randomInt", [lit("l-1", 1), lit("l-10", 10)]],
            ["now", []],
            ["env", [lit("l-env", "HOME")]],
        ] as const) {
            const mod: EdictModule = {
                kind: "module",
                id: `mod-${builtinName}`,
                name: `mod_${builtinName}`,
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: `fn-${builtinName}`,
                        name: "run",
                        params: [],
                        effects: ["pure"], // even if caller forgot reads, builtin metadata flags nondeterminism
                        returnType: INT,
                        contracts: [],
                        body: [call(`call-${builtinName}`, builtinName, [...args])],
                    },
                ],
            };

            const verdict = buildVerificationVerdict({ module: mod, diagnostics: [] });
            expect(verdict.guarantees.deterministic).toBe(false);
            expect(verdict.guarantees.zeroImportWasm).toBe(false);
            expect(verdict.status).toBe("partial");
            expect(verdict.trustedAxioms).toContainEqual({
                kind: "host_builtin",
                module: "host",
                name: builtinName,
                reason: "Host runtime builtin assumed without WASM proof",
            });
        }
    });

    it("lists skippedContracts and sets status='partial' when contract_skipped_unsupported_params diagnostics are present", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-skipped",
            name: "string_eq_contract",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-check-tag",
                    name: "check_tag",
                    params: [param("p-tag", "tag", STRING)],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [
                        post(
                            "c-post-tag",
                            binop("b-post-tag", "==", ident("id-tag", "tag"), lit("l-ok", "ok")),
                        ),
                    ],
                    body: [lit("l-one", 1)],
                },
            ],
        };

        // Run through real compiler pipeline to verify real diagnostic wiring
        const checkResult = await check(mod);
        expect(checkResult.ok).toBe(true);
        const diagnostics = checkResult.diagnostics ?? [];
        expect(diagnostics.some(d => d.diagnostic === "contract_skipped_unsupported_params")).toBe(true);

        const verdict = buildVerificationVerdict({
            module: checkResult.module!,
            diagnostics,
            errors: checkResult.errors,
        });

        expect(verdict.status).toBe("partial");
        expect(verdict.provenContracts).toEqual([]);
        expect(verdict.skippedContracts).toHaveLength(1);
        expect(verdict.skippedContracts[0]).toMatchObject({
            functionName: "check_tag",
            contractId: "c-post-tag",
            kind: "post",
            status: "skipped",
        });
        expect(verdict.skippedContracts[0]!.reason).toContain("tag");
    });

    it("handles callsite skip diagnostics on contract-free functions and effect-opaque diagnostics without falsely returning 'verified'", () => {
        const mod = makePureContractedModule();

        // Callsite skip diagnostic on a function with no own contracts
        const callsiteDiag = analysisDiagnostic(
            "contract_skipped_unsupported_params",
            "caller_without_contracts",
            "fn-caller",
            "contracts",
            "rec_arg",
        );
        const callsiteVerdict = buildVerificationVerdict({
            module: mod,
            diagnostics: [callsiteDiag],
        });
        expect(callsiteVerdict.status).toBe("partial");
        expect(callsiteVerdict.skippedContracts).toContainEqual({
            functionName: "caller_without_contracts",
            contractId: "fn-caller",
            kind: "pre",
            status: "skipped",
            reason: "Unsupported parameter(s) at callsite check: rec_arg",
        });

        // Effect-opaque diagnostic
        const effectDiag = analysisDiagnostic(
            "effect_skipped_unknown_callee",
            "add_nonneg",
            "fn-add-nonneg",
            "effects",
            "callback",
        );
        const opaqueVerdict = buildVerificationVerdict({
            module: mod,
            diagnostics: [effectDiag],
        });
        expect(opaqueVerdict.status).toBe("partial");
        expect(opaqueVerdict.guarantees.zeroImportWasm).toBe(false);
        expect(opaqueVerdict.trustedAxioms).toContainEqual({
            kind: "effect_opaque",
            module: "pure_math",
            name: "callback",
            reason: "Effect analysis skipped for unknown or higher-order callee",
        });
    });

    it("returns status='unverified' when errors exist (contract failure and type error)", async () => {
        // 1. Real contract failure through check()
        const failingMod: EdictModule = {
            kind: "module",
            id: "mod-fail",
            name: "broken_contract",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-bad",
                    name: "always_positive",
                    params: [param("p-x", "x", INT)],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [
                        post("c-bad-post", binop("b-gt", ">", ident("id-r", "result"), lit("l-0", 0))),
                    ],
                    body: [ident("id-x", "x")],
                },
            ],
        };

        const checkResult = await check(failingMod);
        expect(checkResult.ok).toBe(false);
        expect(checkResult.errors.length).toBeGreaterThan(0);

        const failVerdict = buildVerificationVerdict({
            module: failingMod,
            diagnostics: checkResult.diagnostics ?? [],
            errors: checkResult.errors,
        });

        expect(failVerdict.status).toBe("unverified");
        expect(failVerdict.provenContracts).toEqual([]);
        expect(failVerdict.guarantees.memorySafe).toBe(false);

        // 2. Direct contract_failure alongside another proven contract
        const pureMod = makePureContractedModule();
        const directContractErr = contractFailure(
            "fn-add-nonneg",
            "c-post-res",
            "add_nonneg",
            "post",
            { a: 0, b: 0, result: -1 },
        );
        const partialFailVerdict = buildVerificationVerdict({
            module: pureMod,
            diagnostics: [],
            errors: [directContractErr],
        });
        expect(partialFailVerdict.status).toBe("unverified");
        expect(partialFailVerdict.provenContracts.some(c => c.contractId === "c-post-res")).toBe(false);

        // 3. Pre-contract type error halts before contract verification
        const typeErrVerdict = buildVerificationVerdict({
            module: pureMod,
            diagnostics: [],
            errors: [typeMismatch("b-body", INT, STRING)],
        });
        expect(typeErrVerdict.status).toBe("unverified");
        expect(typeErrVerdict.provenContracts).toEqual([]);
        expect(typeErrVerdict.skippedContracts).toHaveLength(3);
    });

    it("verifyVerdictIntegrity returns true on untouched/key-reordered module and false after any AST mutation", () => {
        const mod = makePureContractedModule();
        const verdict: VerificationVerdict = buildVerificationVerdict({
            module: mod,
            diagnostics: [],
        });

        // Untouched module passes integrity check
        expect(verifyVerdictIntegrity(mod, verdict)).toBe(true);

        // Reordered keys (same canonical AST) still passes
        const reordered = reorderObjectKeysReverse(mod) as EdictModule;
        expect(verifyVerdictIntegrity(reordered, verdict)).toBe(true);

        // JSON round-trip with optional undefined properties stripped still passes
        const withUndefined = { ...mod, schemaVersion: undefined };
        expect(verifyVerdictIntegrity(withUndefined, verdict)).toBe(true);

        // Mutating a single literal in a contract invalidates integrity
        const mutatedContractMod: EdictModule = structuredClone(mod);
        const fn1 = mutatedContractMod.definitions[0] as FunctionDef;
        const preCondition = fn1.contracts[0]!.condition!;
        if (preCondition.kind === "binop" && preCondition.right.kind === "literal") {
            preCondition.right.value = 1; // changed 0 -> 1
        }
        expect(verifyVerdictIntegrity(mutatedContractMod, verdict)).toBe(false);

        // Mutating a single operator in the body invalidates integrity
        const mutatedBodyMod: EdictModule = structuredClone(mod);
        const fn2 = mutatedBodyMod.definitions[0] as FunctionDef;
        const bodyExpr = fn2.body[0]!;
        if (bodyExpr.kind === "binop") {
            bodyExpr.op = "-"; // changed + -> -
        }
        expect(verifyVerdictIntegrity(mutatedBodyMod, verdict)).toBe(false);

        // Mutating module name invalidates integrity
        const renamedMod: EdictModule = { ...structuredClone(mod), name: "pure_math_v2" };
        expect(verifyVerdictIntegrity(renamedMod, verdict)).toBe(false);

        // Tampering with contentHash in certificate invalidates integrity
        const tamperedVerdict: VerificationVerdict = {
            ...verdict,
            contentHash: "0".repeat(64),
        };
        expect(verifyVerdictIntegrity(mod, tamperedVerdict)).toBe(false);
    });

    it("proves zeroImportWasm=true and status='verified' for a pure string module using WASM-native substring, intToString, and string_length", async () => {
        const mod: EdictModule = {
            kind: "module",
            id: "mod-pure-string",
            name: "pure_strings",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-fmt-len",
                    name: "format_prefix_len",
                    export: true,
                    params: [param("p-n", "n", INT)],
                    effects: ["pure"],
                    returnType: INT,
                    contracts: [],
                    body: [
                        {
                            kind: "let",
                            id: "let-s",
                            name: "s",
                            value: call("call-i2s", "intToString", [ident("id-n", "n")]),
                        },
                        {
                            kind: "let",
                            id: "let-sub",
                            name: "sub",
                            value: call("call-sub", "substring", [
                                ident("id-s", "s"),
                                lit("l-start", 0),
                                lit("l-end", 1),
                            ]),
                        },
                        call("call-len", "string_length", [ident("id-sub", "sub")]),
                    ],
                },
            ],
        };

        const checkResult = await check(mod);
        expect(checkResult.ok).toBe(true);
        expect(checkResult.errors).toEqual([]);
        expect(checkResult.diagnostics ?? []).toEqual([]);

        const verdict = buildVerificationVerdict({
            module: checkResult.module!,
            diagnostics: checkResult.diagnostics ?? [],
            errors: checkResult.errors,
        });

        expect(verdict.trustedAxioms).toEqual([]);
        expect(verdict.guarantees.zeroImportWasm).toBe(true);
        expect(verdict.guarantees.deterministic).toBe(true);
        expect(verdict.guarantees.memorySafe).toBe(true);
        expect(verdict.status).toBe("verified");
        expect(verifyVerdictIntegrity(checkResult.module!, verdict)).toBe(true);
    });

    it("pure-JS SHA-256 matches Node crypto SHA-256 across canonical ASTs and UTF-8 edge cases", () => {
        // Test various module shapes including empty definitions, multibyte UTF-8 strings,
        // and long payloads crossing 55/56/64/128-byte SHA-256 block boundaries.
        const payloads = [
            "",
            "abc",
            "a".repeat(55),
            "a".repeat(56),
            "a".repeat(64),
            "a".repeat(128),
            "こんにちは世界🚀🔐—Edict",
        ];

        for (const payload of payloads) {
            const mod: EdictModule = {
                kind: "module",
                id: "mod-hash-test",
                name: payload || "empty",
                imports: [],
                definitions: [
                    {
                        kind: "fn",
                        id: "fn-str",
                        name: "get_str",
                        params: [],
                        effects: ["pure"],
                        returnType: STRING,
                        contracts: [],
                        body: [lit("l-payload", payload)],
                    },
                ],
            };

            // Independently canonicalize with sorted keys and hash via node:crypto
            const canonicalizeForOracle = (v: unknown): string => {
                if (v === null || v === undefined) return "null";
                if (typeof v === "string") return JSON.stringify(v);
                if (typeof v === "number") return Object.is(v, -0) ? "0" : JSON.stringify(v);
                if (typeof v === "boolean") return v ? "true" : "false";
                if (Array.isArray(v)) return "[" + v.map(canonicalizeForOracle).join(",") + "]";
                const obj = v as Record<string, unknown>;
                const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
                return "{" + keys.map(k => JSON.stringify(k) + ":" + canonicalizeForOracle(obj[k])).join(",") + "}";
            };

            const expected = createHash("sha256")
                .update(canonicalizeForOracle(mod), "utf8")
                .digest("hex");
            const actual = computeModuleContentHash(mod);

            expect(actual).toBe(expected);
        }
    });
});

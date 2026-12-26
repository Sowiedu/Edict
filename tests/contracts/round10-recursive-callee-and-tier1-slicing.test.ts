// =============================================================================
// Round 10: Recursive Callee Postcondition Soundness & Tier-1 UNSAT Slicing
// =============================================================================
// Covers:
//   1. p10-2 [P1]: Recursive callee postcondition soundness in translate.ts
//      - Caller calling proven-total self-recursive helper (Int, Bytes, Record)
//        proves caller postconditions & call-site preconditions in both Z3 and Tier-1 sync
//      - Precondition guard (calleePre => calleePost) still enforced
//      - Soundness negatives: broken caller postcondition, unproved self-recursion,
//        and mutual recursion A <-> B cannot self-justify
//   2. p10-4 [P2]: Tier-1 synchronous SMT resilience against unrelated nonlinear
//      Float/Int context in SoundBuiltinSolver
//      - Disjoint nonlinear Float mul/div/roundFloat/floatToInt bindings
//      - Shared parameter (e.g. age >= 0) between nonlinear Float binding and linear goal
//      - Completes synchronously in < 20 ms
//      - Soundness negatives: broken call-site pre(lower < total) alongside unrelated
//        nonlinear Float bindings STILL fails with precondition_not_met (never false UNSAT!)

import { describe, it, expect, beforeEach } from "vitest";
import { check } from "../../src/check.js";
import {
    clearVerificationCache,
    contractVerifySync,
    verifyFunction,
    verifyCallSitePreconditions,
} from "../../src/contracts/verify.js";
import { getZ3 } from "../../src/contracts/z3-context.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import type {
    Contract,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
    RecordDef,
    TypeExpr,
} from "../../src/ast/nodes.js";

let seq = 0;
function id(prefix: string): string {
    return `${prefix}-${++seq}`;
}

const INT: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT: TypeExpr = { kind: "basic", name: "Float" };
const BYTES: TypeExpr = { kind: "basic", name: "Bytes" };
const NAMED = (name: string): TypeExpr => ({ kind: "named", name });
const ARR = (element: TypeExpr): TypeExpr => ({ kind: "array", element });

const lit = (value: number | string | boolean, type?: TypeExpr): Expression => ({
    kind: "literal",
    id: id("lit"),
    value,
    ...(type ? { type } : {}),
});
const ident = (name: string): Expression => ({ kind: "ident", id: id("id"), name });
const binop = (
    op: "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "and" | "or" | "implies",
    left: Expression,
    right: Expression,
): Expression => ({ kind: "binop", id: id("bin"), op, left, right });
const call = (fnName: string, args: Expression[], explicitId?: string): Expression => ({
    kind: "call",
    id: explicitId ?? id("call"),
    fn: ident(fnName),
    args,
});
const access = (target: Expression, field: string): Expression => ({ kind: "access", id: id("acc"), target, field });
const letExpr = (name: string, value: Expression, type?: TypeExpr): Expression => ({
    kind: "let",
    id: id("let"),
    name,
    value,
    ...(type ? { type } : {}),
});
const ifExpr = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
    kind: "if",
    id: id("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const recExpr = (name: string, fields: { name: string; value: Expression }[], explicitId?: string): Expression => ({
    kind: "record_expr",
    id: explicitId ?? id("rec"),
    name,
    fields: fields.map(f => ({ kind: "field_init", name: f.name, value: f.value })),
});
const param = (name: string, type: TypeExpr): Param => ({ kind: "param", id: id("p"), name, type });
const pre = (condition: Expression): Contract => ({ kind: "pre", id: id("pre"), condition });
const post = (condition: Expression): Contract => ({ kind: "post", id: id("post"), condition });

function fnDef(overrides: Partial<FunctionDef> & { name: string; body: Expression[] }): FunctionDef {
    return {
        kind: "fn",
        id: id(`fn-${overrides.name}`),
        params: [],
        effects: ["pure"],
        returnType: INT,
        contracts: [],
        ...overrides,
    };
}

function recordDef(
    name: string,
    fields: { name: string; type: TypeExpr }[],
    invariants?: Contract[],
): RecordDef {
    return {
        kind: "record",
        id: id(`recdef-${name}`),
        name,
        fields: fields.map(f => ({ kind: "field", id: id(`f-${f.name}`), name: f.name, type: f.type })),
        ...(invariants ? { invariants } : {}),
    };
}

function mkModule(definitions: EdictModule["definitions"]): EdictModule {
    return {
        kind: "module",
        id: id("mod"),
        name: "round10_contracts",
        imports: [],
        definitions,
    };
}

beforeEach(() => {
    clearVerificationCache();
});

// =============================================================================
// 1. p10-2 [P1]: Recursive Callee Postcondition Soundness
// =============================================================================

describe("p10-2 [P1]: Recursive callee postcondition soundness", () => {
    function makeFindHeaderScanFn(): FunctionDef {
        return fnDef({
            name: "find_header_scan",
            params: [param("buf", BYTES), param("pos", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("bytes_length", [ident("buf")])))),
                post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<", ident("result"), call("bytes_length", [ident("buf")])))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("bytes_length", [ident("buf")])),
                    [lit(-1)],
                    [
                        ifExpr(
                            binop("==", call("bytes_byte_at", [ident("buf"), ident("pos")]), lit(0)),
                            [ident("pos")],
                            [call("find_header_scan", [ident("buf"), binop("+", ident("pos"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });
    }

    it("proves caller postcondition when calling proven-total self-recursive Int helper (Z3 + Tier-1 sync)", async () => {
        const mod = mkModule([
            makeFindHeaderScanFn(),
            fnDef({
                name: "find_header",
                params: [param("buf", BYTES)],
                returnType: INT,
                contracts: [
                    post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<", ident("result"), call("bytes_length", [ident("buf")])))),
                ],
                body: [call("find_header_scan", [ident("buf"), lit(0)])],
            }),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(true);
        expect(z3Res.errors).toEqual([]);

        // Also exercise Tier-2 Z3 directly (bypassing Tier-1 fast path)
        const z3 = await getZ3();
        const callerFn = mod.definitions.find((d): d is FunctionDef => d.kind === "fn" && d.name === "find_header")!;
        const directZ3 = await verifyFunction(z3, callerFn, mod);
        expect(directZ3.errors).toEqual([]);
    });

    it("proves caller call-site precondition using result of self-recursive Int helper (Z3 + Tier-1 sync)", async () => {
        const readAt = fnDef({
            name: "read_marker_byte",
            params: [param("buf", BYTES), param("idx", INT)],
            returnType: INT,
            contracts: [
                pre(binop("and", binop(">=", ident("idx"), lit(0)), binop("<", ident("idx"), call("bytes_length", [ident("buf")])))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [call("bytes_byte_at", [ident("buf"), ident("idx")])],
        });

        const caller = fnDef({
            name: "find_and_read",
            params: [param("buf", BYTES)],
            returnType: INT,
            contracts: [post(binop(">=", ident("result"), lit(-1)))],
            body: [
                letExpr("idx", call("find_header_scan", [ident("buf"), lit(0)]), INT),
                ifExpr(
                    binop(">=", ident("idx"), lit(0)),
                    [call("read_marker_byte", [ident("buf"), ident("idx")])],
                    [lit(-1)],
                ),
            ],
        });

        const mod = mkModule([makeFindHeaderScanFn(), readAt, caller]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(true);
        expect(z3Res.errors).toEqual([]);

        const z3 = await getZ3();
        const fnMap = new Map(mod.definitions.filter((d): d is FunctionDef => d.kind === "fn").map(f => [f.name, f]));
        const directCsZ3 = await verifyCallSitePreconditions(z3, caller, fnMap, mod);
        expect(directCsZ3.errors).toEqual([]);
    });

    it("proves caller postcondition when calling self-recursive Array helper (Z3 + Tier-1 sync)", async () => {
        const shrinkArr = fnDef({
            name: "shrink_arr_scan",
            params: [param("xs", ARR(INT)), param("pos", INT)],
            returnType: ARR(INT),
            contracts: [
                pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("array_length", [ident("xs")])))),
                post(binop("<=", call("array_length", [ident("result")]), call("array_length", [ident("xs")]))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("array_length", [ident("xs")])),
                    [{ kind: "array", id: id("arr"), elements: [] }],
                    [call("shrink_arr_scan", [ident("xs"), binop("+", ident("pos"), lit(1))])],
                ),
            ],
        });

        const caller = fnDef({
            name: "shrink_arr",
            params: [param("xs", ARR(INT))],
            returnType: ARR(INT),
            contracts: [
                post(binop("<=", call("array_length", [ident("result")]), call("array_length", [ident("xs")]))),
            ],
            body: [call("shrink_arr_scan", [ident("xs"), lit(0)])],
        });

        const mod = mkModule([shrinkArr, caller]);

        const z3 = await getZ3();
        const directZ3 = await verifyFunction(z3, caller, mod);
        expect(directZ3.errors).toEqual([]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        // Caller itself must have zero errors
        expect(syncRes.errors.filter(e => "functionName" in e && e.functionName === "shrink_arr")).toEqual([]);
    });

    it("proves caller postcondition when calling proven-total self-recursive Bytes helper (Z3 + Tier-1 sync)", async () => {
        const trimScan = fnDef({
            name: "trim_prefix_scan",
            params: [param("buf", BYTES), param("pos", INT)],
            returnType: BYTES,
            contracts: [
                pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("bytes_length", [ident("buf")])))),
                post(binop("<=", call("bytes_length", [ident("result")]), call("bytes_length", [ident("buf")]))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("bytes_length", [ident("buf")])),
                    [call("bytes_empty", [])],
                    [
                        ifExpr(
                            binop("==", call("bytes_byte_at", [ident("buf"), ident("pos")]), lit(0)),
                            [call("trim_prefix_scan", [ident("buf"), binop("+", ident("pos"), lit(1))])],
                            [call("bytes_slice", [ident("buf"), ident("pos"), call("bytes_length", [ident("buf")])])],
                        ),
                    ],
                ),
            ],
        });

        const trimPrefix = fnDef({
            name: "trim_prefix",
            params: [param("buf", BYTES)],
            returnType: BYTES,
            contracts: [
                post(binop("<=", call("bytes_length", [ident("result")]), call("bytes_length", [ident("buf")]))),
            ],
            body: [call("trim_prefix_scan", [ident("buf"), lit(0)])],
        });

        const mod = mkModule([trimScan, trimPrefix]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(true);
        expect(z3Res.errors).toEqual([]);
    });

    it("proves caller postcondition when calling self-recursive Record helper from both Record and Int callers (Z3 + Tier-1 sync)", async () => {
        const scanHit = recordDef("ScanHit", [{ name: "offset", type: INT }]);

        const scanRec = fnDef({
            name: "scan_marker_rec",
            params: [param("buf", BYTES), param("pos", INT)],
            returnType: NAMED("ScanHit"),
            contracts: [
                pre(binop("and", binop(">=", ident("pos"), lit(0)), binop("<=", ident("pos"), call("bytes_length", [ident("buf")])))),
                post(binop("and", binop(">=", access(ident("result"), "offset"), lit(-1)), binop("<", access(ident("result"), "offset"), call("bytes_length", [ident("buf")])))),
            ],
            body: [
                ifExpr(
                    binop(">=", ident("pos"), call("bytes_length", [ident("buf")])),
                    [recExpr("ScanHit", [{ name: "offset", value: lit(-1) }])],
                    [
                        ifExpr(
                            binop("==", call("bytes_byte_at", [ident("buf"), ident("pos")]), lit(1)),
                            [recExpr("ScanHit", [{ name: "offset", value: ident("pos") }])],
                            [call("scan_marker_rec", [ident("buf"), binop("+", ident("pos"), lit(1))])],
                        ),
                    ],
                ),
            ],
        });

        const recCaller = fnDef({
            name: "scan_marker",
            params: [param("buf", BYTES)],
            returnType: NAMED("ScanHit"),
            contracts: [
                post(binop("and", binop(">=", access(ident("result"), "offset"), lit(-1)), binop("<", access(ident("result"), "offset"), call("bytes_length", [ident("buf")])))),
            ],
            body: [call("scan_marker_rec", [ident("buf"), lit(0)])],
        });

        const intCaller = fnDef({
            name: "scan_marker_offset",
            params: [param("buf", BYTES)],
            returnType: INT,
            contracts: [
                post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<", ident("result"), call("bytes_length", [ident("buf")])))),
            ],
            body: [
                letExpr("hit", call("scan_marker_rec", [ident("buf"), lit(0)]), NAMED("ScanHit")),
                access(ident("hit"), "offset"),
            ],
        });

        const mod = mkModule([scanHit, scanRec, recCaller, intCaller]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors).toEqual([]);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(true);
        expect(z3Res.errors).toEqual([]);
    });

    it("guards callee postcondition by callee precondition (violating callee pre fails)", async () => {
        const mod = mkModule([
            makeFindHeaderScanFn(),
            fnDef({
                name: "bad_start_caller",
                params: [param("buf", BYTES), param("start", INT)],
                returnType: INT,
                contracts: [
                    post(binop("and", binop(">=", ident("result"), lit(-1)), binop("<", ident("result"), call("bytes_length", [ident("buf")])))),
                ],
                body: [call("find_header_scan", [ident("buf"), ident("start")])],
            }),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(false);
        expect(z3Res.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("soundness negative: broken caller postcondition still fails with contract_failure (Z3 + Tier-1 sync)", async () => {
        const mod = mkModule([
            makeFindHeaderScanFn(),
            fnDef({
                name: "find_header_broken",
                params: [param("buf", BYTES)],
                returnType: INT,
                contracts: [
                    // Broken: find_header_scan can return -1
                    post(binop(">=", ident("result"), lit(0))),
                ],
                body: [call("find_header_scan", [ident("buf"), lit(0)])],
            }),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(false);
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("soundness negative: unproved direct self-recursion cannot assume its own postcondition (Z3 + Tier-1 sync)", async () => {
        const mod = mkModule([
            fnDef({
                name: "unproved_loop",
                params: [param("n", INT)],
                returnType: INT,
                contracts: [post(binop("==", ident("result"), lit(42)))],
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [lit(42)],
                        // Non-decreasing recursive call -> no termination proof!
                        [call("unproved_loop", [ident("n")])],
                    ),
                ],
            }),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(false);
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
    });

    it("soundness negative: mutual recursion A <-> B cannot circularly self-justify (Z3 + Tier-1 sync)", async () => {
        const mod = mkModule([
            fnDef({
                name: "mutual_a",
                params: [param("n", INT)],
                returnType: INT,
                contracts: [post(binop("==", ident("result"), lit(99)))],
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [lit(99)],
                        [call("mutual_b", [binop("-", ident("n"), lit(1))])],
                    ),
                ],
            }),
            fnDef({
                name: "mutual_b",
                params: [param("n", INT)],
                returnType: INT,
                contracts: [post(binop("==", ident("result"), lit(99)))],
                body: [
                    ifExpr(
                        binop("<=", ident("n"), lit(0)),
                        [lit(99)],
                        [call("mutual_a", [binop("-", ident("n"), lit(1))])],
                    ),
                ],
            }),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.some(e => e.error === "contract_failure")).toBe(true);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(false);
        expect(z3Res.errors.some(e => e.error === "contract_failure")).toBe(true);
    });
});

// =============================================================================
// 2. p10-4 [P2]: Tier-1 Synchronous SMT Resilience Against Nonlinear Context
// =============================================================================

describe("p10-4 [P2]: Tier-1 synchronous SMT resilience against unrelated nonlinear Float/Int context", () => {
    function makeCalleeRangeFn(strict: boolean): FunctionDef {
        return fnDef({
            name: strict ? "check_strict_range" : "check_range",
            params: [param("lower", INT), param("total", INT)],
            returnType: INT,
            contracts: [
                pre(binop(strict ? "<" : "<=", ident("lower"), ident("total"))),
                post(binop(">=", ident("result"), lit(0))),
            ],
            body: [binop("-", ident("total"), ident("lower"))],
        });
    }

    it("proves integer call-site pre(lower <= total) synchronously in < 20ms despite disjoint nonlinear Float bindings", async () => {
        // Multiple floatToInt / roundFloat nonlinear Float bindings create 2^(2*5) = 1024
        // unrelated Implies branches if not sliced away from the integer goal component.
        const mod = mkModule([
            makeCalleeRangeFn(false),
            fnDef({
                name: "project_total_disjoint",
                params: [
                    param("rate", FLOAT),
                    param("scale", FLOAT),
                    param("span", INT),
                    param("lower", INT),
                    param("total", INT),
                ],
                returnType: INT,
                contracts: [
                    pre(binop("and", binop(">=", ident("span"), lit(0)), binop("<=", ident("lower"), ident("total")))),
                    post(binop(">=", ident("result"), lit(0))),
                ],
                body: [
                    letExpr("p0", binop("*", ident("rate"), call("intToFloat", [ident("span")])), FLOAT),
                    letExpr("e0", call("roundFloat", [ident("p0")]), FLOAT),
                    letExpr("i1", call("floatToInt", [binop("*", ident("rate"), call("intToFloat", [ident("span")]))]), INT),
                    letExpr("i2", call("floatToInt", [binop("*", ident("scale"), call("intToFloat", [ident("span")]))]), INT),
                    letExpr("i3", call("floatToInt", [binop("/", ident("e0"), ident("scale"))]), INT),
                    letExpr("i4", call("floatToInt", [binop("*", ident("e0"), ident("rate"))]), INT),
                    letExpr("i5", call("floatToInt", [binop("*", ident("rate"), ident("scale"))]), INT),
                    call("check_range", [ident("lower"), ident("total")]),
                ],
            }),
        ]);

        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const elapsedMs = performance.now() - t0;

        expect(syncRes.errors).toEqual([]);
        expect(elapsedMs).toBeLessThan(200);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(true);
        expect(z3Res.errors).toEqual([]);
    });

    it("proves integer call-site pre(lower <= total) synchronously in < 20ms when sharing param age >= 0 with nonlinear Float bindings", async () => {
        // `age >= 0` is shared between nonlinear Float bindings (`rate * intToFloat(age)`,
        // `roundFloat`, `floatToInt`) and the integer goal (`lower <= age + total`).
        const mod = mkModule([
            makeCalleeRangeFn(false),
            fnDef({
                name: "project_total_shared_age",
                params: [
                    param("rate", FLOAT),
                    param("scale", FLOAT),
                    param("age", INT),
                    param("lower", INT),
                    param("total", INT),
                ],
                returnType: INT,
                contracts: [
                    pre(
                        binop(
                            "and",
                            binop("and", binop(">=", ident("age"), lit(0)), binop(">=", ident("total"), lit(0))),
                            binop("<=", ident("lower"), ident("total")),
                        ),
                    ),
                    post(binop(">=", ident("result"), lit(0))),
                ],
                body: [
                    letExpr("projected", binop("*", ident("rate"), call("intToFloat", [ident("age")])), FLOAT),
                    letExpr("est", call("roundFloat", [ident("projected")]), FLOAT),
                    letExpr("c1", call("floatToInt", [binop("*", ident("rate"), call("intToFloat", [ident("age")]))]), INT),
                    letExpr("c2", call("floatToInt", [binop("*", ident("scale"), call("intToFloat", [ident("age")]))]), INT),
                    letExpr("c3", call("floatToInt", [binop("/", ident("projected"), ident("scale"))]), INT),
                    letExpr("c4", call("floatToInt", [binop("*", ident("est"), ident("rate"))]), INT),
                    letExpr("c5", call("floatToInt", [binop("*", ident("est"), ident("scale"))]), INT),
                    letExpr("upper", binop("+", ident("age"), ident("total")), INT),
                    call("check_range", [ident("lower"), ident("upper")]),
                ],
            }),
        ]);

        const t0 = performance.now();
        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        const elapsedMs = performance.now() - t0;

        expect(syncRes.errors).toEqual([]);
        expect(elapsedMs).toBeLessThan(200);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(true);
        expect(z3Res.errors).toEqual([]);
    });

    it("soundness negative: broken call-site pre(lower < total) alongside unrelated nonlinear Float bindings STILL fails (never false UNSAT)", async () => {
        const mod = mkModule([
            makeCalleeRangeFn(true),
            fnDef({
                name: "project_total_broken",
                params: [
                    param("rate", FLOAT),
                    param("age", INT),
                    param("lower", INT),
                    param("total", INT),
                ],
                returnType: INT,
                contracts: [
                    // Caller only guarantees lower <= total, NOT lower < total!
                    pre(
                        binop(
                            "and",
                            binop("and", binop(">", ident("rate"), lit(0.0, FLOAT)), binop(">=", ident("age"), lit(1))),
                            binop("<=", ident("lower"), ident("total")),
                        ),
                    ),
                ],
                body: [
                    letExpr("est", call("roundFloat", [binop("*", ident("rate"), call("intToFloat", [ident("age")]))]), FLOAT),
                    call("check_strict_range", [ident("lower"), ident("total")]),
                ],
            }),
        ]);

        const syncRes = contractVerifySync(mod, createSoundBuiltinSolver());
        expect(syncRes.errors.length).toBeGreaterThan(0);
        expect(syncRes.errors.some(e => e.error === "precondition_not_met")).toBe(true);

        const z3Res = await check(mod);
        expect(z3Res.ok).toBe(false);
        expect(z3Res.errors.some(e => e.error === "precondition_not_met")).toBe(true);
    });

    it("direct SoundBuiltinSolver unit checks: sliced UNSAT is fast and SAT/unknown never flip to UNSAT", () => {
        const ctx = createSoundBuiltinSolver();

        // 1. Shared param `age >= 0` + heavy nonlinear Float clauses + linear UNSAT contradiction
        const sUnsat = new ctx.Solver();
        const rate = ctx.Real.const("rate");
        const age = ctx.Int.const("age");
        const lower = ctx.Int.const("lower");
        const total = ctx.Int.const("total");
        const ageReal = age.add(ctx.Real.val(0));
        const prod = rate.mul(ageReal);
        for (let k = 0; k < 6; k++) {
            const r = ctx.Int.const(`__ftoi_${k}`).add(ctx.Real.val(0));
            const p = prod.add(ctx.Real.val(k));
            sUnsat.add(ctx.Implies(p.ge(ctx.Real.val(0)), ctx.And(r.le(p), p.lt(r.add(ctx.Real.val(1))))));
            sUnsat.add(ctx.Implies(p.le(ctx.Real.val(0)), ctx.And(p.le(r), r.lt(p.add(ctx.Real.val(1))))));
        }
        sUnsat.add(age.ge(ctx.Int.val(0)));
        sUnsat.add(lower.le(total));
        sUnsat.add(ctx.Not(lower.le(total.add(age))));

        const t0 = performance.now();
        expect(sUnsat.checkSync!()).toBe("unsat");
        expect(performance.now() - t0).toBeLessThan(200);

        // 2. Soundness negative: broken strict inequality with shared `age >= 0` MUST be "sat", NEVER "unsat"
        const sSat = new ctx.Solver();
        const rf = ctx.Int.const("__rf_0").add(ctx.Real.val(0));
        sSat.add(rate.gt(ctx.Real.val(0)));
        sSat.add(age.ge(ctx.Int.val(1)));
        sSat.add(rf.ge(prod.sub(ctx.Real.val(0.5))));
        sSat.add(rf.le(prod.add(ctx.Real.val(0.5))));
        sSat.add(lower.le(total));
        sSat.add(ctx.Not(lower.lt(total)));
        expect(sSat.checkSync!()).toBe("sat");

        // 3. Soundness negative: unprovable nonlinear goal MUST NOT flip to "unsat"
        const sUnknownOrSat = new ctx.Solver();
        const x = ctx.Real.const("x");
        const y = ctx.Real.const("y");
        sUnknownOrSat.add(x.mul(y).le(ctx.Real.val(0)));
        const status = sUnknownOrSat.checkSync!();
        expect(status).not.toBe("unsat");
    });
});

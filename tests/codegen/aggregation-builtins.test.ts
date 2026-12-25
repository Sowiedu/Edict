// =============================================================================
// Pure Financial / Time-Series Aggregation Builtins + BUG-2/BUG-7/Q12 E2E Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";
import { createHostImports } from "../../src/builtins/registry.js";
import { PRELOADED_AST_SENTINEL } from "../../src/builtins/domains/json.js";
import { writeStringResult, readString, type RuntimeState } from "../../src/builtins/host-helpers.js";
import { generateWorkerScaffold } from "../../src/deploy/scaffold.js";
import { Module, i32, createType } from "../../src/codegen/wasm-encoder.js";

// ---------------------------------------------------------------------------
// Compact AST builders for readable E2E test programs
// ---------------------------------------------------------------------------

let nextId = 0;
const id = (prefix = "n") => `${prefix}-${++nextId}`;

const T_INT = { kind: "basic", name: "Int" } as const;
const T_INT64 = { kind: "basic", name: "Int64" } as const;
const T_STR = { kind: "basic", name: "String" } as const;
const T_BOOL = { kind: "basic", name: "Bool" } as const;
const T_ARR_INT = { kind: "array", element: T_INT } as const;
const T_ARR_STR = { kind: "array", element: T_STR } as const;
const T_RES_INT_STR = { kind: "result", ok: T_INT, err: T_STR } as const;
const T_RES_STR_STR = { kind: "result", ok: T_STR, err: T_STR } as const;

const lit = (value: number | string | boolean, type?: unknown) =>
    type ? { kind: "literal", id: id("lit"), value, type } : { kind: "literal", id: id("lit"), value };
const lit64 = (value: number) => ({ kind: "literal", id: id("l64"), value, type: T_INT64 });
const ident = (name: string) => ({ kind: "ident", id: id("id"), name });
const call = (name: string, args: unknown[] = []) => ({
    kind: "call",
    id: id("call"),
    fn: ident(name),
    args,
});
const binop = (op: string, left: unknown, right: unknown) => ({
    kind: "binop",
    id: id("bin"),
    op,
    left,
    right,
});
const letBind = (name: string, value: unknown, type?: unknown) =>
    type ? { kind: "let", id: id("let"), name, type, value } : { kind: "let", id: id("let"), name, value };
const ifExpr = (condition: unknown, thenBranch: unknown[], elseBranch: unknown[]) => ({
    kind: "if",
    id: id("if"),
    condition,
    then: thenBranch,
    else: elseBranch,
});
const param = (name: string, type: unknown) => ({ kind: "param", id: id("p"), name, type });
const fnDef = (name: string, params: unknown[], effects: string[], returnType: unknown, body: unknown[]) => ({
    kind: "fn",
    id: id("fn"),
    name,
    params,
    effects,
    returnType,
    contracts: [],
    body,
});

async function compileModule(definitions: unknown[]) {
    const ast = {
        kind: "module",
        id: id("mod"),
        name: "agg_test",
        imports: [],
        definitions,
    };
    const ck = await check(ast);
    if (!ck.ok || !ck.module) {
        throw new Error(`Check failed: ${JSON.stringify(ck.errors, null, 2)}`);
    }
    const comp = compile(ck.module, { typeInfo: ck.typeInfo, backend: "typescript" });
    if (!comp.ok) {
        throw new Error(`Compile failed: ${JSON.stringify(comp.errors, null, 2)}`);
    }
    return comp.wasm;
}

async function runMain(body: unknown[], effects: string[] = ["pure"], extraDefs: unknown[] = []) {
    const wasm = await compileModule([
        ...extraDefs,
        fnDef("main", [], effects, T_INT, body),
    ]);
    return runDirect(wasm, "main");
}

// ---------------------------------------------------------------------------
// 1. Map builtins: map_delete & map_values
// ---------------------------------------------------------------------------

describe("map_delete & map_values builtins", () => {
    it("deletes keys purely without mutating prior map handles and exposes values via map_values", async () => {
        const res = await runMain([
            letBind("m0", call("map_new"), T_INT),
            letBind("m1", call("map_set", [ident("m0"), lit("starter"), lit(2900)]), T_INT),
            letBind("m2", call("map_set", [ident("m1"), lit("pro"), lit(9900)]), T_INT),
            letBind("m3", call("map_set", [ident("m2"), lit("legacy"), lit(500)]), T_INT),
            // Delete existing key and missing key
            letBind("m4", call("map_delete", [ident("m3"), lit("legacy")]), T_INT),
            letBind("m5", call("map_delete", [ident("m4"), lit("does_not_exist")]), T_INT),
            // Sum values in m4 via map_values + array_reduce
            letBind("vals", call("map_values", [ident("m4")]), T_ARR_INT),
            letBind(
                "total",
                call("array_reduce", [
                    ident("vals"),
                    lit(0),
                    {
                        kind: "lambda",
                        id: id("lam"),
                        params: [param("acc", T_INT), param("v", T_INT)],
                        body: [binop("+", ident("acc"), ident("v"))],
                    },
                ]),
                T_INT,
            ),
            // Print verification summary: m3 still has legacy (immutability!), m4 does not
            call("print", [
                {
                    kind: "string_interp",
                    id: id("si"),
                    parts: [
                        lit("m3_size="),
                        call("intToString", [call("map_size", [ident("m3")])]),
                        lit(",m3_legacy="),
                        call("intToString", [call("map_get", [ident("m3"), lit("legacy"), lit(-1)])]),
                        lit(",m4_size="),
                        call("intToString", [call("map_size", [ident("m4")])]),
                        lit(",m4_has_legacy="),
                        call("boolToString", [call("map_has", [ident("m4"), lit("legacy")])]),
                        lit(",m5_size="),
                        call("intToString", [call("map_size", [ident("m5")])]),
                        lit(",vals_len="),
                        call("intToString", [call("array_length", [ident("vals")])]),
                    ],
                },
            ]),
            ident("total"),
        ], ["io"]);

        expect(res.exitCode).toBe(0);
        expect(res.output).toBe("m3_size=3,m3_legacy=500,m4_size=2,m4_has_legacy=false,m5_size=2,vals_len=2");
        expect(res.returnValue).toBe(12800);
    });

    it("supports polymorphic Array<String> values via map_values", async () => {
        const res = await runMain([
            letBind("m0", call("map_new"), T_INT),
            letBind("m1", call("map_set", [ident("m0"), lit("a"), lit("alpha")]), T_INT),
            letBind("m2", call("map_set", [ident("m1"), lit("b"), lit("beta")]), T_INT),
            letBind("vals", call("map_values", [ident("m2")]), T_ARR_STR),
            call("print", [
                call("string_concat", [
                    call("array_get", [ident("vals"), lit(0)]),
                    call("string_concat", [lit(":"), call("array_get", [ident("vals"), lit(1)])]),
                ]),
            ]),
            call("array_length", [ident("vals")]),
        ], ["io"]);

        expect(res.exitCode).toBe(0);
        expect(res.output).toBe("alpha:beta");
        expect(res.returnValue).toBe(2);
    });

    it("handles deep branching (>64 updates and deletes) purely in zero-import WASM without mutating prior map handles", async () => {
        // Test deep persistent branching (80 inserts, 70 deletes, ping-pong reads of earlier snapshot
        // handles, plus invalid/0 handles) through the WASM-native persistent Map implementation.
        const mod = {
            kind: "module",
            id: "mod-map-deep",
            name: "map_deep",
            imports: [],
            definitions: [
                {
                    kind: "fn",
                    id: "fn-insert",
                    name: "insert_n",
                    params: [
                        { kind: "param", id: "p-m", name: "m", type: T_INT },
                        { kind: "param", id: "p-i", name: "i", type: T_INT },
                        { kind: "param", id: "p-n", name: "n", type: T_INT },
                    ],
                    effects: ["pure"],
                    returnType: T_INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: "if-ins",
                            condition: binop(">=", ident("i"), ident("n")),
                            then: [ident("m")],
                            else: [
                                call("insert_n", [
                                    call("map_set", [
                                        ident("m"),
                                        call("string_concat", [lit("k"), call("intToString", [ident("i")])]),
                                        binop("*", ident("i"), lit(10)),
                                    ]),
                                    binop("+", ident("i"), lit(1)),
                                    ident("n"),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-delete",
                    name: "delete_n",
                    params: [
                        { kind: "param", id: "p-dm", name: "m", type: T_INT },
                        { kind: "param", id: "p-di", name: "i", type: T_INT },
                        { kind: "param", id: "p-dn", name: "n", type: T_INT },
                    ],
                    effects: ["pure"],
                    returnType: T_INT,
                    contracts: [],
                    body: [
                        {
                            kind: "if",
                            id: "if-del",
                            condition: binop(">=", ident("i"), ident("n")),
                            then: [ident("m")],
                            else: [
                                call("delete_n", [
                                    call("map_delete", [
                                        ident("m"),
                                        call("string_concat", [lit("k"), call("intToString", [ident("i")])]),
                                    ]),
                                    binop("+", ident("i"), lit(1)),
                                    ident("n"),
                                ]),
                            ],
                        },
                    ],
                },
                {
                    kind: "fn",
                    id: "fn-main",
                    name: "main",
                    params: [],
                    effects: ["io"],
                    returnType: T_INT,
                    contracts: [],
                    body: [
                        letBind("empty", call("map_new", []), T_INT),
                        letBind("delEmpty", call("map_delete", [ident("empty"), lit("x")]), T_INT),
                        letBind("m40", call("insert_n", [ident("empty"), lit(0), lit(40)]), T_INT),
                        letBind("m80", call("insert_n", [ident("m40"), lit(40), lit(80)]), T_INT),
                        letBind("pruned", call("delete_n", [ident("m80"), lit(0), lit(70)]), T_INT),
                        letBind("vals", call("map_values", [ident("pruned")]), T_ARR_INT),
                        call("print", [call("intToString", [call("map_size", [ident("delEmpty")])])]),
                        call("print", [lit(",")]),
                        call("print", [call("intToString", [call("map_size", [ident("m40")])])]),
                        call("print", [lit(",")]),
                        call("print", [call("intToString", [call("map_get", [ident("m40"), lit("k39"), lit(-1)])])]),
                        call("print", [lit(",")]),
                        call("print", [call("intToString", [call("map_get", [ident("m40"), lit("k40"), lit(-1)])])]),
                        call("print", [lit(",")]),
                        call("print", [call("intToString", [call("map_size", [ident("pruned")])])]),
                        call("print", [lit(",")]),
                        call("print", [call("intToString", [call("map_get", [ident("pruned"), lit("k0"), lit(-1)])])]),
                        call("print", [lit(",")]),
                        call("print", [call("intToString", [call("map_get", [ident("pruned"), lit("k75"), lit(-1)])])]),
                        call("print", [lit(",")]),
                        call("print", [call("intToString", [call("array_length", [ident("vals")])])]),
                        lit(0),
                    ],
                },
            ],
        };
        const ck = await check(mod);
        expect(ck.ok).toBe(true);
        const comp = compile(ck.module!, { typeInfo: ck.typeInfo });
        expect(comp.ok).toBe(true);
        if (!comp.ok) return;
        const res = await runDirect(comp.wasm);
        expect(res.exitCode).toBe(0);
        expect(res.output).toBe("0,40,390,-1,10,-1,750,10");
    });
});

// ---------------------------------------------------------------------------
// 2. JSON keys builtin: json_keys
// ---------------------------------------------------------------------------

describe("json_keys builtin", () => {
    it("returns object keys and returns empty array for non-objects and empty objects", async () => {
        const res = await runMain([
            letBind(
                "parsed",
                call("json_parse", [lit('{"pro":1,"team":2,"empty":{},"arr":[1,2],"num":42,"nil":null}')]),
                T_RES_INT_STR,
            ),
            letBind("root", call("unwrapOkOr", [ident("parsed"), lit(-1)]), T_INT),
            letBind("rootKeys", call("json_keys", [ident("root")]), T_ARR_STR),
            letBind("emptyKeys", call("json_keys", [call("json_field", [ident("root"), lit("empty")])]), T_ARR_STR),
            letBind("arrKeys", call("json_keys", [call("json_field", [ident("root"), lit("arr")])]), T_ARR_STR),
            letBind("numKeys", call("json_keys", [call("json_field", [ident("root"), lit("num")])]), T_ARR_STR),
            letBind("nilKeys", call("json_keys", [call("json_field", [ident("root"), lit("nil")])]), T_ARR_STR),
            letBind("badKeys", call("json_keys", [lit(-1)]), T_ARR_STR),
            call("print", [
                {
                    kind: "string_interp",
                    id: id("si"),
                    parts: [
                        call("array_get", [ident("rootKeys"), lit(0)]),
                        lit(","),
                        call("array_get", [ident("rootKeys"), lit(1)]),
                        lit("|nonobj="),
                        call("intToString", [
                            binop(
                                "+",
                                call("array_length", [ident("emptyKeys")]),
                                binop(
                                    "+",
                                    call("array_length", [ident("arrKeys")]),
                                    binop(
                                        "+",
                                        call("array_length", [ident("numKeys")]),
                                        binop(
                                            "+",
                                            call("array_length", [ident("nilKeys")]),
                                            call("array_length", [ident("badKeys")]),
                                        ),
                                    ),
                                ),
                            ),
                        ]),
                    ],
                },
            ]),
            call("array_length", [ident("rootKeys")]),
        ], ["io"]);

        expect(res.exitCode).toBe(0);
        expect(res.output).toBe("pro,team|nonobj=0");
        expect(res.returnValue).toBe(6);
    });
});

// ---------------------------------------------------------------------------
// 3. Pure DateTime bucketing & formatting builtins
// ---------------------------------------------------------------------------

describe("datetime_week_start, datetime_utc_date, datetime_format_short", () => {
    it("computes ISO week Monday UTC across Fri, Mon, Sun, cross-year, leap-year, and pre-epoch", async () => {
        const fri = Date.UTC(2026, 11, 25, 18, 36, 51, 123); // 2026-12-25 (Fri) -> Mon 2026-12-21
        const mon = Date.UTC(2026, 11, 21, 0, 0, 0, 0);      // 2026-12-21 (Mon) -> Mon 2026-12-21
        const sun = Date.UTC(2026, 11, 27, 23, 59, 59, 999); // 2026-12-27 (Sun) -> Mon 2026-12-21
        const newYear = Date.UTC(2025, 0, 1, 12, 0, 0);      // 2025-01-01 (Wed) -> Mon 2024-12-30
        const leapFri = Date.UTC(2024, 2, 1, 8, 0, 0);       // 2024-03-01 (Fri) -> Mon 2024-02-26
        const jan5 = Date.UTC(2025, 0, 5, 23, 59, 59);       // 2025-01-05 (Sun) -> "2025-01-05" / "Jan 5"

        const res = await runMain([
            letBind("wFri", call("datetime_week_start", [lit64(fri)]), T_INT64),
            letBind("wMon", call("datetime_week_start", [lit64(mon)]), T_INT64),
            letBind("wSun", call("datetime_week_start", [lit64(sun)]), T_INT64),
            letBind("wNY", call("datetime_week_start", [lit64(newYear)]), T_INT64),
            letBind("wLeap", call("datetime_week_start", [lit64(leapFri)]), T_INT64),
            letBind("wEpoch", call("datetime_week_start", [lit64(0)]), T_INT64),
            call("print", [
                {
                    kind: "string_interp",
                    id: id("si"),
                    parts: [
                        call("datetime_utc_date", [ident("wFri")]),
                        lit("|"),
                        call("boolToString", [binop("==", ident("wFri"), ident("wMon"))]),
                        lit("|"),
                        call("boolToString", [binop("==", ident("wFri"), ident("wSun"))]),
                        lit("|"),
                        call("datetime_utc_date", [ident("wNY")]),
                        lit("|"),
                        call("datetime_utc_date", [ident("wLeap")]),
                        lit("|"),
                        call("datetime_utc_date", [ident("wEpoch")]),
                        lit("|"),
                        call("datetime_utc_date", [lit64(jan5)]),
                        lit("|"),
                        call("datetime_format_short", [lit64(fri)]),
                        lit("|"),
                        call("datetime_format_short", [lit64(jan5)]),
                    ],
                },
            ]),
            lit(0),
        ], ["io"]);

        expect(res.exitCode).toBe(0);
        expect(res.output).toBe(
            "2026-12-21|true|true|2024-12-30|2024-02-26|1969-12-29|2025-01-05|Dec 25|Jan 5",
        );
    });
});

// ---------------------------------------------------------------------------
// 4. Pure format_currency builtin
// ---------------------------------------------------------------------------

describe("format_currency builtin", () => {
    it("formats positive, negative, zero, sub-dollar, multi-million, and 64-bit cents accurately", async () => {
        const res = await runMain([
            call("print", [
                {
                    kind: "string_interp",
                    id: id("si"),
                    parts: [
                        call("format_currency", [lit64(123456), lit("$")]),
                        lit("|"),
                        call("format_currency", [lit64(-500), lit("$")]),
                        lit("|"),
                        call("format_currency", [lit64(0), lit("$")]),
                        lit("|"),
                        call("format_currency", [lit64(100000000), lit("€")]),
                        lit("|"),
                        call("format_currency", [lit64(-5), lit("$")]),
                        lit("|"),
                        call("format_currency", [lit64(5), lit("$")]),
                        lit("|"),
                        // 64-bit amount > 2^32 cents (~$50,000,000.00 = 5_000_000_000 cents)
                        call("format_currency", [
                            binop("*", lit64(5000000), lit64(1000)),
                            lit("$"),
                        ]),
                    ],
                },
            ]),
            lit(0),
        ], ["io"]);

        expect(res.exitCode).toBe(0);
        expect(res.output).toBe(
            "$1,234.56|-$5.00|$0.00|€1,000,000.00|-$0.05|$0.05|$50,000,000.00",
        );
    });
});

// ---------------------------------------------------------------------------
// 5. E2E Pure Edict Mini Stripe Weekly-MRR & Plan-Grouping Aggregation Program
// ---------------------------------------------------------------------------

describe("E2E Stripe Weekly-MRR & Plan-Grouping Aggregation in pure Edict", () => {
    it("aggregates weekly revenue, groups by plan, drops voided plans via map_delete, sums MRR via map_values, and formats currency", async () => {
        const stripePayload = JSON.stringify({
            invoices: [
                // Week of Dec 14, 2026 (Mon 2026-12-14)
                { plan: "pro", amount_cents: 4900, created: Math.floor(Date.UTC(2026, 11, 15, 10, 0, 0) / 1000) },
                { plan: "team", amount_cents: 19900, created: Math.floor(Date.UTC(2026, 11, 18, 16, 30, 0) / 1000) },
                // Week of Dec 21, 2026 (Mon 2026-12-21)
                { plan: "pro", amount_cents: 4900, created: Math.floor(Date.UTC(2026, 11, 21, 9, 0, 0) / 1000) },
                { plan: "enterprise", amount_cents: 99900, created: Math.floor(Date.UTC(2026, 11, 25, 18, 0, 0) / 1000) },
                // Internal test plan to be excluded via map_delete
                { plan: "internal_test", amount_cents: 50000, created: Math.floor(Date.UTC(2026, 11, 26, 12, 0, 0) / 1000) },
            ],
            meta: { currency: "$", period: "2026-Q4" },
        });

        // Pure recursive fold over invoices building (weekMap, planMap)
        const aggregateWeeksFn = fnDef(
            "aggregateWeeks",
            [param("arrHandle", T_INT), param("idx", T_INT), param("len", T_INT), param("weekMap", T_INT)],
            ["pure"],
            T_INT,
            [
                ifExpr(
                    binop(">=", ident("idx"), ident("len")),
                    [ident("weekMap")],
                    [
                        letBind("inv", call("json_at", [ident("arrHandle"), ident("idx")]), T_INT),
                        letBind("plan", call("json_field_str", [ident("inv"), lit("plan")]), T_STR),
                        letBind("amt", call("json_int", [call("json_field", [ident("inv"), lit("amount_cents")])]), T_INT),
                        letBind("sec", call("json_int", [call("json_field", [ident("inv"), lit("created")])]), T_INT),
                        letBind("ms", binop("*", call("intToInt64", [ident("sec")]), lit64(1000)), T_INT64),
                        letBind("wkMs", call("datetime_week_start", [ident("ms")]), T_INT64),
                        letBind("wkKey", call("datetime_utc_date", [ident("wkMs")]), T_STR),
                        letBind(
                            "nextMap",
                            ifExpr(
                                binop("==", ident("plan"), lit("internal_test")),
                                [ident("weekMap")],
                                [
                                    call("map_set", [
                                        ident("weekMap"),
                                        ident("wkKey"),
                                        binop("+", call("map_get", [ident("weekMap"), ident("wkKey"), lit(0)]), ident("amt")),
                                    ]),
                                ],
                            ),
                            T_INT,
                        ),
                        call("aggregateWeeks", [ident("arrHandle"), binop("+", ident("idx"), lit(1)), ident("len"), ident("nextMap")]),
                    ],
                ),
            ],
        );

        const aggregatePlansFn = fnDef(
            "aggregatePlans",
            [param("arrHandle", T_INT), param("idx", T_INT), param("len", T_INT), param("planMap", T_INT)],
            ["pure"],
            T_INT,
            [
                ifExpr(
                    binop(">=", ident("idx"), ident("len")),
                    [ident("planMap")],
                    [
                        letBind("inv", call("json_at", [ident("arrHandle"), ident("idx")]), T_INT),
                        letBind("plan", call("json_field_str", [ident("inv"), lit("plan")]), T_STR),
                        letBind("amt", call("json_int", [call("json_field", [ident("inv"), lit("amount_cents")])]), T_INT),
                        letBind(
                            "nextMap",
                            call("map_set", [
                                ident("planMap"),
                                ident("plan"),
                                binop("+", call("map_get", [ident("planMap"), ident("plan"), lit(0)]), ident("amt")),
                            ]),
                            T_INT,
                        ),
                        call("aggregatePlans", [ident("arrHandle"), binop("+", ident("idx"), lit(1)), ident("len"), ident("nextMap")]),
                    ],
                ),
            ],
        );

        // Pure summary generator — zero IO effects!
        const summarizeStripeFn = fnDef(
            "summarizeStripe",
            [param("payload", T_STR)],
            ["pure"],
            T_STR,
            [
                letBind("parsed", call("json_parse", [ident("payload")]), T_RES_INT_STR),
                letBind("root", call("unwrapOkOr", [ident("parsed"), lit(-1)]), T_INT),
                letBind("invoices", call("json_field", [ident("root"), lit("invoices")]), T_INT),
                letBind("meta", call("json_field", [ident("root"), lit("meta")]), T_INT),
                letBind("metaKeys", call("json_keys", [ident("meta")]), T_ARR_STR),
                letBind("sym", call("json_field_str", [ident("meta"), lit("currency")]), T_STR),
                letBind("count", call("json_len", [ident("invoices")]), T_INT),
                letBind("weekMap", call("aggregateWeeks", [ident("invoices"), lit(0), ident("count"), call("map_new")]), T_INT),
                letBind("rawPlans", call("aggregatePlans", [ident("invoices"), lit(0), ident("count"), call("map_new")]), T_INT),
                // Remove internal_test plan purely via map_delete
                letBind("cleanPlans", call("map_delete", [ident("rawPlans"), lit("internal_test")]), T_INT),
                // Compute total MRR by summing cleanPlans values via map_values + array_reduce
                letBind("planVals", call("map_values", [ident("cleanPlans")]), T_ARR_INT),
                letBind(
                    "totalMrrCents",
                    call("array_reduce", [
                        ident("planVals"),
                        lit(0),
                        {
                            kind: "lambda",
                            id: id("lam"),
                            params: [param("acc", T_INT), param("v", T_INT)],
                            body: [binop("+", ident("acc"), ident("v"))],
                        },
                    ]),
                    T_INT,
                ),
                letBind("wk1Cents", call("map_get", [ident("weekMap"), lit("2026-12-14"), lit(0)]), T_INT),
                letBind("wk2Cents", call("map_get", [ident("weekMap"), lit("2026-12-21"), lit(0)]), T_INT),
                letBind("proCents", call("map_get", [ident("cleanPlans"), lit("pro"), lit(0)]), T_INT),
                letBind("wk1Label", call("datetime_format_short", [lit64(Date.UTC(2026, 11, 14))]), T_STR),
                letBind("wk2Label", call("datetime_format_short", [lit64(Date.UTC(2026, 11, 21))]), T_STR),
                {
                    kind: "string_interp",
                    id: id("si"),
                    parts: [
                        lit("metaKeys="),
                        call("intToString", [call("array_length", [ident("metaKeys")])]),
                        lit(" plans="),
                        call("intToString", [call("map_size", [ident("cleanPlans")])]),
                        lit(" (raw="),
                        call("intToString", [call("map_size", [ident("rawPlans")])]),
                        lit(") "),
                        ident("wk1Label"),
                        lit("="),
                        call("format_currency", [call("intToInt64", [ident("wk1Cents")]), ident("sym")]),
                        lit(" "),
                        ident("wk2Label"),
                        lit("="),
                        call("format_currency", [call("intToInt64", [ident("wk2Cents")]), ident("sym")]),
                        lit(" pro="),
                        call("format_currency", [call("intToInt64", [ident("proCents")]), ident("sym")]),
                        lit(" total="),
                        call("format_currency", [call("intToInt64", [ident("totalMrrCents")]), ident("sym")]),
                    ],
                },
            ],
        );

        const res = await runMain(
            [
                call("print", [call("summarizeStripe", [lit(stripePayload)])]),
                lit(0),
            ],
            ["io"],
            [aggregateWeeksFn, aggregatePlansFn, summarizeStripeFn],
        );

        expect(res.exitCode).toBe(0);
        // Dec 14 week: $49 + $199 = $248.00
        // Dec 21 week: $49 + $999 = $1,048.00 (internal_test excluded)
        // pro plan: $49 + $49 = $98.00
        // total clean plans: $49 + $199 + $49 + $999 = $1,296.00
        expect(res.output).toBe(
            "metaKeys=2 plans=3 (raw=4) Dec 14=$248.00 Dec 21=$1,048.00 pro=$98.00 total=$1,296.00",
        );
    });
});

// ---------------------------------------------------------------------------
// 6. Regressions: BUG-2 (PRELOADED_AST_SENTINEL), BUG-7 (Worker shims), Q12 (bytes_get cache)
// ---------------------------------------------------------------------------

describe("BUG-2, BUG-7, and Q12 regression guards", () => {
    it("BUG-2: jsonParse and jsonStringify do not hijack PRELOADED_AST_SENTINEL when preloadedAst is set", async () => {
        const mod = new Module();
        mod.setMemory(1, 4, "memory", []);
        mod.addGlobal("__heap_ptr", i32, true, mod.i32.const(64));
        mod.addFunction("__get_heap_ptr", 0x40, i32, [], mod.global.get("__heap_ptr", i32));
        mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
        mod.addFunction("__set_heap_ptr", createType([i32]), 0x40, [], mod.global.set("__heap_ptr", mod.local.get(0, i32)));
        mod.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");

        const state: RuntimeState = {
            outputParts: [],
            instance: null,
            preloadedAst: { kind: "module", name: "secret" },
        };
        const host = createHostImports(state).host as Record<string, (...args: number[]) => number>;
        const { instance } = await WebAssembly.instantiate(mod.emitBinary());
        state.instance = instance;

        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const sentinelPtr = writeStringResult(state, PRELOADED_AST_SENTINEL, enc);

        // jsonParse on sentinel MUST return Err (not Ok(handle=0) corrupting string pointer!)
        const parseResPtr = host.jsonParse!(sentinelPtr);
        expect(host.isErr!(parseResPtr)).toBe(1);
        const errMsg = readString(state, host.unwrapErr!(parseResPtr), dec);
        expect(errMsg.length).toBeGreaterThan(0);

        // jsonStringify on sentinel MUST return a valid String pointer (not a Result struct pointer!)
        const strPtr = host.jsonStringify!(sentinelPtr);
        expect(readString(state, strPtr, dec)).toBe(PRELOADED_AST_SENTINEL);

        // Meanwhile json_parse MUST still use preloadedAst
        const handleResPtr = host.json_parse!(sentinelPtr);
        expect(host.isOk!(handleResPtr)).toBe(1);
        const handle = host.unwrapOk!(handleResPtr);
        expect(readString(state, host.json_field_str!(handle, writeStringResult(state, "name", enc)), dec)).toBe("secret");
    });

    it("BUG-7 + Q13: generated Cloudflare Worker executes jsonParse, regexMatch, regexReplace, httpGet, and new aggregation builtins cleanly", async () => {
        const wasm = await compileModule([
            fnDef("main", [], ["io"], T_INT, [
                letBind("jpOk", call("jsonParse", [lit('{"a":1}')]), T_RES_STR_STR),
                letBind("jpErr", call("jsonParse", [lit("{bad")]), T_RES_STR_STR),
                letBind("noMatch", call("regexMatch", [lit("[0-9]+"), lit("abc")]), T_STR),
                letBind("replaced", call("regexReplace", [lit("foo-123-bar"), lit("[0-9]+"), lit("X")]), T_STR),
                letBind("httpRes", call("httpGet", [lit("https://example.com")]), T_RES_STR_STR),
                letBind("m0", call("map_set", [call("map_set", [call("map_new"), lit("a"), lit(10)]), lit("b"), lit(20)]), T_INT),
                letBind("m1", call("map_delete", [ident("m0"), lit("a")]), T_INT),
                letBind("vals", call("map_values", [ident("m1")]), T_ARR_INT),
                letBind("wk", call("datetime_utc_date", [call("datetime_week_start", [lit64(Date.UTC(2026, 11, 25))])]), T_STR),
                letBind("short", call("datetime_format_short", [lit64(Date.UTC(2026, 11, 25))]), T_STR),
                letBind("amt", call("format_currency", [lit64(123456), lit("$")]), T_STR),
                call("print", [
                    {
                        kind: "string_interp",
                        id: id("si"),
                        parts: [
                            call("boolToString", [call("isOk", [ident("jpOk")])]),
                            lit("|"),
                            call("boolToString", [call("isErr", [ident("jpErr")])]),
                            lit("|len="),
                            call("intToString", [call("string_length", [ident("noMatch")])]),
                            lit("|"),
                            ident("replaced"),
                            lit("|"),
                            call("unwrapErrOr", [ident("httpRes"), lit("")]),
                            lit("|val="),
                            call("intToString", [call("array_get", [ident("vals"), lit(0)])]),
                            lit("|"),
                            ident("wk"),
                            lit("|"),
                            ident("short"),
                            lit("|"),
                            ident("amt"),
                        ],
                    },
                ]),
                lit(0),
            ]),
        ]);

        const scaffold = generateWorkerScaffold(wasm, { name: "bug7-test" });
        expect(scaffold.ok).toBe(true);
        if (!scaffold.ok) return;

        const workerSrc = scaffold.bundle.files.find(f => f.path === "worker.js")!.content as string;
        // Verify Q13 cleanup: httpGet/httpPost/httpPut/httpDelete/readFile/writeFile use writeResult
        expect(workerSrc).toContain('writeResult(wasmExports, 1, writeString(wasmExports, "fetch_not_available_sync"))');
        expect(workerSrc).toContain('writeResult(wasmExports, 1, writeString(wasmExports, "kv_not_available_sync"))');

        // Instantiate and execute the generated Worker fetch handler directly!
        const runnableSrc = workerSrc
            .replace("import wasmModule from './program.wasm';", "")
            .replace("export default {", "return {");
        const workerModule = new WebAssembly.Module(wasm);
        const factory = new Function("wasmModule", runnableSrc);
        const worker = factory(workerModule) as {
            fetch(req: Request, env: Record<string, string>): Promise<Response>;
        };

        const response = await worker.fetch(new Request("https://test.workers.dev/"), {});
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toBe(
            "true|true|len=0|foo-X-bar|fetch_not_available_sync|val=20|2026-12-21|Dec 25|$1,234.56",
        );
    });

    it("Q12: bytes_get caches flattened rope so repeated lookups over 5,000 bytes are O(1) and preserve immutability", async () => {
        const mod = new Module();
        mod.setMemory(1, 4, "memory", []);
        mod.addGlobal("__heap_ptr", i32, true, mod.i32.const(64));
        mod.addFunction("__get_heap_ptr", 0x40, i32, [], mod.global.get("__heap_ptr", i32));
        mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");
        mod.addFunction("__set_heap_ptr", createType([i32]), 0x40, [], mod.global.set("__heap_ptr", mod.local.get(0, i32)));
        mod.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");

        const state: RuntimeState = { outputParts: [], instance: null };
        const host = createHostImports(state).host as Record<string, (...args: number[]) => number>;
        const { instance } = await WebAssembly.instantiate(mod.emitBinary());
        state.instance = instance;

        const N = 5000;
        let h = host.bytes_new!();
        let midHandle = h;
        for (let i = 0; i < N; i++) {
            h = host.bytes_push!(h, i & 0xFF);
            if (i === 999) midHandle = h;
        }
        // First read flattens & caches; subsequent 5,000 reads hit cached flat Uint8Array in O(1)
        const start = performance.now();
        for (let i = 0; i < N; i++) {
            expect(host.bytes_get!(h, i)).toBe(i & 0xFF);
        }
        const elapsedMs = performance.now() - start;
        expect(elapsedMs).toBeLessThan(200);

        // Earlier rope handle still has exact length & contents
        expect(host.bytes_len!(midHandle)).toBe(1000);
        expect(host.bytes_get!(midHandle, 999)).toBe(999 & 0xFF);
        expect(host.bytes_get!(midHandle, 1000)).toBe(-1);
    });
});

// =============================================================================
// Timezone-Aware DateTime Formatting (`datetime_format_tz`) Tests
// =============================================================================

import { describe, it, expect } from "vitest";
import { check } from "../../src/check.js";
import { compile } from "../../src/codegen/codegen.js";
import { runDirect } from "../../src/codegen/runner.js";

async function runFormatTz(epochMs: number, timeZone: string, fmt: string): Promise<string> {
    const ast = {
        kind: "module",
        name: "datetime_tz_test",
        imports: [],
        definitions: [
            {
                kind: "fn",
                name: "formatPure",
                params: [
                    { kind: "param", name: "ts", type: { kind: "basic", name: "Int64" } },
                    { kind: "param", name: "tz", type: { kind: "basic", name: "String" } },
                    { kind: "param", name: "fmt", type: { kind: "basic", name: "String" } },
                ],
                effects: ["pure"],
                returnType: { kind: "basic", name: "String" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "datetime_format_tz" },
                        args: [
                            { kind: "ident", name: "ts" },
                            { kind: "ident", name: "tz" },
                            { kind: "ident", name: "fmt" },
                        ],
                    },
                ],
            },
            {
                kind: "fn",
                name: "main",
                params: [],
                effects: ["io"],
                returnType: { kind: "basic", name: "Int" },
                contracts: [],
                body: [
                    {
                        kind: "call",
                        fn: { kind: "ident", name: "print" },
                        args: [
                            {
                                kind: "call",
                                fn: { kind: "ident", name: "formatPure" },
                                args: [
                                    { kind: "literal", value: String(epochMs), type: { kind: "basic", name: "Int64" } },
                                    { kind: "literal", value: timeZone },
                                    { kind: "literal", value: fmt },
                                ],
                            },
                        ],
                    },
                    { kind: "literal", value: 0 },
                ],
            },
        ],
    };

    const checked = await check(ast);
    expect(checked.errors).toEqual([]);
    expect(checked.ok).toBe(true);

    const compiled = compile(checked.module!, {
        backend: "typescript",
        typeInfo: checked.typeInfo,
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) throw new Error("compile failed");

    const ran = await runDirect(compiled.wasm);
    expect(ran.exitCode).toBe(0);
    return ran.output;
}

describe("datetime_format_tz builtin", () => {
    it("formats UTC timestamps with YYYY, MM, DD, HH, mm, ss, MMM including midnight 00", async () => {
        const ts = Date.UTC(2026, 0, 15, 0, 5, 9); // 2026-01-15T00:05:09Z
        expect(await runFormatTz(ts, "UTC", "YYYY-MM-DD HH:mm:ss")).toBe("2026-01-15 00:05:09");
        expect(await runFormatTz(ts, "UTC", "MMM DD, YYYY (MM) HH:mm")).toBe("Jan 15, 2026 (01) 00:05");
    });

    it("handles Europe/Berlin winter (CET +1) and summer DST (CEST +2)", async () => {
        const winterTs = Date.UTC(2026, 0, 15, 23, 30, 45); // 2026-01-15T23:30:45Z -> 2026-01-16 00:30:45 CET
        expect(await runFormatTz(winterTs, "Europe/Berlin", "YYYY-MM-DD HH:mm:ss")).toBe("2026-01-16 00:30:45");

        const summerTs = Date.UTC(2026, 6, 15, 14, 30, 45); // 2026-07-15T14:30:45Z -> 2026-07-15 16:30:45 CEST
        expect(await runFormatTz(summerTs, "Europe/Berlin", "MMM DD, YYYY HH:mm:ss")).toBe("Jul 15, 2026 16:30:45");
    });

    it("handles negative-offset day rollover (America/New_York) and positive offset (Asia/Tokyo)", async () => {
        const ts = Date.UTC(2026, 0, 15, 2, 15, 0); // 2026-01-15T02:15:00Z
        expect(await runFormatTz(ts, "America/New_York", "YYYY-MM-DD HH:mm")).toBe("2026-01-14 21:15");
        expect(await runFormatTz(ts, "Asia/Tokyo", "YYYY-MM-DD HH:mm")).toBe("2026-01-15 11:15");
    });

    it("falls back to UTC when timeZone is unrecognized or empty", async () => {
        const ts = Date.UTC(2026, 11, 25, 18, 45, 30); // 2026-12-25T18:45:30Z
        expect(await runFormatTz(ts, "Mars/Olympus_Mons", "YYYY-MM-DD HH:mm:ss")).toBe("2026-12-25 18:45:30");
        expect(await runFormatTz(ts, "", "MMM DD YYYY HH:mm")).toBe("Dec 25 2026 18:45");
    });
});

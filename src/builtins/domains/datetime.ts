// =============================================================================
// DateTime domain — now, formatDate, parseDate, diffMs, and UTC bucketing
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { INT64_TYPE, STRING_TYPE } from "../../ast/type-constants.js";
import { readString, writeStringResult, formatDateString, type HostContext } from "../host-helpers.js";

const WEEK_MS = 604_800_000n;
// 1970-01-01T00:00:00.000Z was a Thursday (3 days after Monday 1969-12-29T00:00:00.000Z).
const EPOCH_MONDAY_OFFSET_MS = 259_200_000n;
const SHORT_MONTHS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

function utcWeekStartMs(epochMs: bigint): bigint {
    const shifted = epochMs + EPOCH_MONDAY_OFFSET_MS;
    const rem = ((shifted % WEEK_MS) + WEEK_MS) % WEEK_MS;
    return epochMs - rem;
}

function formatUtcDate(epochMs: bigint): string {
    const d = new Date(Number(epochMs));
    if (Number.isNaN(d.getTime())) return "";
    const year = d.getUTCFullYear();
    const y = year < 0
        ? "-" + String(-year).padStart(4, "0")
        : String(year).padStart(4, "0");
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function formatUtcShortDate(epochMs: bigint): string {
    const d = new Date(Number(epochMs));
    if (Number.isNaN(d.getTime())) return "";
    return `${SHORT_MONTHS[d.getUTCMonth()]!} ${d.getUTCDate()}`;
}

export const DATETIME_BUILTINS: BuiltinDef[] = [
    {
        name: "now",
        type: { kind: "fn_type", params: [], effects: ["reads"], returnType: INT64_TYPE },
        nondeterministic: true,
        provenance: "io:clock",
        impl: { kind: "host", factory: () => (): bigint => BigInt(Date.now()) },
    },
    {
        name: "formatDate",
        type: { kind: "fn_type", params: [INT64_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (timestamp: bigint, fmtPtr: number): number => {
                const fmt = readString(ctx.state, fmtPtr, ctx.decoder);
                const date = new Date(Number(timestamp));
                return writeStringResult(ctx.state, formatDateString(date, fmt), ctx.encoder);
            },
        },
    },
    {
        name: "parseDate",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["fails"], returnType: INT64_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (strPtr: number, _fmtPtr: number): bigint => {
                const str = readString(ctx.state, strPtr, ctx.decoder);
                const ms = Date.parse(str);
                if (isNaN(ms)) {
                    throw new Error(`parseDate: invalid date string "${str}"`);
                }
                return BigInt(ms);
            },
        },
    },
    {
        name: "diffMs",
        type: { kind: "fn_type", params: [INT64_TYPE, INT64_TYPE], effects: ["pure"], returnType: INT64_TYPE },
        impl: { kind: "host", factory: () => (a: bigint, b: bigint): bigint => a - b },
    },
    {
        name: "datetime_week_start",
        type: { kind: "fn_type", params: [INT64_TYPE], effects: ["pure"], returnType: INT64_TYPE },
        impl: { kind: "host", factory: () => (epochMs: bigint): bigint => utcWeekStartMs(epochMs) },
    },
    {
        name: "datetime_utc_date",
        type: { kind: "fn_type", params: [INT64_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (epochMs: bigint): number =>
                writeStringResult(ctx.state, formatUtcDate(epochMs), ctx.encoder),
        },
    },
    {
        name: "datetime_format_short",
        type: { kind: "fn_type", params: [INT64_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: {
            kind: "host",
            factory: (ctx: HostContext) => (epochMs: bigint): number =>
                writeStringResult(ctx.state, formatUtcShortDate(epochMs), ctx.encoder),
        },
    },
];

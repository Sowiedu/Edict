// =============================================================================
// Compiled programs return what they returned when 2.3.0 compiled them
// =============================================================================
// stage2-type-parity.test.ts compares types. This test compares behavior: it compiles every
// example and corpus module with the current compiler, runs the result in V8 and in the
// interpreter, and compares both with the results recorded from the 2.3.0 compiler. It also
// asserts that `main` and `compile_checked` give the same bytes for every module both accept.
//
// Modules that 2.3.0 could not compile or run have no recorded result: only the bytes check
// covers them. Where 2.3.0's `main` rejects a module that `compile_checked` builds, the
// comparison uses `compile_checked`.
//
// A mismatch is a regression, unless 2.3.0 was wrong. In that case, add the module to
// tests/fixtures/stage2-results-allowlist.json with the reason. An allowlisted generated module
// must still return its known correct value. After a change to an example or to the generator,
// run `npx tsx scripts/pack-type-corpus.ts`.

import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { isGenerated, readBrotliJson, resultsCorpus, runModule, tryCompile, type CorpusModule, type Entry, type RecordedModule } from "../helpers/stage2-results.js";

const recorded = readBrotliJson("tests/fixtures/stage2-results-2.3.0.json.br") as RecordedModule[];
const allowlist = JSON.parse(readFileSync("tests/fixtures/stage2-results-allowlist.json", "utf8")) as Record<string, string>;

const short = (s: string): string => (s.length > 100 ? `${s.slice(0, 100)}...` : s);

/** One line per difference between the recorded results and what `built` returns. */
function differences(rec: RecordedModule, ast: CorpusModule, entry: Entry, built: Uint8Array | string): string[] {
    const truth = rec.truth === undefined ? "" : ` (2.3.0 was wrong, correct is ${short(rec.truth)})`;
    const line = (where: string, want: string, got: string): string => `${rec.name} (${entry})${where}: expected ${short(want)}, got ${short(got)}${truth}`;
    const all = Object.values(rec.results!).join(", ");
    if (typeof built === "string") return [line("", all, built)];
    const steps = Object.entries(rec.interp ?? {}).filter(([, r]) => r === "steps").map(([fn]) => fn);
    const got = runModule(built, ast, new Set(steps));
    if (!got) return [line("", all, "invalid_wasm")];
    return Object.entries(rec.results!).flatMap(([fn, want]) => {
        const wantInterp = rec.interp?.[fn] ?? want;
        return [
            ...(got.v8[fn] === want ? [] : [line(` ${fn}() in V8`, want, got.v8[fn] ?? "no such export")]),
            ...(got.interp[fn] === wantInterp ? [] : [line(` ${fn}() in the interpreter`, wantInterp, got.interp[fn] ?? "no such export")]),
        ];
    });
}

function report(what: string, lines: string[]): void {
    if (lines.length > 0) expect.fail(`${lines.length} ${what}:\n${lines.join("\n")}`);
}

describe("Stage 2 results match the 2.3.0 compiler", () => {
    const mismatches: string[] = [];
    const differentBytes: string[] = [];
    const staleAllowlist: string[] = [];
    let compared = 0;
    let sameBytes = 0;

    beforeAll(() => {
        const corpus = resultsCorpus();
        expect(recorded.map((r) => r.name), "stale fixture: run npx tsx scripts/pack-type-corpus.ts").toEqual(corpus.map((m) => m.name));
        const names = new Set(corpus.map((m) => m.name));
        staleAllowlist.push(...Object.keys(allowlist).filter((n) => !names.has(n)));
        corpus.forEach(({ name, ast }, i) => {
            const rec = recorded[i]!;
            const json = JSON.stringify(ast);
            const main = tryCompile(json, "main");
            const checked = tryCompile(json, "compile_checked");
            const same = typeof main !== "string" && typeof checked !== "string" && Buffer.from(main).equals(Buffer.from(checked));
            if (same) sameBytes++;
            else if (typeof main !== "string" && typeof checked !== "string") differentBytes.push(name);
            if (!rec.results) return;
            compared++;
            // Equal bytes give equal results, so `compile_checked` runs only when they differ.
            const diff = (r: RecordedModule): string[] => [
                ...(rec.failure ? [] : differences(r, ast, "main", main)),
                ...(same && !rec.failure ? [] : differences(r, ast, "compile_checked", checked)),
            ];
            const lines = diff(rec);
            if (!(name in allowlist)) mismatches.push(...lines);
            else if (lines.length === 0) staleAllowlist.push(name);
            else if (isGenerated(ast)) mismatches.push(...diff({ name, results: { main: rec.truth ?? rec.results.main! } }));
        });
    }, 300_000);

    it("every module that ran on 2.3.0 returns the same results in V8 and in the interpreter", () => {
        expect(compared).toBeGreaterThan(2200);
        report("results differ from 2.3.0", mismatches);
    });

    it("main and compile_checked give the same bytes for every module both accept", () => {
        expect(sameBytes).toBeGreaterThan(2000);
        report("modules compile to different bytes", differentBytes);
    });

    it("every allowlist entry names a module whose result differs from 2.3.0", () => {
        report("allowlist entries are not needed", staleAllowlist);
    });
});

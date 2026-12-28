// =============================================================================
// Compiled programs return what they returned when 2.3.0 compiled them
// =============================================================================
// stage2-type-parity.test.ts compares types. This test compares behavior: it compiles every
// example and corpus module with the current compiler, runs the result in V8 and in the
// interpreter, and compares both with the results recorded from the 2.3.0 compiler. It also
// asserts that `main` and `compile_checked` give the same bytes for every module both accept.
//
// Modules that 2.3.0 could not compile, or compiled to invalid WASM or to a generated module
// that traps, have no recorded result. One that runs now must return a value that is written down: the known correct
// value of a generated module, or `now` in tests/fixtures/stage2-review-results.json. Where
// 2.3.0's `main` rejects a module that `compile_checked` builds, the comparison uses
// `compile_checked`.
//
// Codegen asks the 2.3.0 inference first and the checker's type table only where that has no
// answer (ADR 0004). Two more assertions pin that down:
//   (a) `compile_no_types` withholds the table. For every module that 2.3.0 compiled to a valid
//       module, it must give 2.3.0's bytes. tests/fixtures/stage2-no-types-exceptions.json lists
//       the modules where a fix outside the table changes them, with the reason.
//   (b) Where the table changes the bytes of such a module, the results comparison above is
//       the check. The number of those modules is pinned: it is the risk surface of the table.
//
// The check accepts what the check of 2.3.0 accepted: no entry point answers a module with an
// error that it built on 2.3.0. There is no exception: after an error of its own, the checker
// asks the type check of 2.3.0, which the compiler carries unchanged
// (stage2-kept-check.test.ts). The programs of the seventh review (`review7/...`) are the ones
// that an earlier version rejected: recursive type aliases, and a unit value next to a value
// of no known type.
//
// Codegen loads a field of a value whose layout it does not know from offset 0. A module with
// such a read is built without the table, so its results are those of 2.3.0. The programs of
// the eighth review (`review8/...`) are that read on every path to a use, and the controls where
// the table is right.
//
// The check also accepts modules that the check of 2.3.0 rejected. Where `main` builds one of
// them now, its `main()` must return the right value. `ACCEPTED_WRONG` names the exceptions.
//
// A mismatch is a regression, unless 2.3.0 was wrong. In that case, add the module to
// tests/fixtures/stage2-results-allowlist.json with the reason. An allowlisted generated module
// must still return its known correct value. A review program that 2.3.0 got wrong is listed in
// tests/fixtures/stage2-review-results.json instead, with what 2.3.0 returned (`was`) and what
// it must return (`now`). `why` is set where `now` is not the right value either. After a change to an example or to the generator, run
// `npx tsx scripts/pack-type-corpus.ts`.

import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { isGenerated, readBrotliJson, resultsCorpus, runModule, sha256, tryCompile, type CorpusModule, type Entry, type RecordedModule } from "../helpers/stage2-results.js";

const recorded = readBrotliJson("tests/fixtures/stage2-results-2.3.0.json.br") as RecordedModule[];
const allowlist = JSON.parse(readFileSync("tests/fixtures/stage2-results-allowlist.json", "utf8")) as Record<string, string>;
const reviewed = JSON.parse(readFileSync("tests/fixtures/stage2-review-results.json", "utf8")) as Record<string, { was: string; now: string; why?: string }>;
const noTypesExceptions = JSON.parse(readFileSync("tests/fixtures/stage2-no-types-exceptions.json", "utf8")) as Record<string, string>;

/** Modules that 2.3.0 built and whose bytes the type table changes: (b) above. */
const TABLE_CHANGES_AT_MOST = 392;

/** Modules that the check of 2.3.0 rejected and that `main` builds now with a wrong value, with the reason. */
const ACCEPTED_WRONG: Record<string, string> = {
    "corpus#390": "a whole-number literal in a Float tuple slot is stored as an integer, as 2.3.0's compile() stored it; the check of 2.3.0 rejected `t.1 / 4`, not the tuple (ADR 0004)",
    "review6/c390/a_c390_shape": "the function of corpus#390 on its own",
};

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
    const noTypesDiffers: string[] = [];
    const staleExceptions: string[] = [];
    const tableChanges: string[] = [];
    const stricter: string[] = [];
    let built230 = 0;
    const unpinned: string[] = [];
    const acceptedWrong: string[] = [];
    let newlyAccepted = 0;
    let newlyValid = 0;
    let noTypesSame = 0;
    let compared = 0;
    let sameBytes = 0;

    beforeAll(() => {
        const corpus = resultsCorpus();
        expect(recorded.map((r) => r.name), "stale fixture: run npx tsx scripts/pack-type-corpus.ts").toEqual(corpus.map((m) => m.name));
        const names = new Set(corpus.map((m) => m.name));
        staleAllowlist.push(...[...Object.keys(allowlist), ...Object.keys(reviewed), ...Object.keys(ACCEPTED_WRONG)].filter((n) => !names.has(n)));
        corpus.forEach(({ name, ast }, i) => {
            const rec = recorded[i]!;
            const json = JSON.stringify(ast);
            const main = tryCompile(json, "main");
            const checked = tryCompile(json, "compile_checked");
            const same = typeof main !== "string" && typeof checked !== "string" && Buffer.from(main).equals(Buffer.from(checked));
            if (!rec.rejected?.includes("main")) built230++;
            for (const [entry, built] of [["main", main], ["compile_checked", checked]] as const) {
                if (built === "compile_error" && !rec.rejected?.includes(entry)) stricter.push(entry === "main" ? name : `${name} (compile_checked)`);
            }
            if (rec.rejected?.includes("main") && rec.results && typeof main !== "string") {
                // The check of 2.3.0 rejected the module and compile() built it. `main` builds it now.
                const got = runModule(main, ast);
                const listed = name in ACCEPTED_WRONG;
                if (got) newlyAccepted++;
                if (got && rec.truth === undefined && !listed) acceptedWrong.push(`${name}: no right value is written down`);
                if (got && rec.truth !== undefined && (got.v8.main === rec.truth && got.interp.main === rec.truth) === listed) {
                    acceptedWrong.push(listed ? `${name}: right now, remove it from ACCEPTED_WRONG` : `${name}: expected ${short(rec.truth)}, got ${short(got.v8.main ?? "no main")}`);
                }
            }
            if (same) sameBytes++;
            else if (typeof main !== "string" && typeof checked !== "string") differentBytes.push(name);
            if (rec.sha) {
                const bare = tryCompile(json, "compile_no_types");
                const equal = typeof bare !== "string" && sha256(bare) === rec.sha;
                if (equal) noTypesSame++;
                if (equal && name in noTypesExceptions) staleExceptions.push(name);
                if (!equal && !(name in noTypesExceptions)) noTypesDiffers.push(name);
                if (typeof bare === "string" || typeof checked === "string" || !Buffer.from(bare).equals(Buffer.from(checked))) tableChanges.push(name);
            }
            if (!rec.results) {
                // 2.3.0 built no valid module. One that is valid now returns its written-down value.
                const pin = reviewed[name];
                if (pin && pin.was !== rec.failure) staleAllowlist.push(name);
                const runs = typeof checked === "string" ? null : runModule(checked, ast);
                // Not a valid module yet, or a generated module that trapped on 2.3.0 and still traps.
                if (!runs || (rec.failure === "trap" && runs.v8.main === "trap")) return;
                newlyValid++;
                const want = pin?.now ?? rec.truth;
                if (want === undefined) { unpinned.push(name); return; }
                const now = { name, results: { main: want } };
                mismatches.push(...differences(now, ast, "compile_checked", checked), ...(typeof main === "string" || same ? [] : differences(now, ast, "main", main)));
                return;
            }
            compared++;
            // Equal bytes give equal results, so `compile_checked` runs only when they differ.
            const diff = (r: RecordedModule): string[] => [
                ...(rec.failure ? [] : differences(r, ast, "main", main)),
                ...(same && !rec.failure ? [] : differences(r, ast, "compile_checked", checked)),
            ];
            const lines = diff(rec);
            const pinned = reviewed[name];
            if (pinned && (lines.length === 0 || pinned.was !== rec.results.main)) staleAllowlist.push(name);
            else if (pinned) mismatches.push(...diff({ name, results: { main: pinned.now } }));
            else if (!(name in allowlist)) mismatches.push(...lines);
            else if (lines.length === 0) staleAllowlist.push(name);
            else if (isGenerated(ast)) mismatches.push(...diff({ name, results: { main: rec.truth ?? rec.results.main! } }));
        });
    }, 300_000);

    it("every module that ran on 2.3.0 returns the same results in V8 and in the interpreter", () => {
        expect(compared).toBeGreaterThan(2200);
        report("results differ from 2.3.0", mismatches);
    });

    it("no entry point rejects a module that it built on 2.3.0", () => {
        expect(built230).toBeGreaterThan(4000);
        report("modules that 2.3.0 built are rejected now", stricter);
    });

    it("every module that 2.3.0 could not build and that runs now returns a written-down value", () => {
        expect(newlyValid).toBeGreaterThan(10);
        report("modules run now and have no written-down value", unpinned);
    });

    it("every module that the check of 2.3.0 rejected and that main builds now returns the right value", () => {
        expect(newlyAccepted).toBeGreaterThan(5);
        report("modules that main accepts now return a wrong value", acceptedWrong);
    });

    it("main and compile_checked give the same bytes for every module both accept", () => {
        expect(sameBytes).toBeGreaterThan(2000);
        report("modules compile to different bytes", differentBytes);
    });

    it("every allowlist entry names a module whose result differs from 2.3.0", () => {
        report("allowlist entries are not needed", staleAllowlist);
    });

    it("without the type table, every module that 2.3.0 built compiles to the bytes of 2.3.0", () => {
        expect(noTypesSame).toBeGreaterThan(3000);
        report("modules differ from 2.3.0 without the type table", noTypesDiffers);
        report("exceptions are not needed", [...staleExceptions, ...Object.keys(noTypesExceptions).filter((n) => !recorded.some((r) => r.name === n))]);
    });

    it("the type table changes the bytes of a pinned number of modules that 2.3.0 built", () => {
        if (tableChanges.length > TABLE_CHANGES_AT_MOST) report(`modules change with the type table (pinned: ${TABLE_CHANGES_AT_MOST})`, tableChanges);
        expect(tableChanges.length, "fewer modules change: lower TABLE_CHANGES_AT_MOST").toBe(TABLE_CHANGES_AT_MOST);
    });
});

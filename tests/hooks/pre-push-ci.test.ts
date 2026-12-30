import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
    buildPrePushPlan,
    formatPerfGateNotice,
    DEFAULT_MAX_TEST_MS,
    DEFAULT_MAX_FILE_MS,
    SLOW_TEST_ALLOWLIST,
    TIMING_REPORTER_PATH,
    collectViolatingFiles,
    evaluateSlowTestBudget,
    formatSlowTestBudgetFailure,
} from "../../scripts/pre-push-ci.mjs";

const PERF_GATE_SCRIPT = resolve("scripts/hooks/pre-push-perf-gate.mjs");
const VITEST_BIN = resolve("node_modules/vitest/vitest.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (!k.startsWith("GIT_")) env[k] = v;
    }
    env.GIT_CONFIG_GLOBAL = "/dev/null";
    env.GIT_CONFIG_SYSTEM = "/dev/null";
    return env;
}

function mkTempGitRepo(): string {
    const base = makeTempDir("edict-prepush-ci-");
    const remote = join(base, "origin.git");
    const repo = join(base, "work");
    mkdirSync(remote, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const env = cleanGitEnv();

    execFileSync("git", ["init", "--bare", remote], { env, stdio: "ignore" });
    execFileSync("git", ["init", "-b", "main", repo], { env, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, env });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, env });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo, env });
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo, env });

    writeFileSync(join(repo, "README.md"), "# test\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repo, env });
    execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repo, env, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repo, env, stdio: "ignore" });
    return repo;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("scripts/pre-push-ci.mjs", () => {
    it("schedules build:compiler in phase 1 before build:browser and validate-examples in phase 2 (#311)", () => {
        const freshDir = makeTempDir("edict-fresh-wt-");
        const plan = buildPrePushPlan(freshDir, []);

        const p1Labels = plan.phase1.map((s) => s.label);
        const p2Labels = plan.phase2.map((s) => s.label);

        expect(p1Labels).toContain("tsc");
        expect(p1Labels).toContain("build:compiler");
        expect(p2Labels).not.toContain("build:compiler");
        expect(p2Labels).toContain("validate-examples");
        expect(p2Labels).toContain("build:browser");
        expect(p2Labels).toContain("build:quickjs");
    });

    it("rebuilds browser bundles when browser-full.bundle.js is missing or bootstrap/ changed, and skips when outputs exist and unrelated files changed", () => {
        const dir = makeTempDir("edict-dist-check-");
        mkdirSync(join(dir, "dist"), { recursive: true });
        writeFileSync(join(dir, "dist/browser.bundle.js"), "", "utf8");
        writeFileSync(join(dir, "dist/edict-quickjs-check.js"), "", "utf8");

        // Missing browser-full.bundle.js -> must still build browser
        expect(buildPrePushPlan(dir, ["README.md"]).needsBrowser).toBe(true);
        expect(buildPrePushPlan(dir, ["README.md"]).needsQuickjs).toBe(false);

        // Both bundles exist + unrelated change -> skip both
        writeFileSync(join(dir, "dist/browser-full.bundle.js"), "", "utf8");
        expect(buildPrePushPlan(dir, ["README.md"]).needsBrowser).toBe(false);
        expect(buildPrePushPlan(dir, ["README.md"]).needsQuickjs).toBe(false);

        // Bootstrap compiler change -> must rebuild browser (embeds dist/compiler.wasm)
        expect(buildPrePushPlan(dir, ["bootstrap/compiler.edict.json"]).needsBrowser).toBe(true);
    });

    it("reports pending, signed-off, and uncommitted performance gate status during ci:prepush (#313)", () => {
        const repo = mkTempGitRepo();
        const env = cleanGitEnv();

        // Suppressed when .githooks/pre-push already passed the gate
        expect(formatPerfGateNotice(repo, { EDICT_PREPUSH_PERF_GATE_PASSED: "1" })).toBeNull();

        // Uncommitted perf-relevant file -> informational notice
        mkdirSync(join(repo, "bootstrap"), { recursive: true });
        writeFileSync(join(repo, "bootstrap/compiler.edict.json"), "{}\n", "utf8");
        const dirtyNotice = formatPerfGateNotice(repo, {});
        expect(dirtyNotice).toContain("may arm after committing");
        expect(dirtyNotice).toContain("bootstrap/compiler.edict.json");

        // Committed perf-relevant file -> pending warning with commands
        execFileSync("git", ["add", "bootstrap/compiler.edict.json"], { cwd: repo, env });
        execFileSync("git", ["commit", "-m", "perf: edit compiler"], { cwd: repo, env, stdio: "ignore" });
        const pendingNotice = formatPerfGateNotice(repo, {});
        expect(pendingNotice).toContain("PENDING");
        expect(pendingNotice).toContain("bootstrap/compiler.edict.json");
        expect(pendingNotice).toContain("npm run perf:check");
        expect(pendingNotice).toContain("npm run perf:signoff");

        // After sign-off -> reports signed off
        execFileSync(
            "node",
            [PERF_GATE_SCRIPT, "--signoff", "Audited compiler.edict.json; no further win"],
            { cwd: repo, env, encoding: "utf8" },
        );
        const signedNotice = formatPerfGateNotice(repo, {});
        expect(signedNotice).toContain("perf-gate");
        expect(signedNotice).toContain("signed off");

        // Signed-off HEAD + new uncommitted perf edit -> reports BOTH sign-off and upcoming re-arm
        mkdirSync(join(repo, "src/codegen"), { recursive: true });
        writeFileSync(join(repo, "src/codegen/next.ts"), "export const n = 1;\n", "utf8");
        const signedDirtyNotice = formatPerfGateNotice(repo, {});
        expect(signedDirtyNotice).toContain("signed off");
        expect(signedDirtyNotice).toContain("may arm after committing");
        expect(signedDirtyNotice).toContain("src/codegen/next.ts");
    });

    it("enforces slow-test and slow-file budgets with per-file allowlist ceilings (#319)", () => {
        const allowlist = {
            "tests/checker/heavy.test.ts": {
                maxFileMs: 10_000,
                maxTestMs: 4_000,
                maxHookMs: 6_000,
                reason: "Full parity corpus",
            },
            "tests/checker/file-only-allow.test.ts": {
                maxFileMs: 10_000,
                reason: "Many fast tests; hooks still stay under default 1.5s budget",
            },
        };

        // Within default and allowlisted budgets -> passes
        const okRes = evaluateSlowTestBudget(
            {
                files: [
                    {
                        file: "tests/fast.test.ts",
                        durationMs: 1_200,
                        tests: [
                            { fullName: "fast > case 1", durationMs: 800, state: "passed" },
                            { fullName: "fast > skipped", durationMs: 9_999, state: "skipped" },
                        ],
                    },
                    {
                        file: "tests/checker/heavy.test.ts",
                        durationMs: 8_500,
                        setupAndHooksMs: 5_000,
                        tests: [{ fullName: "heavy > corpus", durationMs: 3_500, state: "passed" }],
                    },
                ],
            },
            { allowlist },
        );
        expect(okRes.ok).toBe(true);
        expect(okRes.fileCount).toBe(2);
        expect(okRes.testCount).toBe(2);

        // Exceeding default test budget, default setup/hooks budget (<4s file with slow beforeAll),
        // default hook budget on a maxFileMs-only allowlisted file, default file budget, and allowlist ceiling
        const failRes = evaluateSlowTestBudget(
            {
                files: [
                    {
                        file: "tests\\codegen\\stage2-regressions.test.ts",
                        durationMs: 10_200,
                        tests: [
                            { fullName: "regressions > nested-lambdas-18", durationMs: 3_400, state: "passed" },
                            { fullName: "regressions > fast-case", durationMs: 20, state: "passed" },
                        ],
                    },
                    {
                        file: "tests/hooks/slow-before-all.test.ts",
                        durationMs: 2_600,
                        tests: [{ fullName: "suite > instant assertion", durationMs: 1, state: "passed" }],
                    },
                    {
                        file: "tests/checker/file-only-allow.test.ts",
                        durationMs: 5_000,
                        setupAndHooksMs: 2_000,
                        tests: [{ fullName: "many > fast", durationMs: 100, state: "passed" }],
                    },
                    {
                        file: "tests/checker/heavy.test.ts",
                        durationMs: 11_500,
                        setupAndHooksMs: 7_000,
                        tests: [{ fullName: "heavy > corpus", durationMs: 4_500, state: "passed" }],
                    },
                ],
            },
            { allowlist },
        );
        expect(failRes.ok).toBe(false);
        expect(failRes.testViolations.map((v) => v.file)).toEqual([
            "tests/checker/heavy.test.ts",
            "tests/codegen/stage2-regressions.test.ts",
        ]);
        expect(failRes.testViolations[0]!.allowlisted).toBe(true);
        expect(failRes.testViolations[1]!.allowlisted).toBe(false);
        expect(failRes.hookViolations.map((v) => v.file)).toEqual([
            "tests/checker/heavy.test.ts",
            "tests/codegen/stage2-regressions.test.ts",
            "tests/hooks/slow-before-all.test.ts",
            "tests/checker/file-only-allow.test.ts",
        ]);
        expect(failRes.hookViolations[0]!.allowlisted).toBe(true);
        expect(failRes.hookViolations[3]!.allowlisted).toBe(false);
        expect(failRes.fileViolations.map((v) => v.file)).toEqual([
            "tests/checker/heavy.test.ts",
            "tests/codegen/stage2-regressions.test.ts",
        ]);
        expect(collectViolatingFiles(failRes)).toEqual([
            "tests/checker/file-only-allow.test.ts",
            "tests/checker/heavy.test.ts",
            "tests/codegen/stage2-regressions.test.ts",
            "tests/hooks/slow-before-all.test.ts",
        ]);

        const msg = formatSlowTestBudgetFailure(failRes);
        expect(msg).toContain("3.40s > 1.50s (default budget)");
        expect(msg).toContain("nested-lambdas-18");
        expect(msg).toContain("Slow file setup/hooks");
        expect(msg).toContain("2.60s > 1.50s (default budget)  tests/hooks/slow-before-all.test.ts");
        expect(msg).toContain("2.00s > 1.50s (default budget)  tests/checker/file-only-allow.test.ts");
        expect(msg).toContain("7.00s > 6.00s (allowlist ceiling)  tests/checker/heavy.test.ts");
        expect(msg).toContain("11.50s > 10.00s (allowlist ceiling)  tests/checker/heavy.test.ts");
        expect(msg).toContain("heavy background CPU load");
        expect(msg).toContain("SLOW_TEST_ALLOWLIST");

        // Missing or empty report fails closed
        const emptyRes = evaluateSlowTestBudget(null);
        expect(emptyRes.ok).toBe(false);
        expect(collectViolatingFiles(emptyRes)).toEqual([]);
        expect(formatSlowTestBudgetFailure(emptyRes)).toContain("Missing or empty Vitest timing report");
    });

    it("keeps SLOW_TEST_ALLOWLIST entries valid and pointing at existing test files (#319)", () => {
        for (const [file, entry] of Object.entries(SLOW_TEST_ALLOWLIST)) {
            expect(existsSync(resolve(file)), `Allowlisted file missing on disk: ${file}`).toBe(true);
            expect(typeof entry.reason === "string" && entry.reason.trim().length >= 8).toBe(true);
            const raisesFile = typeof entry.maxFileMs === "number" && entry.maxFileMs > DEFAULT_MAX_FILE_MS;
            const raisesTest = typeof entry.maxTestMs === "number" && entry.maxTestMs > DEFAULT_MAX_TEST_MS;
            const raisesHook = typeof entry.maxHookMs === "number" && entry.maxHookMs > DEFAULT_MAX_TEST_MS;
            expect(
                raisesFile || raisesTest || raisesHook,
                `Allowlist entry must raise maxFileMs, maxTestMs, or maxHookMs above default: ${file}`,
            ).toBe(true);
        }
    });

    it("captures real Vitest top-level collection, beforeAll, and per-test durations via vitest-timing-reporter.mjs (#319)", () => {
        const dir = makeTempDir("edict-timing-reporter-");
        const reportPath = join(dir, "timings.json");
        writeFileSync(
            join(dir, "vitest.config.mjs"),
            `export default { test: { pool: "threads", isolate: false, maxWorkers: 1 } };\n`,
            "utf8",
        );
        writeFileSync(
            join(dir, "sample.test.mjs"),
            [
                `import { beforeAll, describe, it, expect } from "vitest";`,
                `const wait = (ms) => new Promise((r) => setTimeout(r, ms));`,
                `const topStart = performance.now();`,
                `while (performance.now() - topStart < 75) {}`,
                `describe("timing sample", () => {`,
                `  beforeAll(async () => { await wait(90); });`,
                `  it.concurrent("concurrent slow A", async () => { await wait(65); expect(1).toBe(1); });`,
                `  it.concurrent("concurrent slow B", async () => { await wait(65); expect(1).toBe(1); });`,
                `  it.concurrent("concurrent slow C", async () => { await wait(65); expect(1).toBe(1); });`,
                `  it("fast test", () => { expect(2).toBe(2); });`,
                `});`,
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            join(dir, "fast-seq.test.mjs"),
            [
                `import { describe, it, expect } from "vitest";`,
                `describe("many fast sequential tests", () => {`,
                `  for (let i = 0; i < 40; i++) {`,
                `    it("seq " + i, () => {`,
                `      const t = performance.now();`,
                `      while (performance.now() - t < 0.4) {}`,
                `      expect(i).toBe(i);`,
                `    });`,
                `  }`,
                `});`,
            ].join("\n") + "\n",
            "utf8",
        );

        execFileSync(
            process.execPath,
            [VITEST_BIN, "run", "--config", join(dir, "vitest.config.mjs"), "--reporter=dot", `--reporter=${TIMING_REPORTER_PATH}`],
            {
                cwd: dir,
                env: { ...cleanGitEnv(), EDICT_PREPUSH_TIMING_REPORT: reportPath },
                stdio: "pipe",
            },
        );

        const report = JSON.parse(readFileSync(reportPath, "utf8"));
        expect(report.files).toHaveLength(2);
        const seqEntry = report.files.find((f: { file: string }) => f.file === "fast-seq.test.mjs");
        expect(seqEntry).toBeDefined();
        const seqExecHookMs = seqEntry.setupAndHooksMs - seqEntry.collectDurationMs;
        // 40 sub-ms sequential tests (~16ms total, 0 hooks) must not collapse into phantom hook time
        expect(seqExecHookMs).toBeLessThan(8);

        const fileEntry = report.files.find((f: { file: string }) => f.file === "sample.test.mjs");
        expect(fileEntry).toBeDefined();
        const singleFileReport = { files: [fileEntry] };
        const slowCase = fileEntry.tests.find((t: { fullName: string }) => t.fullName.includes("concurrent slow A"));
        expect(slowCase).toBeDefined();
        expect(slowCase.durationMs).toBeGreaterThanOrEqual(50);
        // Must preserve both top-level collection (~75ms) and beforeAll (~90ms) even with overlapping it.concurrent tests
        expect(fileEntry.collectDurationMs).toBeGreaterThanOrEqual(60);
        expect(fileEntry.setupAndHooksMs).toBeGreaterThanOrEqual(135);

        // Fails on setup+hooks ceiling when collection + beforeAll exceeds test/hook limit even though total file fits
        const hookFail = evaluateSlowTestBudget(singleFileReport, {
            maxFileMs: Math.ceil(fileEntry.durationMs + 1_000),
            maxTestMs: Math.floor(fileEntry.setupAndHooksMs - 1),
            allowlist: {},
        });
        expect(hookFail.ok).toBe(false);
        expect(hookFail.hookViolations).toHaveLength(1);
        expect(hookFail.fileViolations).toHaveLength(0);

        // Fails when file ceiling is below total file duration even though individual tests and hooks fit
        const fileFail = evaluateSlowTestBudget(singleFileReport, {
            maxFileMs: Math.floor(fileEntry.durationMs - 1),
            maxTestMs: Math.ceil(fileEntry.durationMs + 100),
            allowlist: {},
        });
        expect(fileFail.ok).toBe(false);
        expect(fileFail.fileViolations).toHaveLength(1);
        expect(fileFail.testViolations).toHaveLength(0);
        expect(fileFail.hookViolations).toHaveLength(0);

        // Fails when test ceiling is below slow test duration
        const testFail = evaluateSlowTestBudget(singleFileReport, {
            maxFileMs: Math.ceil(fileEntry.durationMs + 1_000),
            maxTestMs: Math.floor(slowCase.durationMs - 1),
            allowlist: {},
        });
        expect(testFail.ok).toBe(false);
        expect(testFail.testViolations.length).toBeGreaterThanOrEqual(1);
        expect(testFail.testViolations.some((v: { fullName: string }) => v.fullName.includes("concurrent slow"))).toBe(true);

        // Passes when both ceilings are above measured durations
        expect(
            evaluateSlowTestBudget(singleFileReport, {
                maxFileMs: Math.ceil(fileEntry.durationMs + 1_000),
                maxTestMs: Math.ceil(fileEntry.durationMs + 1_000),
                allowlist: {},
            }).ok,
        ).toBe(true);
    });
});

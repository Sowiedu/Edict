#!/usr/bin/env node
// =============================================================================
// Fast Local Pre-Push CI Runner
// =============================================================================
// Parallelizes independent static checks, skips unchanged browser/QuickJS
// bundle rebuilds (unless their sources changed or outputs are missing), uses
// the content-hashed Stage 2 compiler cache, and runs the full uninstrumented
// Vitest suite (~11-12s vs 51-84s serial ci:local with V8 --coverage).
//
// Full coverage + browser/QuickJS bundles still run via `npm run ci:local`
// and in GitHub Actions CI.

import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateGate, getUncommittedPerfFiles } from "./hooks/pre-push-perf-gate.mjs";

const ROOT = process.cwd();
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const TIMING_REPORTER_PATH = resolve(SCRIPT_DIR, "hooks/vitest-timing-reporter.mjs");

// =============================================================================
// Slow-Test Budget (#319)
// =============================================================================
// GitHub Actions runs `vitest run --coverage` on 4 workers where interpreter-heavy
// tests run ~15x slower than on a fast local Mac. A 2s local test can hit the 30s
// CI timeout, and a slow beforeAll hook can hit Vitest's 10s hookTimeout.
// Enforce default local ceilings (1.5s/test, 1.5s/file setup+hooks, 4.0s/file
// total including top-level collection and hooks) with explicit per-file ceilings
// for the small set of legitimately heavy files. When parallel worker contention
// trips a limit, only the offending files are re-run sequentially to confirm.
export const DEFAULT_MAX_TEST_MS = 1_500;
export const DEFAULT_MAX_FILE_MS = 4_000;

export const SLOW_TEST_ALLOWLIST = {
    "tests/checker/stage2-results-parity.test.ts": {
        maxFileMs: 25_000,
        maxHookMs: 25_000,
        reason: "Compiles and executes the full 2.3.0 parity corpus in beforeAll (~12s local, ~51s CI)",
    },
    "tests/checker/stage2-type-parity.test.ts": {
        maxFileMs: 18_000,
        maxTestMs: 10_000,
        reason: "Checks the full example and test corpus through Stage 2 and TS checkers (~9s local, ~39s CI)",
    },
    "tests/codegen/native-binary-spec-parity.test.ts": {
        maxFileMs: 18_000,
        maxTestMs: 4_500,
        reason: "Invokes Clang -O3 across WASM 2.0 and SIMD spec parity cases (~9s local, ~11s CI)",
    },
    "tests/codegen/native-binary.test.ts": {
        maxFileMs: 8_000,
        reason: "Invokes Clang -O3 and Wasmtime Cranelift AOT benchmarks (~4s local, ~55s CI)",
    },
    "tests/codegen/round25-host-runtime-and-utf8-read.test.ts": {
        maxFileMs: 10_000,
        maxTestMs: 4_500,
        reason: "Runs strict tsc matrix and UTF-8 read microbenchmarks (~5.5s local, ~15s CI)",
    },
    "tests/codegen/round26-host-runtime-shared-and-scalar.test.ts": {
        maxFileMs: 10_000,
        maxTestMs: 6_000,
        reason: "Runs strict tsc matrix across default and Workers host-import bridge shapes (~5s local, ~18s CI)",
    },
    "tests/hooks/pre-push-perf-gate.test.ts": {
        maxFileMs: 10_000,
        maxTestMs: 3_500,
        reason: "Spawns temporary git repositories and hook CLI subprocesses (~5.2s local, ~12s CI)",
    },
    "tests/codegen/round22-ts-bridge-heap-safety-and-perf.test.ts": {
        maxFileMs: 7_000,
        reason: "Runs strict tsc matrix and bridge heap-safety benchmarks (~3.8s local, ~17s CI)",
    },
    "tests/codegen/round20-ts-bridge-batch-strings.test.ts": {
        maxTestMs: 3_500,
        reason: "Runs strict tsc across default and Workers bridge targets (~1.7s max test local)",
    },
    "tests/codegen/round27-ts-bridge-zero-copy-bytes.test.ts": {
        maxTestMs: 3_500,
        reason: "Runs strict tsc across sync, async JSPI, and borrowed-bytes bridge shapes (~1.55s max test local)",
    },
    "tests/codegen/round18-ts-bridge-micro-and-bytes.test.ts": {
        maxTestMs: 3_500,
        reason: "Runs strict tsc across all generated bridge shapes (~1.51s max test local)",
    },
};

function fmtSec(ms) {
    return `${(ms / 1000).toFixed(2)}s`;
}

export function evaluateSlowTestBudget(report, options = {}) {
    const maxTestMs = options.maxTestMs ?? DEFAULT_MAX_TEST_MS;
    const maxFileMs = options.maxFileMs ?? DEFAULT_MAX_FILE_MS;
    const allowlist = options.allowlist ?? SLOW_TEST_ALLOWLIST;

    if (!report || !Array.isArray(report.files) || report.files.length === 0) {
        return {
            ok: false,
            error: "Missing or empty Vitest timing report; cannot verify slow-test budget.",
            fileCount: 0,
            testCount: 0,
            maxTestMs,
            maxFileMs,
            fileViolations: [],
            hookViolations: [],
            testViolations: [],
        };
    }

    const fileViolations = [];
    const hookViolations = [];
    const testViolations = [];
    let testCount = 0;

    for (const entry of report.files) {
        const file = String(entry?.file || "").replace(/\\/g, "/");
        const durationMs = typeof entry?.durationMs === "number" && Number.isFinite(entry.durationMs) ? entry.durationMs : 0;
        const override = allowlist[file];
        const fileLimitMs = override?.maxFileMs ?? maxFileMs;
        const testLimitMs = override?.maxTestMs ?? maxTestMs;
        const hookLimitMs = override?.maxHookMs ?? maxTestMs;

        if (durationMs > fileLimitMs) {
            fileViolations.push({
                file,
                durationMs,
                limitMs: fileLimitMs,
                allowlisted: override?.maxFileMs != null,
            });
        }

        const tests = Array.isArray(entry?.tests) ? entry.tests : [];
        let sumTestDurationMs = 0;
        for (const t of tests) {
            if (t?.state === "skipped" || t?.state === "pending") continue;
            testCount++;
            const testDurationMs = typeof t?.durationMs === "number" && Number.isFinite(t.durationMs) ? t.durationMs : 0;
            sumTestDurationMs += testDurationMs;
            if (testDurationMs > testLimitMs) {
                testViolations.push({
                    file,
                    fullName: String(t?.fullName || ""),
                    durationMs: testDurationMs,
                    limitMs: testLimitMs,
                    allowlisted: override?.maxTestMs != null,
                });
            }
        }

        const setupAndHooksMs =
            typeof entry?.setupAndHooksMs === "number" && Number.isFinite(entry.setupAndHooksMs)
                ? Math.max(0, entry.setupAndHooksMs)
                : Math.max(0, durationMs - sumTestDurationMs);
        if (setupAndHooksMs > hookLimitMs) {
            hookViolations.push({
                file,
                durationMs: setupAndHooksMs,
                limitMs: hookLimitMs,
                allowlisted: override?.maxHookMs != null,
            });
        }
    }

    fileViolations.sort((a, b) => b.durationMs - a.durationMs);
    hookViolations.sort((a, b) => b.durationMs - a.durationMs);
    testViolations.sort((a, b) => b.durationMs - a.durationMs);

    return {
        ok: fileViolations.length === 0 && hookViolations.length === 0 && testViolations.length === 0,
        error: null,
        fileCount: report.files.length,
        testCount,
        maxTestMs,
        maxFileMs,
        fileViolations,
        hookViolations,
        testViolations,
    };
}

export function collectViolatingFiles(result) {
    const files = new Set();
    for (const v of result?.fileViolations ?? []) files.add(v.file);
    for (const v of result?.hookViolations ?? []) files.add(v.file);
    for (const v of result?.testViolations ?? []) files.add(v.file);
    return [...files].sort();
}

export function formatSlowTestBudgetFailure(result) {
    if (result.error) {
        return `❌ Slow-test budget check failed: ${result.error}`;
    }

    const lines = [
        `❌ Slow-test budget exceeded (default limits: <=${fmtSec(result.maxTestMs)}/test or setup+hooks, <=${fmtSec(result.maxFileMs)}/file):`,
        `   CI runs \`vitest run --coverage\` on 4 workers where interpreter-heavy tests can be ~15x slower than local.`,
    ];

    if (result.testViolations.length > 0) {
        lines.push("", `Slow tests (${result.testViolations.length}):`);
        for (const v of result.testViolations) {
            const kind = v.allowlisted ? "allowlist ceiling" : "default budget";
            lines.push(`  - ${fmtSec(v.durationMs)} > ${fmtSec(v.limitMs)} (${kind})  ${v.file} :: ${v.fullName}`);
        }
    }

    if ((result.hookViolations ?? []).length > 0) {
        lines.push("", `Slow file setup/hooks (beforeAll/afterAll/top-level) (${result.hookViolations.length}):`);
        for (const v of result.hookViolations) {
            const kind = v.allowlisted ? "allowlist ceiling" : "default budget";
            lines.push(`  - ${fmtSec(v.durationMs)} > ${fmtSec(v.limitMs)} (${kind})  ${v.file}`);
        }
    }

    if (result.fileViolations.length > 0) {
        lines.push("", `Slow files including setup/hooks (${result.fileViolations.length}):`);
        for (const v of result.fileViolations) {
            const kind = v.allowlisted ? "allowlist ceiling" : "default budget";
            lines.push(`  - ${fmtSec(v.durationMs)} > ${fmtSec(v.limitMs)} (${kind})  ${v.file}`);
        }
    }

    lines.push(
        "",
        "How to fix:",
        "  1. Trim the test's workload (smaller input, shared fixture, or step budget instead of wall-clock work),",
        "  2. If your machine is under heavy background CPU load (e.g. another build or push), retry once it is quiet, OR",
        "  3. If the file legitimately needs more time, add or raise its ceiling with a reason in SLOW_TEST_ALLOWLIST in scripts/pre-push-ci.mjs.",
    );

    return lines.join("\n");
}

function getChangedFiles() {
    try {
        const base =
            execFileSync("git", ["rev-parse", "@{upstream}"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        const out = execFileSync("git", ["diff", "--name-only", `${base}..HEAD`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        return out ? out.split("\n").filter(Boolean) : [];
    } catch {
        return null; // Unknown upstream: run conservative full build
    }
}

function runCmd(label, cmd, args) {
    return new Promise((resolvePromise, rejectPromise) => {
        const t0 = performance.now();
        const child = spawn(cmd, args, {
            cwd: ROOT,
            stdio: ["ignore", "pipe", "pipe"],
            env: process.env,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.on("close", (code) => {
            const sec = ((performance.now() - t0) / 1000).toFixed(2);
            if (code === 0) {
                console.log(`  ✓ ${label} (${sec}s)`);
                resolvePromise();
            } else {
                process.stderr.write(`\n❌ ${label} failed (exit ${code}, ${sec}s):\n${stdout}${stderr}\n`);
                rejectPromise(new Error(`${label} failed with exit code ${code}`));
            }
        });
    });
}

function runInherited(label, cmd, args, env = process.env) {
    return new Promise((resolvePromise, rejectPromise) => {
        const t0 = performance.now();
        const child = spawn(cmd, args, {
            cwd: ROOT,
            stdio: "inherit",
            env,
        });
        child.on("close", (code) => {
            const sec = ((performance.now() - t0) / 1000).toFixed(2);
            if (code === 0) {
                console.log(`  ✓ ${label} (${sec}s)`);
                resolvePromise();
            } else {
                rejectPromise(new Error(`${label} failed with exit code ${code}`));
            }
        });
    });
}

export function buildPrePushPlan(root, changed) {
    const needsBrowser =
        changed === null ||
        !existsSync(resolve(root, "dist/browser.bundle.js")) ||
        !existsSync(resolve(root, "dist/browser-full.bundle.js")) ||
        changed.some((f) =>
            f.startsWith("src/browser") ||
            f === "src/check-browser.ts" ||
            f === "src/check-browser-full.ts" ||
            f === "scripts/build-browser.ts" ||
            f.startsWith("bootstrap/"),
        );

    const needsQuickjs =
        changed === null ||
        !existsSync(resolve(root, "dist/edict-quickjs-check.js")) ||
        changed.some((f) =>
            f.startsWith("src/quickjs/") ||
            f === "scripts/build-quickjs-bundle.ts",
        );

    // Phase 1: Parallel static checks, TypeScript emit, and Stage 2 compiler WASM build.
    // build:compiler reads bootstrap/* + src/* via tsx and writes dist/compiler.wasm +
    // dist/wat-disassembler.wasm, so running it in Phase 1 guarantees both dist/*.js and
    // dist/*.wasm exist before Phase 2 starts build:browser and validate-examples.
    const phase1 = [
        { label: "typecheck", cmd: "npm", args: ["run", "typecheck"] },
        { label: "check:jsdoc", cmd: "npm", args: ["run", "check:jsdoc"] },
        { label: "sync-server-json", cmd: "npm", args: ["run", "sync-server-json"] },
        { label: "tsc", cmd: "npx", args: ["tsc"] },
        { label: "build:compiler", cmd: "npm", args: ["run", "build:compiler"] },
    ];

    // Phase 2: Example validation and conditional browser/QuickJS bundles (all depend on Phase 1 outputs)
    const phase2 = [
        { label: "validate-examples", cmd: "npm", args: ["run", "validate-examples"] },
    ];
    if (needsBrowser) phase2.push({ label: "build:browser", cmd: "npm", args: ["run", "build:browser"] });
    if (needsQuickjs) phase2.push({ label: "build:quickjs", cmd: "npm", args: ["run", "build:quickjs"] });

    return { phase1, phase2, needsBrowser, needsQuickjs };
}

export function formatPerfGateNotice(root, env = process.env) {
    if (env.EDICT_PREPUSH_PERF_GATE_PASSED === "1") {
        return null;
    }
    const gate = evaluateGate(root);
    if (!gate.allow && gate.info) {
        const shortSha = gate.info.head.slice(0, 7);
        const fileList = gate.info.perfFiles.slice(0, 12).map((f) => `  - ${f}`).join("\n");
        const more = gate.info.perfFiles.length > 12 ? `\n  ... (+${gate.info.perfFiles.length - 12} more)` : "";
        return [
            `⚠ 100x perf gate PENDING for HEAD ${shortSha} (${gate.info.perfFiles.length} perf file(s)):`,
            fileList + more,
            `  git push will block until you audit these hot paths and run:`,
            `    npm run perf:check`,
            `    npm run perf:signoff -- "<what you audited and why nothing worthwhile is left>"`,
        ].join("\n");
    }
    const lines = [`  ✓ perf-gate (${gate.reason})`];
    const dirty = getUncommittedPerfFiles(root);
    if (dirty.length > 0) {
        const fileList = dirty.slice(0, 12).map((f) => `  - ${f}`).join("\n");
        const more = dirty.length > 12 ? `\n  ... (+${dirty.length - 12} more)` : "";
        lines.push(
            `ℹ 100x perf gate may arm after committing ${dirty.length} uncommitted perf file(s):`,
            fileList + more,
            `  Run \`npm run perf:check\` after committing.`,
        );
    }
    return lines.join("\n");
}

async function main() {
    const tAll = performance.now();
    const changed = getChangedFiles();
    const { phase1, phase2 } = buildPrePushPlan(ROOT, changed);

    // Phase 1: Parallel static checks + compilation + Stage 2 compiler WASM build
    await Promise.all(phase1.map((step) => runCmd(step.label, step.cmd, step.args)));

    // Phase 2: Example validation + conditional browser/QuickJS bundles in parallel
    await Promise.all(phase2.map((step) => runCmd(step.label, step.cmd, step.args)));

    // Phase 3: Full Vitest suite (uninstrumented for speed & accurate microbenchmarks;
    // V8 --coverage runs in GitHub Actions CI and `npm run ci:local`).
    // Strip Git hook environment variables (GIT_DIR, GIT_WORK_TREE, etc.) that Git
    // exports when invoking .githooks/pre-push in a linked worktree, so tests creating
    // temporary git repositories never operate on the developer's real repo.
    const timingReportPath = join(tmpdir(), `edict-prepush-timings-${process.pid}-${Date.now()}.json`);
    const confirmReportPath = join(tmpdir(), `edict-prepush-confirm-${process.pid}-${Date.now()}.json`);
    const baseCleanTestEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
    );

    function readTimingReport(reportPath) {
        if (!existsSync(reportPath)) return null;
        try {
            return JSON.parse(readFileSync(reportPath, "utf8"));
        } catch (err) {
            throw new Error(`Could not parse Vitest timing report at ${reportPath}: ${err.message}`);
        }
    }

    try {
        await runInherited(
            "vitest (full suite)",
            "npx",
            ["vitest", "run", "--reporter=dot", `--reporter=${TIMING_REPORTER_PATH}`],
            { ...baseCleanTestEnv, EDICT_PREPUSH_TIMING_REPORT: timingReportPath },
        );

        const initialBudget = evaluateSlowTestBudget(readTimingReport(timingReportPath));
        if (!initialBudget.ok) {
            const violatingFiles = collectViolatingFiles(initialBudget);
            if (initialBudget.error || violatingFiles.length === 0) {
                process.stderr.write(`\n${formatSlowTestBudgetFailure(initialBudget)}\n\n`);
                throw new Error("slow-test budget exceeded");
            }

            // Re-run only the violating files sequentially to separate genuine slow tests
            // from 12-worker CPU/tsc/clang scheduling contention on the developer's machine.
            console.log(
                `  ℹ Confirming ${violatingFiles.length} slow test file(s) sequentially (--fileParallelism=false --maxWorkers=1): ${violatingFiles.join(", ")}`,
            );
            await runInherited(
                `vitest (sequential slow-test confirmation: ${violatingFiles.length} file(s))`,
                "npx",
                [
                    "vitest",
                    "run",
                    "--fileParallelism=false",
                    "--maxWorkers=1",
                    "--reporter=dot",
                    `--reporter=${TIMING_REPORTER_PATH}`,
                    ...violatingFiles,
                ],
                {
                    ...baseCleanTestEnv,
                    VITEST_MAX_WORKERS: "1",
                    EDICT_PREPUSH_TIMING_REPORT: confirmReportPath,
                },
            );

            const confirmReport = readTimingReport(confirmReportPath);
            const confirmedSet = new Set(
                (confirmReport?.files ?? []).map((f) => String(f?.file || "").replace(/\\/g, "/")),
            );
            const missingFiles = violatingFiles.filter((f) => !confirmedSet.has(f));
            if (missingFiles.length > 0) {
                throw new Error(
                    `Sequential slow-test confirmation missed ${missingFiles.length} file(s): ${missingFiles.join(", ")}`,
                );
            }

            const confirmBudget = evaluateSlowTestBudget(confirmReport);
            if (!confirmBudget.ok) {
                process.stderr.write(`\n${formatSlowTestBudgetFailure(confirmBudget)}\n\n`);
                throw new Error("slow-test budget exceeded");
            }
            console.log(
                `  ✓ slow-test budget (${initialBudget.fileCount} files, ${initialBudget.testCount} tests; ${violatingFiles.length} file(s) confirmed within budget sequentially)`,
            );
        } else {
            console.log(
                `  ✓ slow-test budget (${initialBudget.fileCount} files, ${initialBudget.testCount} tests; default <=${fmtSec(initialBudget.maxTestMs)}/test, <=${fmtSec(initialBudget.maxFileMs)}/file)`,
            );
        }
    } finally {
        rmSync(timingReportPath, { force: true });
        rmSync(confirmReportPath, { force: true });
    }

    const perfNotice = formatPerfGateNotice(ROOT, process.env);
    if (perfNotice) {
        console.log(perfNotice);
    }

    const totalSec = ((performance.now() - tAll) / 1000).toFixed(2);
    console.log(`✅ Fast pre-push CI passed in ${totalSec}s.`);
}

function canonicalPath(p) {
    try {
        return realpathSync(p);
    } catch {
        return resolve(p);
    }
}

const invokedDirectly =
    typeof process.argv[1] === "string" &&
    canonicalPath(resolve(process.argv[1])) === canonicalPath(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    main().catch((err) => {
        console.error(`❌ Pre-push CI failed: ${err.message}`);
        process.exit(1);
    });
}

// =============================================================================
// Vitest Timing Reporter for Fast Local Pre-Push CI
// =============================================================================
// Captures real per-file durations (ModuleDiagnostic.duration for tests and
// beforeAll/afterAll hooks plus ModuleDiagnostic.collectDuration for top-level
// imports and describe() bodies), non-overlapping setup+hook time, and per-test
// durations (TestDiagnostic.duration), writing JSON to
// EDICT_PREPUSH_TIMING_REPORT.
//
// Vitest's built-in JSON reporter omits hook and collection time from file
// startTime/endTime, which hides hook-heavy slow files like
// stage2-results-parity.test.ts. Reading Vitest's diagnostics directly ensures
// every slow file, hook, top-level setup, and test is measured accurately.

import { writeFileSync } from "node:fs";

function finiteDuration(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isConcurrentTest(testCase) {
    let node = testCase;
    while (node && node.type !== "module") {
        if (node.options?.concurrent === true) return true;
        node = node.parent;
    }
    return false;
}

function mergedIntervalDurationMs(intervals) {
    if (intervals.length === 0) return 0;
    intervals.sort((a, b) => a[0] - b[0]);
    let total = 0;
    let [curStart, curEnd] = intervals[0];
    for (let i = 1; i < intervals.length; i++) {
        const [start, end] = intervals[i];
        if (start <= curEnd) {
            if (end > curEnd) curEnd = end;
        } else {
            total += curEnd - curStart;
            curStart = start;
            curEnd = end;
        }
    }
    return total + (curEnd - curStart);
}

export default class VitestTimingReporter {
    onTestRunEnd(testModules) {
        const outPath = process.env.EDICT_PREPUSH_TIMING_REPORT;
        if (!outPath) return;

        const files = [];
        for (const testModule of testModules) {
            const file = String(testModule.relativeModuleId || "").replace(/\\/g, "/");
            const modDiag = testModule.diagnostic?.();
            const collectDurationMs = finiteDuration(modDiag?.collectDuration);
            const execDurationMs = finiteDuration(modDiag?.duration);
            const durationMs = execDurationMs + collectDurationMs;

            const tests = [];
            const concurrentIntervals = [];
            let sequentialTestSumMs = 0;
            let concurrentFallbackSumMs = 0;
            let allConcurrentHaveStartTime = true;

            for (const testCase of testModule.children.allTests()) {
                const diag = testCase.diagnostic?.();
                const state = testCase.result?.()?.state ?? "unknown";
                const testDurationMs = finiteDuration(diag?.duration);
                tests.push({
                    fullName: String(testCase.fullName || testCase.name || ""),
                    durationMs: testDurationMs,
                    state,
                });

                if (state === "skipped" || state === "pending") continue;
                if (isConcurrentTest(testCase)) {
                    concurrentFallbackSumMs += testDurationMs;
                    if (typeof diag?.startTime === "number" && Number.isFinite(diag.startTime)) {
                        if (testDurationMs > 0) {
                            concurrentIntervals.push([diag.startTime, diag.startTime + testDurationMs]);
                        }
                    } else {
                        allConcurrentHaveStartTime = false;
                    }
                } else {
                    sequentialTestSumMs += testDurationMs;
                }
            }

            const concurrentWallMs = allConcurrentHaveStartTime
                ? mergedIntervalDurationMs(concurrentIntervals)
                : concurrentFallbackSumMs;
            const testWallMs = sequentialTestSumMs + concurrentWallMs;
            const setupAndHooksMs = collectDurationMs + Math.max(0, execDurationMs - testWallMs);
            files.push({ file, durationMs, collectDurationMs, setupAndHooksMs, tests });
        }

        writeFileSync(outPath, JSON.stringify({ files }), "utf8");
    }
}

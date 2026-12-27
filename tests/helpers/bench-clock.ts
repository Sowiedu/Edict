// =============================================================================
// Per-Thread CPU Timing Helpers for Parallel-Safe Microbenchmarks
// =============================================================================
// Wall-clock `performance.now()` includes OS scheduler preemption time when
// Vitest runs 12 worker threads (plus concurrent `tsc` subprocesses or host
// CPU load), causing tight microbenchmark assertions to flake despite zero
// functional or performance regressions.
//
// Node.js 26 provides `process.threadCpuUsage()`, which measures actual CPU
// microseconds consumed by ONLY the current worker thread (user + system),
// excluding time spent descheduled by the OS.

export type CpuTimerMark =
    | { readonly kind: "threadCpu"; readonly usage: NodeJS.CpuUsage }
    | { readonly kind: "wall"; readonly ms: number };

const procWithThreadCpu = process as typeof process & {
    threadCpuUsage?: (previousValue?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
};

/** Returns true when Vitest V8 coverage instrumentation is active in this worker. */
export function isV8CoverageEnabled(): boolean {
    return Boolean(
        (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
            .__vitest_worker__?.config?.coverage?.enabled,
    );
}

/** Start a per-thread CPU timer (falls back to `performance.now()` if unavailable). */
export function startCpuTimer(): CpuTimerMark {
    if (typeof procWithThreadCpu.threadCpuUsage === "function") {
        return { kind: "threadCpu", usage: procWithThreadCpu.threadCpuUsage() };
    }
    return { kind: "wall", ms: performance.now() };
}

/** Elapsed per-thread CPU time in microseconds since `mark`. */
export function elapsedCpuUs(mark: CpuTimerMark): number {
    if (mark.kind === "threadCpu" && typeof procWithThreadCpu.threadCpuUsage === "function") {
        const delta = procWithThreadCpu.threadCpuUsage(mark.usage);
        return Math.max(0, delta.user + delta.system);
    }
    return Math.max(0, (performance.now() - (mark.kind === "wall" ? mark.ms : 0)) * 1000);
}

/** Elapsed per-thread CPU time in milliseconds since `mark`. */
export function elapsedCpuMs(mark: CpuTimerMark): number {
    return elapsedCpuUs(mark) / 1000;
}

/** Elapsed per-thread CPU time in nanoseconds since `mark`. */
export function elapsedCpuNs(mark: CpuTimerMark): number {
    return elapsedCpuUs(mark) * 1000;
}

/** Run `fn` for `rounds` samples and return the minimum per-thread CPU time in milliseconds. */
export function measureBestCpuMs(fn: () => void, rounds = 5): number {
    let best = Number.POSITIVE_INFINITY;
    for (let r = 0; r < rounds; r++) {
        const mark = startCpuTimer();
        fn();
        const ms = elapsedCpuMs(mark);
        if (ms < best) best = ms;
    }
    return best;
}

/**
 * Interleave `aFn` and `bFn` across `rounds` samples and return the minimum
 * per-thread CPU time (ms) for each, eliminating OS preemption and drift bias.
 */
export function measureInterleavedCpuMs(
    aFn: () => void,
    bFn: () => void,
    rounds = 5,
): { aMs: number; bMs: number } {
    let aMs = Number.POSITIVE_INFINITY;
    let bMs = Number.POSITIVE_INFINITY;
    for (let r = 0; r < rounds; r++) {
        const markA = startCpuTimer();
        aFn();
        const dtA = elapsedCpuMs(markA);
        if (dtA < aMs) aMs = dtA;

        const markB = startCpuTimer();
        bFn();
        const dtB = elapsedCpuMs(markB);
        if (dtB < bMs) bMs = dtB;
    }
    return { aMs, bMs };
}

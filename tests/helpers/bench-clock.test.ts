import { describe, it, expect, vi } from "vitest";
import {
    startCpuTimer,
    elapsedCpuMs,
    elapsedCpuUs,
    elapsedCpuNs,
    measureBestCpuMs,
    measureInterleavedCpuMs,
} from "./bench-clock.js";

describe("bench-clock per-thread CPU timing helpers (#299)", () => {
    it("measures synchronous CPU-bound work accurately in ms/us/ns", () => {
        const mark = startCpuTimer();
        expect(mark.kind).toBe("threadCpu");

        let acc = 0;
        for (let i = 0; i < 2_000_000; i++) acc = (acc + i) | 0;
        expect(acc).not.toBe(0);

        const ms = elapsedCpuMs(mark);
        const us = elapsedCpuUs(mark);
        const ns = elapsedCpuNs(mark);
        expect(ms).toBeGreaterThan(0);
        expect(us).toBeGreaterThan(0);
        expect(ns).toBeGreaterThan(0);
    });

    it("excludes non-CPU wall-clock wait time (e.g. OS preemption / blocked wait)", () => {
        const sab = new Int32Array(new SharedArrayBuffer(4));
        const wallStart = performance.now();
        const cpuStart = startCpuTimer();

        // Block this thread in the OS kernel without yielding to the Vitest event loop.
        Atomics.wait(sab, 0, 0, 80);

        const wallMs = performance.now() - wallStart;
        const cpuMs = elapsedCpuMs(cpuStart);

        expect(wallMs).toBeGreaterThanOrEqual(60);
        expect(cpuMs).toBeLessThan(wallMs * 0.25);
    });

    it("selects the shortest CPU sample for each interleaved workload, including zero", () => {
        // Short callbacks can finish within one clock tick. Control the samples
        // here and exercise the real CPU clock in the two tests above.
        let user = 0;
        const clock = vi.spyOn(process, "threadCpuUsage").mockImplementation(previous => ({
            user: user - (previous?.user ?? 0),
            system: 0,
        }));
        try {
            const samples = [3000, 0, 2000];
            const best = measureBestCpuMs(() => { user += samples.shift()!; }, 3);
            expect(samples).toHaveLength(0);
            expect(best).toBe(0);

            const order: string[] = [];
            const a = [3500, 1250, 4000, 2000];
            const b = [6000, 5000, 2500, 7000];
            const times = measureInterleavedCpuMs(
                () => { order.push("a"); user += a.shift()!; },
                () => { order.push("b"); user += b.shift()!; },
                4,
            );
            expect(order.join("")).toBe("abababab");
            expect(times).toEqual({ aMs: 1.25, bMs: 2.5 });
        } finally {
            clock.mockRestore();
        }
    });
});

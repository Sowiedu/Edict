import { describe, it, expect } from "vitest";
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

    it("runs best-of-N and interleaved CPU benchmarks cleanly", () => {
        let singleCalls = 0;
        const bestMs = measureBestCpuMs(() => {
            singleCalls++;
            let s = 0;
            for (let i = 0; i < 200_000; i++) s = (s + i) | 0;
            if (s === -1) throw new Error("unreachable");
        }, 3);
        expect(singleCalls).toBe(3);
        expect(bestMs).toBeGreaterThan(0);

        let aCalls = 0;
        let bCalls = 0;
        const { aMs, bMs } = measureInterleavedCpuMs(
            () => {
                aCalls++;
                let s = 0;
                for (let i = 0; i < 100_000; i++) s = (s + i) | 0;
                if (s === -1) throw new Error("unreachable");
            },
            () => {
                bCalls++;
                let s = 0;
                for (let i = 0; i < 200_000; i++) s = (s + i) | 0;
                if (s === -1) throw new Error("unreachable");
            },
            4,
        );
        expect(aCalls).toBe(4);
        expect(bCalls).toBe(4);
        expect(aMs).toBeGreaterThan(0);
        expect(bMs).toBeGreaterThan(0);
    });
});

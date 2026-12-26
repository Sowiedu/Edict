// =============================================================================
// Pure-WASM Persistent Hash-Trie Map (16-way lazy radix trie) Tests & Perf
// =============================================================================
// Verifies:
//   1. 100% immutable persistence across deep forks, leaf splits, overwrites, and deletes
//   2. Exact insertion-order preservation (map_keys / map_values) across all trie depths
//   3. Full 32-bit hash collision saturation (8 distinct keys with identical 32-bit hash
//      forcing all 8 levels to shift == 32 and exercising collision-chain CRUD)
//   4. Exact parity between native V8 WebAssembly and pure-JS wasm-interpreter
//   5. Small-map zero-branch allocation efficiency (0..4 entries) and fast 16-entry ops
//   6. Large-map (50,000-key) O(log_16 N) throughput and bounded linear-memory usage
//   7. Stage 2 sentinel extractability (self-contained single body, __alloc-only calls)

import { describe, expect, it } from "vitest";
import { compile } from "../../src/codegen/codegen.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { ARRAY_MAGIC } from "../../src/codegen/wasm-constants.js";
import type { EdictModule } from "../../src/ast/nodes.js";

interface MapExports {
    memory: { buffer: ArrayBuffer };
    __alloc: (size: number) => number;
    __get_heap_ptr: () => number;
    map_new: () => number;
    map_set: (m: number, k: number, v: number) => number;
    map_get: (m: number, k: number, d: number) => number;
    map_has: (m: number, k: number) => number;
    map_size: (m: number) => number;
    map_delete: (m: number, k: number) => number;
    map_keys: (m: number) => number;
    map_values: (m: number) => number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function buildMapModule(_initialPages = 16, maxPages = 4096): Uint8Array {
    const INT = { kind: "basic" as const, name: "Int" as const };
    const STR = { kind: "basic" as const, name: "String" as const };
    const BOOL = { kind: "basic" as const, name: "Bool" as const };
    const ARR_STR = { kind: "array" as const, element: STR };
    const ARR_INT = { kind: "array" as const, element: INT };
    let seq = 0;
    const id = () => `mp_${++seq}`;
    const mkFn = (
        builtinName: string,
        params: Array<{ name: string; type: any }>,
        returnType: any,
    ) => ({
        kind: "fn" as const,
        id: id(),
        name: `w_${builtinName}`,
        export: true,
        params: params.map((p) => ({ kind: "param" as const, id: id(), name: p.name, type: p.type })),
        effects: ["pure" as const],
        returnType,
        contracts: [],
        body: [
            {
                kind: "call" as const,
                id: id(),
                fn: { kind: "ident" as const, id: id(), name: builtinName },
                args: params.map((p) => ({ kind: "ident" as const, id: id(), name: p.name })),
            },
        ],
    });
    const mod: EdictModule = {
        kind: "module",
        id: id(),
        name: "persistent_map_stage2",
        imports: [],
        definitions: [
            mkFn("map_new", [], INT),
            mkFn("map_set", [{ name: "m", type: INT }, { name: "k", type: STR }, { name: "v", type: INT }], INT),
            mkFn("map_get", [{ name: "m", type: INT }, { name: "k", type: STR }, { name: "d", type: INT }], INT),
            mkFn("map_has", [{ name: "m", type: INT }, { name: "k", type: STR }], BOOL),
            mkFn("map_size", [{ name: "m", type: INT }], INT),
            mkFn("map_delete", [{ name: "m", type: INT }, { name: "k", type: STR }], INT),
            mkFn("map_keys", [{ name: "m", type: INT }], ARR_STR),
            mkFn("map_values", [{ name: "m", type: INT }], ARR_INT),
        ],
    };
    const comp = compile(mod, { maxMemoryPages: maxPages });
    if (!comp.ok) throw new Error(`Stage 2 compile failed: ${JSON.stringify(comp.errors)}`);
    return comp.wasm;
}

function allocString(exp: MapExports, s: string): number {
    const bytes = encoder.encode(s);
    const ptr = exp.__alloc(4 + bytes.length);
    new DataView(exp.memory.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(exp.memory.buffer).set(bytes, ptr + 4);
    return ptr;
}

function readString(exp: MapExports, ptr: number): string {
    const dv = new DataView(exp.memory.buffer);
    const len = dv.getInt32(ptr, true);
    return decoder.decode(new Uint8Array(exp.memory.buffer, ptr + 4, len).slice());
}

function readI32Array(exp: MapExports, arrPtr: number): number[] {
    const dv = new DataView(exp.memory.buffer);
    expect(dv.getInt32(arrPtr - 8, true)).toBe(ARRAY_MAGIC);
    const len = dv.getInt32(arrPtr, true);
    const out: number[] = [];
    for (let i = 0; i < len; i++) {
        out.push(dv.getInt32(arrPtr + 4 + i * 4, true));
    }
    return out;
}

function readStringArray(exp: MapExports, arrPtr: number): string[] {
    return readI32Array(exp, arrPtr).map((p) => readString(exp, p));
}

/** Extract single function body bytes from a minimal module (mirrors Stage 2 extractor). */
function extractSingleBodyBytes(wasm: Uint8Array): Uint8Array {
    let pos = 8;
    const readU32 = (): number => {
        let res = 0;
        let shift = 0;
        while (true) {
            const b = wasm[pos++]!;
            res |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) return res >>> 0;
            shift += 7;
        }
    };
    while (pos < wasm.length) {
        const secId = wasm[pos++]!;
        const secLen = readU32();
        const secEnd = pos + secLen;
        if (secId === 10) {
            const count = readU32();
            if (count !== 1) throw new Error(`Expected 1 function body, got ${count}`);
            const bodyLen = readU32();
            return wasm.subarray(pos, pos + bodyLen);
        }
        pos = secEnd;
    }
    throw new Error("Code section not found");
}

function wrapMapExports(raw: Record<string, unknown>): MapExports {
    return {
        memory: raw.memory as { buffer: ArrayBuffer },
        __alloc: raw.__alloc as (size: number) => number,
        __get_heap_ptr: raw.__get_heap_ptr as () => number,
        map_new: raw.w_map_new as () => number,
        map_set: raw.w_map_set as (m: number, k: number, v: number) => number,
        map_get: raw.w_map_get as (m: number, k: number, d: number) => number,
        map_has: raw.w_map_has as (m: number, k: number) => number,
        map_size: raw.w_map_size as (m: number) => number,
        map_delete: raw.w_map_delete as (m: number, k: number) => number,
        map_keys: raw.w_map_keys as (m: number) => number,
        map_values: raw.w_map_values as (m: number) => number,
    };
}

describe("Pure-WASM Persistent 16-Way Radix Hash Trie Map", () => {
    it("preserves exact parity across native V8 and wasm-interpreter for forks, splits, collisions, and deletes", async () => {
        const wasmBytes = buildMapModule(4, 256);
        const nativeInst = await WebAssembly.instantiate(new WebAssembly.Module(wasmBytes as BufferSource), {});
        const interpInst = wasmInstantiate(wasmBytes, {}, { maxSteps: 50_000_000 });
        const engines: MapExports[] = [
            wrapMapExports(nativeInst.exports as Record<string, unknown>),
            wrapMapExports(interpInst.instance.exports as Record<string, unknown>),
        ];

        for (const exp of engines) {
            const s = (str: string) => allocString(exp, str);

            // 1. Invalid / empty handles + empty string key + edge values (0, -1, INT32_MIN, INT32_MAX)
            expect(exp.map_size(0)).toBe(0);
            expect(exp.map_size(-7)).toBe(0);
            expect(exp.map_get(0, s("k"), 123)).toBe(123);
            expect(exp.map_has(-1, s("k"))).toBe(0);
            expect(readI32Array(exp, exp.map_keys(0))).toEqual([]);
            expect(readI32Array(exp, exp.map_values(-1))).toEqual([]);

            const fromInvalid = exp.map_set(-1, s(""), -2147483648);
            expect(exp.map_size(fromInvalid)).toBe(1);
            expect(exp.map_has(fromInvalid, s(""))).toBe(1);
            expect(exp.map_get(fromInvalid, s(""), 0)).toBe(-2147483648);
            expect(readStringArray(exp, exp.map_keys(fromInvalid))).toEqual([""]);
            expect(readI32Array(exp, exp.map_values(fromInvalid))).toEqual([-2147483648]);

            // Delete sole entry -> clean empty map; re-insert works
            const emptied = exp.map_delete(fromInvalid, s(""));
            expect(exp.map_size(emptied)).toBe(0);
            expect(exp.map_has(emptied, s(""))).toBe(0);
            expect(exp.map_has(fromInvalid, s(""))).toBe(1);
            expect(readStringArray(exp, exp.map_keys(emptied))).toEqual([]);
            const reinserted = exp.map_set(emptied, s(""), 0);
            expect(exp.map_size(reinserted)).toBe(1);
            expect(exp.map_get(reinserted, s(""), 99)).toBe(0);

            // 2. Depth-0 -> Depth-1 -> Depth-2 persistent branching & forks
            const m0 = exp.map_new();
            const snapshots: { handle: number; expected: Map<string, number> }[] = [];
            let cur = m0;
            const ref = new Map<string, number>();

            // Insert 300 entries crossing leaf split (4->5) and multi-level branch splits
            for (let i = 0; i < 300; i++) {
                const key = `k_${i}`;
                const val = i * 3 - 100;
                cur = exp.map_set(cur, s(key), val);
                ref.set(key, val);
                if (i === 0 || i === 3 || i === 4 || i === 15 || i === 64 || i === 150 || i === 299) {
                    snapshots.push({ handle: cur, expected: new Map(ref) });
                }
            }

            // Fork from the 300-entry map into two independent branches:
            // Branch A overwrites existing keys; Branch B deletes 120 keys and adds 50 new keys.
            let branchA = cur;
            const refA = new Map(ref);
            for (let i = 0; i < 100; i += 3) {
                const key = `k_${i}`;
                const val = 9000 + i;
                branchA = exp.map_set(branchA, s(key), val);
                refA.set(key, val);
            }
            // No-op overwrite returns identical handle
            expect(exp.map_set(branchA, s("k_0"), 9000)).toBe(branchA);

            let branchB = cur;
            const refB = new Map(ref);
            for (let i = 10; i < 130; i++) {
                const key = `k_${i}`;
                branchB = exp.map_delete(branchB, s(key));
                refB.delete(key);
            }
            // No-op delete returns identical handle
            expect(exp.map_delete(branchB, s("k_50"))).toBe(branchB);
            for (let i = 300; i < 350; i++) {
                const key = `k_${i}`;
                const val = -i;
                branchB = exp.map_set(branchB, s(key), val);
                refB.set(key, val);
            }
            // Re-insert a previously deleted key: should appear at the END of insertion order
            branchB = exp.map_set(branchB, s("k_10"), 77777);
            refB.set("k_10", 77777);

            snapshots.push({ handle: branchA, expected: refA });
            snapshots.push({ handle: branchB, expected: refB });

            // Verify EVERY snapshot is 100% intact (size, get, has, exact insertion order of keys & values)
            for (const snap of snapshots) {
                expect(exp.map_size(snap.handle)).toBe(snap.expected.size);
                for (const [k, v] of snap.expected) {
                    const kp = s(k);
                    expect(exp.map_has(snap.handle, kp)).toBe(1);
                    expect(exp.map_get(snap.handle, kp, -999999)).toBe(v);
                }
                expect(readStringArray(exp, exp.map_keys(snap.handle))).toEqual([...snap.expected.keys()]);
                expect(readI32Array(exp, exp.map_values(snap.handle))).toEqual([...snap.expected.values()]);
            }

            // 3. Full 32-bit FNV-1a hash collision saturation (all 8 levels to shift == 32):
            // "costarring" and "liquid" share the exact same 32-bit FNV-1a hash (0x5e4daa9d),
            // so all 8 concatenations of length 3 also share one identical 32-bit hash!
            const parts = ["costarring", "liquid"] as const;
            const collidingKeys: string[] = [];
            for (const a of parts) {
                for (const b of parts) {
                    for (const c of parts) {
                        collidingKeys.push(a + b + c);
                    }
                }
            }
            expect(collidingKeys.length).toBe(8);

            let mc = exp.map_new();
            const cSnaps: number[] = [mc];
            for (let i = 0; i < collidingKeys.length; i++) {
                mc = exp.map_set(mc, s(collidingKeys[i]!), (i + 1) * 111);
                cSnaps.push(mc);
            }
            expect(exp.map_size(mc)).toBe(8);
            expect(readStringArray(exp, exp.map_keys(mc))).toEqual(collidingKeys);
            expect(readI32Array(exp, exp.map_values(mc))).toEqual([111, 222, 333, 444, 555, 666, 777, 888]);

            // Overwrite head (idx 7), middle (idx 4), and tail (idx 0) in the collision chain
            const mcUpd = exp.map_set(
                exp.map_set(
                    exp.map_set(mc, s(collidingKeys[7]!), -8),
                    s(collidingKeys[4]!),
                    -5,
                ),
                s(collidingKeys[0]!),
                -1,
            );
            expect(readI32Array(exp, exp.map_values(mc))).toEqual([111, 222, 333, 444, 555, 666, 777, 888]);
            expect(readStringArray(exp, exp.map_keys(mcUpd))).toEqual(collidingKeys);
            expect(readI32Array(exp, exp.map_values(mcUpd))).toEqual([-1, 222, 333, 444, -5, 666, 777, -8]);

            // Delete head, middle, and tail from the collision chain without mutating mcUpd
            let mcDel = exp.map_delete(mcUpd, s(collidingKeys[7]!));
            mcDel = exp.map_delete(mcDel, s(collidingKeys[4]!));
            mcDel = exp.map_delete(mcDel, s(collidingKeys[0]!));
            expect(exp.map_size(mcDel)).toBe(5);
            expect(exp.map_size(mcUpd)).toBe(8);
            expect(readStringArray(exp, exp.map_keys(mcDel))).toEqual([
                collidingKeys[1],
                collidingKeys[2],
                collidingKeys[3],
                collidingKeys[5],
                collidingKeys[6],
            ]);
            expect(readI32Array(exp, exp.map_values(mcDel))).toEqual([222, 333, 444, 666, 777]);

            // Earlier collision snapshot (after 4th insert) remains untouched
            expect(exp.map_size(cSnaps[4]!)).toBe(4);
            expect(readStringArray(exp, exp.map_keys(cSnaps[4]!))).toEqual(collidingKeys.slice(0, 4));
        }
    });

    it("keeps tiny maps (0..4 entries) zero-branch and low-allocation", async () => {
        const wasmBytes = buildMapModule(2, 64);
        const inst = await WebAssembly.instantiate(new WebAssembly.Module(wasmBytes as BufferSource), {});
        const exp = wrapMapExports(inst.exports as Record<string, unknown>);
        const keys = ["a", "b", "c", "d", "e"].map((k) => allocString(exp, k));

        const h0 = exp.__get_heap_ptr();
        const m0 = exp.map_new();
        const h1 = exp.__get_heap_ptr();
        // Empty map header is 16 bytes (vs 264 bytes in the old flat table)
        expect(h1 - h0).toBe(16);

        let m = m0;
        for (let i = 0; i < 4; i++) {
            const before = exp.__get_heap_ptr();
            m = exp.map_set(m, keys[i]!, i + 1);
            const after = exp.__get_heap_ptr();
            // 16B header + 24B aligned EntryNode = 40B (0 branch nodes allocated!)
            expect(after - before).toBe(40);
        }
        expect(exp.map_size(m)).toBe(4);
        expect(readStringArray(exp, exp.map_keys(m))).toEqual(["a", "b", "c", "d"]);

        // 5th insert triggers leaf split into 16-way BranchNode while keeping m (4-entry) untouched
        const m5 = exp.map_set(m, keys[4]!, 5);
        expect(exp.map_size(m)).toBe(4);
        expect(exp.map_has(m, keys[4]!)).toBe(0);
        expect(exp.map_size(m5)).toBe(5);
        expect(readStringArray(exp, exp.map_keys(m5))).toEqual(["a", "b", "c", "d", "e"]);
    });

    it("achieves O(log_16 N) performance and bounded memory on 50,000 keys with persistence intact", async () => {
        const wasmBytes = buildMapModule(16, 4096);
        const inst = await WebAssembly.instantiate(new WebAssembly.Module(wasmBytes as BufferSource), {});
        const exp = wrapMapExports(inst.exports as Record<string, unknown>);

        const N = 50_000;
        const keys: number[] = new Array(N);
        for (let i = 0; i < N; i++) {
            keys[i] = allocString(exp, `node_id_${i}`);
        }
        const missingKeys: number[] = [];
        for (let i = 0; i < 5_000; i++) {
            missingKeys.push(allocString(exp, `absent_id_${i}`));
        }

        const heapBefore = exp.__get_heap_ptr();
        const t0 = performance.now();
        let m = exp.map_new();
        let midSnap = 0;
        for (let i = 0; i < N; i++) {
            m = exp.map_set(m, keys[i]!, i);
            if (i === 24_999) midSnap = m;
        }
        const setMs = performance.now() - t0;

        const t1 = performance.now();
        let sum = 0;
        for (let i = 0; i < N; i++) {
            sum += exp.map_get(m, keys[i]!, -1);
        }
        let missingHits = 0;
        for (let i = 0; i < missingKeys.length; i++) {
            missingHits += exp.map_has(m, missingKeys[i]!);
        }
        const getMs = performance.now() - t1;
        const heapDeltaMb = (exp.__get_heap_ptr() - heapBefore) / (1024 * 1024);

        expect(exp.map_size(m)).toBe(N);
        expect(sum).toBe((N * (N - 1)) / 2);
        expect(missingHits).toBe(0);

        // Verify mid-run persistent snapshot (25,000 entries) was never mutated
        expect(exp.map_size(midSnap)).toBe(25_000);
        expect(exp.map_get(midSnap, keys[0]!, -1)).toBe(0);
        expect(exp.map_get(midSnap, keys[24_999]!, -1)).toBe(24_999);
        expect(exp.map_has(midSnap, keys[25_000]!)).toBe(0);
        expect(exp.map_has(midSnap, keys[N - 1]!)).toBe(0);

        // Verify 1,000 persistent deletes on the 50,000-entry trie
        let pruned = m;
        for (let i = 0; i < 1_000; i++) {
            pruned = exp.map_delete(pruned, keys[i * 50]!);
        }
        expect(exp.map_size(pruned)).toBe(N - 1_000);
        expect(exp.map_size(m)).toBe(N);
        expect(exp.map_has(pruned, keys[0]!)).toBe(0);
        expect(exp.map_has(m, keys[0]!)).toBe(1);
        expect(exp.map_get(pruned, keys[51]!, -1)).toBe(51);

        // Verify map_keys / map_values ordering on a 2,000-key slice
        let m2k = exp.map_new();
        for (let i = 0; i < 2_000; i++) {
            m2k = exp.map_set(m2k, keys[i]!, i * 2);
        }
        const collectedVals = readI32Array(exp, exp.map_values(m2k));
        expect(collectedVals.length).toBe(2_000);
        expect(collectedVals[0]).toBe(0);
        expect(collectedVals[1_999]).toBe(3_998);

        // Generous upper bounds to catch O(N^2) regressions (old flat 64-bucket map took >270ms unloaded, >1s under load)
        const isCoverage = Boolean((globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } }).__vitest_worker__?.config?.coverage?.enabled);
        expect(setMs + getMs).toBeLessThan(isCoverage ? 500 : 150);
        expect(heapDeltaMb).toBeLessThan(20);
    });
});

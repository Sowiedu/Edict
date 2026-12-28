// =============================================================================
// The compiler carries the type check of 2.3.0 unchanged
// =============================================================================
// `main` accepts every module that 2.3.0's `main` accepted (ADR 0004, "The verdict"). The checker
// infers more than 2.3.0's did and finds errors that 2.3.0 never looked for, so after an error of
// its own `main` asks 2.3.0's type check, and that verdict stands.
//
// That check is not rebuilt, it is kept: every definition of it that the compiler changed since
// 2.3.0 is still there under the name `v230_<name>`, and the rest is shared. This test compares
// each of them with a hash of 2.3.0's definition (tests/fixtures/stage2-check-2.3.0.json, written
// by scripts/pin-check-2.3.0.ts). Node ids do not count.
//
// A change to a shared definition fails here. Keep 2.3.0's version as `v230_<name>` (`V230_` for
// a record), point the kept definitions at it, and change the other one freely.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { builtinsHash, defHash, isKept, keptName, refsOf, type Def } from "../helpers/stage2-kept-check.js";

const pinned = JSON.parse(readFileSync("tests/fixtures/stage2-check-2.3.0.json", "utf8")) as { builtins: string; definitions: Record<string, string> };
const compiler = JSON.parse(readFileSync("bootstrap/compiler.edict.json", "utf8")) as { definitions: Def[] };
const defs = new Map(compiler.definitions.map((d) => [d.name, d]));
/** The one definition that is not 2.3.0's: it builds the environment the way 2.3.0 did and starts the check. */
const ENTRY = "v230_check";

describe("Stage 2: the type check of 2.3.0 is kept unchanged", () => {
    it("every definition that 2.3.0's type check reaches is 2.3.0's definition", () => {
        const kept = Object.keys(pinned.definitions).filter((name) => defs.has(keptName(name)));
        expect(kept.length).toBeGreaterThan(20);
        const changed = Object.entries(pinned.definitions).filter(([name, hash]) => {
            const def = defs.get(keptName(name)) ?? defs.get(name);
            return !def || defHash(def) !== hash;
        });
        expect(changed.map(([name]) => name)).toEqual([]);
    });

    it("a kept definition reaches only kept definitions and ones that are still 2.3.0's", () => {
        const stray: string[] = [];
        for (const def of compiler.definitions.filter((d) => isKept(d.name))) {
            if (def.name !== ENTRY && !(def.name.slice(5) in pinned.definitions)) stray.push(`${def.name} is not a definition of 2.3.0's check`);
            for (const ref of refsOf(def, (n) => defs.has(n))) {
                if (isKept(ref)) continue;
                if (defs.has(keptName(ref))) stray.push(`${def.name} -> ${ref}, and not ${keptName(ref)}`);
                else if (pinned.definitions[ref] !== defHash(defs.get(ref)!)) stray.push(`${def.name} -> ${ref}, which is not 2.3.0's`);
            }
        }
        expect(stray).toEqual([]);
        expect([...refsOf(defs.get(ENTRY)!, (n) => defs.has(n))]).toContain("v230_v3_tc_defs");
    });

    it("the builtin signatures that it reads are 2.3.0's", () => {
        expect(builtinsHash(defs.get("v3_env_of")!, 5)).toBe(pinned.builtins);
    });
});

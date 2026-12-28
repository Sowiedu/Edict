// Pins the type check of release 2.3.0: writes tests/fixtures/stage2-check-2.3.0.json.
//
//   npx tsx scripts/pin-check-2.3.0.ts
//
// One hash per definition that 2.3.0's type check can reach, and one for its builtin signature
// table. stage2-kept-check.test.ts compares the compiler with them. The source comes from git
// history (commit 7d022c3), so this script needs a full clone; the test does not. The output
// never changes: 2.3.0 is released.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { ROOTS, builtinsHash, defHash, refsOf, type Def } from "../tests/helpers/stage2-kept-check.js";

const BASELINE = "7d022c3"; // release 2.3.0
const source = JSON.parse(execFileSync("git", ["show", `${BASELINE}:bootstrap/compiler.edict.json`], { maxBuffer: 1 << 26, encoding: "utf8" })) as { definitions: Def[] };
const defs = new Map(source.definitions.map((d) => [d.name, d]));
const reach = new Set<string>();
const todo = [...ROOTS];
while (todo.length > 0) {
    const name = todo.pop()!;
    if (reach.has(name)) continue;
    reach.add(name);
    todo.push(...refsOf(defs.get(name)!, (n) => defs.has(n)));
}
const definitions = Object.fromEntries([...reach].sort().map((name) => [name, defHash(defs.get(name)!)]));
// A row of the table is [name, arity, parameter types, result type, effect]. 2.3.0 reads no more.
const builtins = builtinsHash(defs.get("check_module_v3_post")!, 5);
writeFileSync("tests/fixtures/stage2-check-2.3.0.json", JSON.stringify({ builtins, definitions }, null, 2) + "\n");
console.log(`tests/fixtures/stage2-check-2.3.0.json: ${reach.size} definitions`);

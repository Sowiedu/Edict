// Packs the modules recorded by EDICT_TYPE_CORPUS into tests/fixtures/stage2-type-corpus.json.br.
// Keeps single modules that check() accepts; the parity test compares checker types on them.
//   mkdir -p /tmp/corpus && EDICT_TYPE_CORPUS=/tmp/corpus npx vitest run
//   npx tsx scripts/pack-type-corpus.ts /tmp/corpus
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { brotliCompressSync } from "node:zlib";
import { check } from "../src/check.js";

const dir = process.argv[2];
if (!dir) throw new Error("usage: pack-type-corpus.ts <dir>");
const kept: unknown[] = [];
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    let ast: unknown;
    try { ast = JSON.parse(readFileSync(`${dir}/${f}`, "utf8")); } catch { continue; }
    if (Array.isArray(ast)) continue;
    const ck = await check(ast);
    if (ck.ok) kept.push(ck.module);
}
writeFileSync("tests/fixtures/stage2-type-corpus.json.br", brotliCompressSync(JSON.stringify(kept)));
console.log(`kept ${kept.length} modules`);

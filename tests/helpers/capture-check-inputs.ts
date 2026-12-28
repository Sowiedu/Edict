// Records every module the test suite passes to check() into $EDICT_TYPE_CORPUS, one file per
// distinct module. Loaded only when that variable is set (see vitest.config.ts); the files feed
// scripts/pack-type-corpus.ts, which builds the Stage 2 type-parity corpus.
import { vi } from "vitest";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

vi.mock("../../src/check.js", async (importOriginal) => {
    const orig = await importOriginal<typeof import("../../src/check.js")>();
    return {
        ...orig,
        check: async (ast: unknown) => {
            const text = JSON.stringify(ast);
            const name = createHash("sha1").update(text).digest("hex").slice(0, 16);
            writeFileSync(`${process.env.EDICT_TYPE_CORPUS}/${name}.json`, text);
            return orig.check(ast);
        },
    };
});

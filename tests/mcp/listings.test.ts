// =============================================================================
// MCP listing staleness guard
// =============================================================================
// server.json (MCP registry), llms.txt, and README.md tell agents what the
// server offers. They must match the registered tools, prompts, and resources.
// Fix server.json drift with `npm run sync-server-json`; edit the docs by hand.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ALL_TOOLS } from "../../src/mcp/tools/index.js";
import { ALL_PROMPTS } from "../../src/mcp/prompt-defs/index.js";
import { ALL_RESOURCES } from "../../src/mcp/resources/index.js";

const root = resolve(__dirname, "../..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const server = JSON.parse(readFileSync(resolve(root, "server.json"), "utf8"));

describe("server.json", () => {
    it("matches the package version", () => {
        expect(server.version).toBe(pkg.version);
        const npmPkg = server.packages.find((p: { identifier: string }) => p.identifier === pkg.name);
        expect(npmPkg.version).toBe(pkg.version);
    });

    it("lists every registered tool, prompt, and resource", () => {
        expect(server.tools).toEqual(ALL_TOOLS.map(t => ({ name: t.name, description: t.description })));
        expect(server.prompts).toEqual(ALL_PROMPTS.map(p => ({ name: p.name, description: p.description })));
        expect(server.resources).toEqual(ALL_RESOURCES.map(r => ({ uri: r.uri, description: r.description })));
    });
});

describe.each(["llms.txt", "README.md"])("%s", (file) => {
    const text = readFileSync(resolve(root, file), "utf8");

    it("mentions every registered tool and resource", () => {
        const missing = [
            ...ALL_TOOLS.map(t => t.name),
            ...ALL_RESOURCES.map(r => r.uri),
        ].filter(name => !text.includes(`\`${name}\``));
        expect(missing).toEqual([]);
    });
});

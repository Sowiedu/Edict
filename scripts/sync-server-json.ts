/**
 * Sync server.json from package.json and the MCP registrations.
 *
 * Rewrites the version fields and the tools, prompts, and resources lists,
 * so the MCP registry metadata never goes stale. Run as part of the build
 * pipeline. tests/mcp/server-json.test.ts fails when the file drifts.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_TOOLS } from "../src/mcp/tools/index.js";
import { ALL_PROMPTS } from "../src/mcp/prompt-defs/index.js";
import { ALL_RESOURCES } from "../src/mcp/resources/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const serverJsonPath = resolve(root, "server.json");
const before = readFileSync(serverJsonPath, "utf8");
const server = JSON.parse(before);

server.version = pkg.version;
for (const p of server.packages ?? []) {
    if (p.identifier === pkg.name) p.version = pkg.version;
}
server.tools = ALL_TOOLS.map(t => ({ name: t.name, description: t.description }));
server.prompts = ALL_PROMPTS.map(p => ({ name: p.name, description: p.description }));
server.resources = ALL_RESOURCES.map(r => ({ uri: r.uri, description: r.description }));

const after = JSON.stringify(server, null, 2) + "\n";
if (after !== before) {
    writeFileSync(serverJsonPath, after);
    console.log(`✅ server.json synced (version ${pkg.version}, ${ALL_TOOLS.length} tools)`);
} else {
    console.log(`✅ server.json already in sync`);
}

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { examplesTool } from "../../src/mcp/tools/examples.js";
import { emitBridgeTool } from "../../src/mcp/tools/emit_bridge.js";
import { handleCompile, handleExamples, handleNamedExample, handleEmitBridge } from "../../src/mcp/handlers.js";
import { conditionalGet } from "../../examples/conditional-get.host.mjs";

async function loadExample(name: string, asyncHostImports = false) {
    const input = z.object(examplesTool.schema).parse({ name });
    const result = await examplesTool.handler(input, {});
    const payload = JSON.parse((result.content[0] as { text: string }).text);
    expect(payload.count).toBe(1);
    expect(payload).not.toHaveProperty("schemaSnippet");
    const [example] = payload.examples;
    expect(example.name).toBe(name);
    expect(example.ast.k).toBe("mod");
    const args = z.object(emitBridgeTool.schema).parse({ ast: example.ast, asyncHostImports });
    const bridge = await emitBridgeTool.handler(args, {});
    const { bridgeTs } = JSON.parse((bridge.content[0] as { text: string }).text);
    const { code } = transformSync(bridgeTs, { loader: "ts", format: "cjs", target: "es2022" });
    const mod = { exports: {} as Record<string, Function> };
    new Function("exports", "module", code)(mod.exports, mod);
    const compiled = await handleCompile(example.ast);
    expect(compiled.errors).toBeUndefined();
    const wasm = new WebAssembly.Module(Buffer.from(compiled.wasm!, "base64"));
    if (!asyncHostImports) expect(WebAssembly.Module.imports(wasm)).toEqual([]);
    return { ...mod.exports, wasm, example };
}

describe("compact MCP examples", () => {
    it("keeps the full catalog intact and matches only exact names", () => {
        const catalog = handleExamples();
        const full = catalog.examples.find(e => e.name === "conditional-get");
        expect(full?.ast).toMatchObject({ kind: "module" });
        expect(catalog.schemaSnippet).toBeDefined();
        expect(handleNamedExample("../examples/conditional-get")).toEqual({ count: 0, examples: [] });
        expect(handleNamedExample("missing")).toEqual({ count: 0, examples: [] });
        expect(handleNamedExample("multi-module").examples[0]).toMatchObject({ isMultiModule: true });
    });

    it("builds two string indexes and resolves a batch with exact and normalized duplicates", async () => {
        const { loadBridgeSync, wasm } = await loadExample("string-index");
        const { lookup } = loadBridgeSync(wasm);
        const rows = Array.from({ length: 530 }, (_, value) => ({ key: "Key" + value, value }));
        rows.push({ key: "Key0", value: 999 }, { key: "KEY0", value: 888 });
        expect(lookup(rows, ["Key0", "KEY0", " key0 ", "key529", "absent"])).toEqual([999, 888, 0, 529, -1]);
        expect(lookup([], ["unknown"])).toEqual([-1]);
    });

    it("takes the last positive capture from the first pattern with a valid value", async () => {
        const { loadBridgeSync, wasm } = await loadExample("capture-priority");
        const { extract } = loadBridgeSync(wasm);
        expect(extract("Revision=1 REVISION = 32 revision=0 rev: 99")).toBe(32);
        expect(extract("revision=0 rev:4 rev: 21")).toBe(21);
        expect(extract("no match")).toBe(0);
    });

    it("uses the async bridge for a conditional GET and reuses the cached body on 304", async () => {
        const { loadAsyncBridge, wasm, example } = await loadExample("conditional-get", true);
        expect(loadAsyncBridge).toBeTypeOf("function");
        expect(example.hostModule).toBe(readFileSync(new URL("../../examples/conditional-get.host.mjs", import.meta.url), "utf8"));
        const sync = await handleEmitBridge(example.ast);
        expect(sync.bridgeTs).not.toContain("loadAsyncBridge");
        const seen: (string | undefined)[] = [];
        const server = createServer((req, res) => {
            if (req.url === "/stall") return;
            if (req.url === "/uncached") return res.writeHead(304).end();
            if (req.url === "/error") return res.writeHead(503).end("unavailable");
            const tag = req.headers["if-none-match"];
            seen.push(tag);
            if (tag) res.writeHead(304).end();
            else res.writeHead(200, { etag: 'W/"v1"' }).end("sample");
        });
        server.listen(0, "127.0.0.1");
        try {
            await once(server, "listening");
            const addr = server.address();
            if (!addr || typeof addr === "string") throw new Error("missing test address");
            const url = "http://127.0.0.1:" + addr.port;
            const app = await loadAsyncBridge(wasm, conditionalGet(url));
            const first = await app.refresh("", "");
            expect(first).toEqual({ status: 200, etag: 'W/"v1"', body: "sample" });
            expect(await app.refresh(first.etag, first.body)).toEqual({ ...first, status: 304 });
            expect(seen).toEqual([undefined, 'W/"v1"']);
            const uncached = await loadAsyncBridge(wasm, conditionalGet(url + "/uncached"));
            await expect(uncached.refresh("", "")).rejects.toThrow("unexpected_304");
            const unavailable = await loadAsyncBridge(wasm, conditionalGet(url + "/error"));
            expect(await unavailable.refresh(first.etag, first.body)).toMatchObject({ status: 503, body: "unavailable" });
            const slow = await loadAsyncBridge(wasm, conditionalGet(url + "/stall", 25));
            await expect(slow.refresh("", "")).rejects.toMatchObject({ name: "TimeoutError" });
        } finally {
            server.close();
            server.closeAllConnections();
        }
    });
});

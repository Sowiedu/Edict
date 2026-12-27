import { z } from "zod";
import type { EdictMcpTool } from "../tool-types.js";
import { handleEmitBridge } from "../handlers.js";

export const emitBridgeTool: EdictMcpTool = {
    name: "edict_emit_bridge",
    description: "Check an Edict AST and generate a zero-dependency TypeScript bridge with embedded ABI hash and export drift guards, plus the structured ABI manifest.",
    schema: {
        ast: z.any().describe("The Edict JSON AST (full or compact format) to emit a TypeScript bridge for"),
        asyncHostImports: z.boolean().optional().describe("Emit loadAsyncBridge for modules with host imports. Handlers can return promises. Requires WebAssembly JSPI at runtime. Has no effect on modules without host imports. Defaults to false."),
        defaultAutoResetHeap: z.boolean().optional().describe("Default value for autoResetHeap in generated bridge (default: true)"),
        bridgeInterfaceName: z.string().optional().describe("Name of the generated TypeScript bridge interface (default: EdictBridge)"),
        target: z.enum(["default", "workers"]).optional().describe("Target runtime for generated bridge: 'default' (Node/browser/Deno/Bun) or 'workers' (Cloudflare Workers/workerd, static WebAssembly.Module only)"),
        borrowHostImportBytes: z.boolean().optional().describe("When true, synchronous host import handlers receive zero-copy borrowed Uint8Array views over WASM linear memory for Bytes parameters instead of independent copies (default: false)"),
    },
    handler: async ({ ast, asyncHostImports, defaultAutoResetHeap, bridgeInterfaceName, target, borrowHostImportBytes }) => {
        const result = await handleEmitBridge(ast, {
            ...(asyncHostImports !== undefined ? { asyncHostImports } : {}),
            ...(defaultAutoResetHeap !== undefined ? { defaultAutoResetHeap } : {}),
            ...(bridgeInterfaceName !== undefined ? { bridgeInterfaceName } : {}),
            ...(target !== undefined ? { target } : {}),
            ...(borrowHostImportBytes !== undefined ? { borrowHostImportBytes } : {}),
        });
        if (result.ok) {
            return {
                content: [
                    {
                        type: "text" as const,
                        text: JSON.stringify(
                            {
                                ok: true,
                                bridgeTs: result.bridgeTs,
                                abiManifest: result.abiManifest,
                            },
                            null,
                            2,
                        ),
                    },
                ],
            };
        }
        return {
            content: [
                { type: "text" as const, text: JSON.stringify({ errors: result.errors }, null, 2) },
            ],
            isError: true,
        };
    },
};

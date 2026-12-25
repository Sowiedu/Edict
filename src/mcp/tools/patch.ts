import { z } from "zod";
import type { EdictMcpTool } from "../tool-types.js";
import { handlePatch } from "../handlers.js";

export const patchTool: EdictMcpTool = {
    name: "edict_patch",
    description: "Apply surgical patches to an Edict AST by nodeId (replace/delete/insert) or by module definition name (upsert_def/delete_def), then run the full check pipeline. Use this to fix or update definitions without resubmitting the entire AST.",
    schema: {
        ast: z.any().describe("The base Edict JSON AST (full or compact format) to patch"),
        patches: z.array(z.object({
            nodeId: z.string().optional().describe("ID of the target AST node (required for replace/delete/insert; optional for upsert_def/delete_def)"),
            op: z.enum(["replace", "delete", "insert", "upsert_def", "delete_def"]).describe("Operation: replace a field, delete a node, insert into an array, upsert_def to replace/append a named module definition, or delete_def to remove a named module definition"),
            name: z.string().optional().describe("Definition name (for upsert_def and delete_def)"),
            field: z.string().optional().describe("Field name (required for replace/insert)"),
            value: z.any().optional().describe("New value (required for replace/insert/upsert_def; compact format supported)"),
            index: z.number().optional().describe("Array index for insert (defaults to end)"),
        })).describe("Array of patches to apply"),
        returnAst: z.boolean().optional().default(false).describe("Include the patched AST in the response (costs tokens, off by default)"),
        format: z.enum(["compact", "full"]).optional().default("full").describe("Output AST format when returnAst is true: 'full' (default) or 'compact'"),
    },
    handler: async ({ ast, patches, returnAst, format }) => {
        const result = await handlePatch(ast, patches, returnAst, format);
        if (result.ok) {
            const response: Record<string, unknown> = { ok: true };
            if (result.patchedAst) response.patchedAst = result.patchedAst;
            return {
                content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }],
            };
        } else {
            return {
                content: [
                    { type: "text" as const, text: JSON.stringify({ errors: result.errors }, null, 2) },
                ],
                isError: true,
            };
        }
    },
};

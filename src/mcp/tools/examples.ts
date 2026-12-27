import { z } from "zod";
import type { EdictMcpTool } from "../tool-types.js";
import { handleExamples, handleNamedExample } from "../handlers.js";

export const examplesTool: EdictMcpTool = {
    name: "edict_examples",
    description: "Return all example ASTs and the schema, or select one compact AST by name.",
    schema: {
        name: z.string().optional().describe("Exact example name without .edict.json, e.g. string-index, capture-priority or conditional-get. Includes hostModule if present. Unknown names return count 0."),
    },
    handler: async ({ name } = {}) => {
        if (name !== undefined) {
            return { content: [{ type: "text" as const, text: JSON.stringify(handleNamedExample(name)) }] };
        }
        const result = handleExamples();
        return {
            content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
    },
};

// =============================================================================
// Build Unified Zero-Node Standalone WASI & Cranelift AOT Edict CLI + MCP Binary
// =============================================================================
// Statically links five Stage-2-compiled pure-WASM modules plus a pure-WASM
// WASI Preview 1 runtime into one self-contained standalone binary
// (`dist/edict.wasm` + Cranelift AOT `dist/edict.cwasm`):
//   0. Stage 2 self-hosted compiler (`dist/compiler.wasm`)             -> memory 0, table 0
//   1. Pure-Edict WAT disassembler (`bootstrap/wat-disassembler.edict.json`, 0 imports)
//                                                                      -> memory 1, table 1
//   2. Pure-Edict AST tooling (`bootstrap/edict-tools.edict.json`, 0 imports:
//      `edict_lint`, `edict_patch`, `edict_compose`)                   -> memory 2, table 2
//   3. Pure-Edict CLI + MCP JSON-RPC 2.0 dispatcher (only `__edict_bridge.*` imports)
//                                                                      -> memory 3, table 3
//   4. Pure-Edict Bridge Generator (`bootstrap/edict-bridge-gen.edict.json`, 0 imports:
//      `emit_bridge`)                                                  -> memory 4, table 4
//   5. Pure-WASM WASI Preview 1 runtime + cross-memory bridges + `_start` argv router
//
// Guarantees:
//   - ZERO JavaScript / `host.*` imports
//   - ONLY `wasi_snapshot_preview1` imports (`args_get`, `args_sizes_get`,
//     `fd_read`, `fd_write`, `proc_exit`)
//   - Native Cranelift AOT binary (`dist/edict.cwasm`) via `wasmtime compile -O opt-level=2`
//   - Subcommands:
//       version
//       check
//       compile [--checked] [--raw-wasm] [--wat]
//       lint
//       patch
//       compose
//       bridge [--target default|workers]
//       mcp  (8 tools: edict_version, edict_validate, edict_check, edict_compile,
//             edict_lint, edict_patch, edict_compose, edict_emit_bridge)
//
// Usage:
//   npx tsx scripts/build-edict-cli.ts

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
    BinaryOperator,
    EdictModule,
    Expression,
    FunctionDef,
    Param,
} from "../src/ast/nodes.js";
import type { TypeExpr } from "../src/ast/types.js";
import type { EdictHostAdapter } from "../src/codegen/host-adapter.js";
import type { RuntimeState } from "../src/builtins/host-helpers.js";
import { createHostImports } from "../src/builtins/registry.js";
import * as binaryen from "../src/codegen/wasm-encoder.js";

// =============================================================================
// 1. Pure-Edict Unified CLI + MCP JSON-RPC 2.0 Dispatcher AST
// =============================================================================

const TInt: TypeExpr = { kind: "basic", name: "Int" };
const TBool: TypeExpr = { kind: "basic", name: "Bool" };
const TStr: TypeExpr = { kind: "basic", name: "String" };

function buildUnifiedMcpToolDefinitions(): unknown[] {
    return [
        {
            name: "edict_version",
            description: "Return Edict compiler version and standalone WASI AOT runtime metadata.",
            inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
            },
        },
        {
            name: "edict_validate",
            description: "Validate an Edict AST JSON (compact or full, v1.0 or v1.1) via the Stage 2 self-hosted compiler.",
            inputSchema: {
                type: "object",
                properties: {
                    ast: {
                        description: "The Edict JSON AST to validate (module object, multi-module array, or JSON string).",
                    },
                },
                required: ["ast"],
            },
        },
        {
            name: "edict_check",
            description: "Run full Stage 2 checking (validate, resolve, typecheck, effects, native SMT contracts) on an Edict AST JSON.",
            inputSchema: {
                type: "object",
                properties: {
                    ast: {
                        description: "The Edict JSON AST to check (single module object, multi-module array, or JSON string).",
                    },
                    modules: {
                        type: "array",
                        description: "Optional array of Edict module ASTs for multi-module checking.",
                    },
                },
            },
        },
        {
            name: "edict_compile",
            description: "Compile an Edict AST JSON via Stage 2 to WebAssembly (base64 + sizeBytes), with optional pure-Edict WAT disassembly when emitWat is true.",
            inputSchema: {
                type: "object",
                properties: {
                    ast: {
                        description: "The Edict JSON AST to compile (single module object, multi-module array, or JSON string).",
                    },
                    modules: {
                        type: "array",
                        description: "Optional array of Edict module ASTs for multi-module compilation.",
                    },
                    emitWat: {
                        type: "boolean",
                        description: "When true, include WAT disassembly generated by the pure-Edict wat-disassembler.",
                    },
                    checked: {
                        type: "boolean",
                        description: "When true, skip redundant checking and compile pre-checked AST directly.",
                    },
                },
            },
        },
        {
            name: "edict_lint",
            description: "Run non-blocking pure-Edict lint analysis on an Edict AST and return structured quality warnings.",
            inputSchema: {
                type: "object",
                properties: {
                    ast: {
                        description: "The Edict JSON AST to lint (module object or JSON string).",
                    },
                },
                required: ["ast"],
            },
        },
        {
            name: "edict_patch",
            description: "Apply surgical AST patches by nodeId or definition name using pure-Edict edict_patch.",
            inputSchema: {
                type: "object",
                properties: {
                    ast: {
                        description: "The base Edict JSON AST to patch (module object or JSON string).",
                    },
                    patches: {
                        type: "array",
                        description: "Array of patch operations (replace, delete, insert, insert_before, insert_after, upsert_def, delete_def).",
                    },
                    returnAst: {
                        type: "boolean",
                        description: "Whether to include the patched AST in the response (defaults to true).",
                    },
                },
                required: ["ast", "patches"],
            },
        },
        {
            name: "edict_compose",
            description: "Compose multiple Edict program fragments into a single unified module using pure-Edict edict_compose.",
            inputSchema: {
                type: "object",
                properties: {
                    fragments: {
                        type: "array",
                        description: "Array of Edict fragment or module ASTs to compose.",
                    },
                    moduleName: {
                        type: "string",
                        description: "Optional name for the composed module (default: 'composed').",
                    },
                    moduleId: {
                        type: "string",
                        description: "Optional ID for the composed module (default: 'mod-composed-001').",
                    },
                },
                required: ["fragments"],
            },
        },
        {
            name: "edict_emit_bridge",
            description: "Generate a zero-dependency TypeScript bridge with embedded ABI hash and export drift guards using pure-Edict emit_bridge.",
            inputSchema: {
                type: "object",
                properties: {
                    module: {
                        description: "The Edict module JSON AST to emit a TypeScript bridge for (module object or JSON string).",
                    },
                    ast: {
                        description: "Alias for module: the Edict module JSON AST (module object or JSON string).",
                    },
                    target: {
                        type: "string",
                        enum: ["default", "workers"],
                        description: "Target runtime for generated bridge: 'default' (Node/browser/Deno/Bun) or 'workers' (Cloudflare Workers/workerd, static WebAssembly.Module only).",
                    },
                },
            },
        },
    ];
}

/**
 * Construct the pure-Edict unified CLI + MCP JSON-RPC 2.0 handler AST.
 * Compiled standalone by Stage 2 so JSON parsing, MCP routing across all 8
 * tools, WAT JSON formatting, and CLI `patch` envelope parsing execute in
 * pure WebAssembly with ONLY `__edict_bridge.*` cross-memory calls.
 */
export function buildCliMcpHandlerAst(version: string): EdictModule {
    let seq = 0;
    const uid = (p: string): string => `ecli_${p}_${++seq}`;
    const lit = (value: number | boolean | string): Expression => ({ kind: "literal", id: uid("lit"), value });
    const id = (name: string): Expression => ({ kind: "ident", id: uid("id"), name });
    const bin = (op: BinaryOperator, left: Expression, right: Expression): Expression => ({
        kind: "binop",
        id: uid("bin"),
        op,
        left,
        right,
    });
    const not_ = (operand: Expression): Expression => ({
        kind: "unop",
        id: uid("un"),
        op: "not",
        operand,
    });
    const call = (fn: string, args: Expression[]): Expression => ({
        kind: "call",
        id: uid("call"),
        fn: id(fn),
        args,
    });
    const let_ = (name: string, type: TypeExpr, value: Expression): Expression => ({
        kind: "let",
        id: uid("let"),
        name,
        type,
        value,
    });
    const if_ = (condition: Expression, thenBranch: Expression[], elseBranch: Expression[]): Expression => ({
        kind: "if",
        id: uid("if"),
        condition,
        then: thenBranch,
        else: elseBranch,
    });
    const param = (name: string, type: TypeExpr): Param => ({
        kind: "param",
        id: uid("p"),
        name,
        type,
    });
    const strCat = (...parts: Expression[]): Expression => {
        if (parts.length === 0) return lit("");
        let acc = parts[0]!;
        for (let i = 1; i < parts.length; i++) {
            acc = call("string_concat", [acc, parts[i]!]);
        }
        return acc;
    };
    const fnDef = (
        name: string,
        params: Array<[string, TypeExpr]>,
        returnType: TypeExpr,
        effects: Array<"pure" | "io">,
        body: Expression[],
        exported = false,
    ): FunctionDef => ({
        kind: "fn",
        id: uid("fn"),
        name,
        ...(exported ? { export: true } : {}),
        params: params.map(([pn, pt]) => param(pn, pt)),
        effects,
        returnType,
        contracts: [],
        body,
    });

    const cliVersionJson = JSON.stringify({
        version,
        runtime: "wasi-aot-self-hosted",
        zeroNode: true,
        zeroTs: true,
    });
    const initResultJson = JSON.stringify({
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: {
            name: "edict-wasi-cli",
            version,
        },
    });
    const toolsListResultJson = JSON.stringify({
        tools: buildUnifiedMcpToolDefinitions(),
    });
    const mcpVersionPayloadJson = JSON.stringify({
        version,
        schemaVersion: "1.1",
        runtime: "wasi-aot-self-hosted",
        zeroNode: true,
        zeroTs: true,
        compiler: "stage2-self-hosted-wasm",
        disassembler: "pure-edict-wat-disassembler",
        tools: "pure-edict-tools",
        bridgeGen: "pure-edict-bridge-gen",
    });

    const validationErrorCodes = [
        "invalid_json",
        "invalid_module",
        "unsupported_schema_version",
        "missing_field",
        "invalid_field_type",
        "unknown_node_kind",
        "invalid_basic_type_name",
        "invalid_effect",
        "conflicting_effects",
        "invalid_operator",
        "duplicate_id",
        "duplicate_definition",
    ];
    let isValErrExpr: Expression = lit(false);
    for (let i = validationErrorCodes.length - 1; i >= 0; i--) {
        isValErrExpr = bin("or", bin("==", id("code"), lit(validationErrorCodes[i]!)), isValErrExpr);
    }

    // 1. parse_json_opt(s: String) -> Int (JSON handle or -1)
    const fnParseJson = fnDef("parse_json_opt", [["s", TStr]], TInt, ["pure"], [
        {
            kind: "match",
            id: uid("match"),
            target: call("json_parse", [id("s")]),
            arms: [
                {
                    kind: "arm",
                    id: uid("arm"),
                    pattern: { kind: "constructor", name: "Ok", fields: [{ kind: "binding", name: "h" }] },
                    body: [id("h")],
                },
                {
                    kind: "arm",
                    id: uid("arm"),
                    pattern: { kind: "constructor", name: "Err", fields: [{ kind: "wildcard" }] },
                    body: [lit(-1)],
                },
            ],
        },
    ]);

    // 2. json_node_to_json_str(node: Int) -> String (unwrap if already a JSON string)
    const fnNodeToJsonStr = fnDef("json_node_to_json_str", [["node", TInt]], TStr, ["pure"], [
        if_(
            bin("<", id("node"), lit(0)),
            [lit("")],
            [
                if_(
                    bin("==", call("json_kind", [id("node")]), lit("string")),
                    [call("json_str", [id("node")])],
                    [call("json_to_string", [id("node")])],
                ),
            ],
        ),
    ]);

    // 3. is_validation_error(code: String) -> Bool
    const fnIsValidationErr = fnDef("is_validation_error", [["code", TStr]], TBool, ["pure"], [
        isValErrExpr,
    ]);

    // 4. is_result_ok(rawJson: String) -> Bool
    const fnIsResultOk = fnDef("is_result_ok", [["rawJson", TStr]], TBool, ["pure"], [
        let_("h", TInt, call("parse_json_opt", [id("rawJson")])),
        if_(
            bin(
                "and",
                bin(">=", id("h"), lit(0)),
                bin(
                    "and",
                    bin("==", call("json_kind", [id("h")]), lit("object")),
                    call("json_has", [id("h"), lit("ok")]),
                ),
            ),
            [
                let_("okField", TInt, call("json_field", [id("h"), lit("ok")])),
                bin(
                    "and",
                    bin("==", call("json_kind", [id("okField")]), lit("bool")),
                    call("json_bool", [id("okField")]),
                ),
            ],
            [lit(false)],
        ),
    ]);

    // 5. jsonrpc_result(idNode: Int, resultJson: String) -> String
    const fnJsonRpcResult = fnDef(
        "jsonrpc_result",
        [["idNode", TInt], ["resultJson", TStr]],
        TStr,
        ["pure"],
        [
            let_("idJson", TStr, if_(bin("<", id("idNode"), lit(0)), [lit("null")], [call("json_to_string", [id("idNode")])])),
            strCat(lit("{\"jsonrpc\":\"2.0\",\"id\":"), id("idJson"), lit(",\"result\":"), id("resultJson"), lit("}")),
        ],
    );

    // 6. jsonrpc_error(idNode: Int, code: Int, message: String) -> String
    const fnJsonRpcError = fnDef(
        "jsonrpc_error",
        [["idNode", TInt], ["code", TInt], ["message", TStr]],
        TStr,
        ["pure"],
        [
            let_("idJson", TStr, if_(bin("<", id("idNode"), lit(0)), [lit("null")], [call("json_to_string", [id("idNode")])])),
            let_("e0", TInt, call("json_obj_new", [])),
            let_("e1", TInt, call("json_obj_set", [id("e0"), lit("code"), call("json_from_int", [id("code")])])),
            let_("e2", TInt, call("json_obj_set", [id("e1"), lit("message"), call("json_from_str", [id("message")])])),
            strCat(
                lit("{\"jsonrpc\":\"2.0\",\"id\":"),
                id("idJson"),
                lit(",\"error\":"),
                call("json_to_string", [id("e2")]),
                lit("}"),
            ),
        ],
    );

    // 7. mcp_tool_response(textPayload: String, isErr: Bool) -> String
    const fnToolResponse = fnDef(
        "mcp_tool_response",
        [["textPayload", TStr], ["isErr", TBool]],
        TStr,
        ["pure"],
        [
            let_("item0", TInt, call("json_obj_new", [])),
            let_("item1", TInt, call("json_obj_set", [id("item0"), lit("type"), call("json_from_str", [lit("text")])])),
            let_("item2", TInt, call("json_obj_set", [id("item1"), lit("text"), call("json_from_str", [id("textPayload")])])),
            let_("arr0", TInt, call("json_arr_new", [])),
            let_("arr1", TInt, call("json_arr_push", [id("arr0"), id("item2")])),
            let_("res0", TInt, call("json_obj_new", [])),
            let_("res1", TInt, call("json_obj_set", [id("res0"), lit("content"), id("arr1")])),
            let_("res2", TInt, if_(
                id("isErr"),
                [call("json_obj_set", [id("res1"), lit("isError"), call("json_from_bool", [lit(true)])])],
                [id("res1")],
            )),
            call("json_to_string", [id("res2")]),
        ],
    );

    // 8. extract_ast_json(argsNode: Int) -> String
    const fnExtractAstJson = fnDef("extract_ast_json", [["argsNode", TInt]], TStr, ["pure"], [
        if_(
            bin("or", bin("<", id("argsNode"), lit(0)), bin("!=", call("json_kind", [id("argsNode")]), lit("object"))),
            [lit("")],
            [
                if_(
                    call("json_has", [id("argsNode"), lit("ast")]),
                    [call("json_node_to_json_str", [call("json_field", [id("argsNode"), lit("ast")])])],
                    [
                        if_(
                            call("json_has", [id("argsNode"), lit("module")]),
                            [call("json_node_to_json_str", [call("json_field", [id("argsNode"), lit("module")])])],
                            [
                                if_(
                                    call("json_has", [id("argsNode"), lit("modules")]),
                                    [call("json_node_to_json_str", [call("json_field", [id("argsNode"), lit("modules")])])],
                                    [lit("")],
                                ),
                            ],
                        ),
                    ],
                ),
            ],
        ),
    ]);

    // 9. get_optional_bool(obj: Int, key: String, defaultVal: Bool) -> Bool
    const fnGetOptBool = fnDef(
        "get_optional_bool",
        [["obj", TInt], ["key", TStr], ["defaultVal", TBool]],
        TBool,
        ["pure"],
        [
            if_(
                bin(
                    "and",
                    bin(">=", id("obj"), lit(0)),
                    bin(
                        "and",
                        bin("==", call("json_kind", [id("obj")]), lit("object")),
                        call("json_has", [id("obj"), id("key")]),
                    ),
                ),
                [
                    let_("f", TInt, call("json_field", [id("obj"), id("key")])),
                    if_(
                        bin("==", call("json_kind", [id("f")]), lit("bool")),
                        [call("json_bool", [id("f")])],
                        [id("defaultVal")],
                    ),
                ],
                [id("defaultVal")],
            ),
        ],
    );

    // 10. wrap_error_payload(rawErr: String) -> String
    const fnWrapErrorPayload = fnDef("wrap_error_payload", [["rawErr", TStr]], TStr, ["pure"], [
        let_("h", TInt, call("parse_json_opt", [id("rawErr")])),
        if_(
            bin(">=", id("h"), lit(0)),
            [
                if_(
                    bin("==", call("json_kind", [id("h")]), lit("array")),
                    [strCat(lit("{\"ok\":false,\"errors\":"), id("rawErr"), lit("}"))],
                    [strCat(lit("{\"ok\":false,\"errors\":["), id("rawErr"), lit("]}"))],
                ),
            ],
            [
                let_("e0", TInt, call("json_obj_new", [])),
                let_("e1", TInt, call("json_obj_set", [id("e0"), lit("error"), call("json_from_str", [lit("compiler_error")])])),
                let_("e2", TInt, call("json_obj_set", [id("e1"), lit("message"), call("json_from_str", [id("rawErr")])])),
                let_("a0", TInt, call("json_arr_new", [])),
                let_("a1", TInt, call("json_arr_push", [id("a0"), id("e2")])),
                let_("r0", TInt, call("json_obj_new", [])),
                let_("r1", TInt, call("json_obj_set", [id("r0"), lit("ok"), call("json_from_bool", [lit(false)])])),
                let_("r2", TInt, call("json_obj_set", [id("r1"), lit("errors"), id("a1")])),
                call("json_to_string", [id("r2")]),
            ],
        ),
    ]);

    // 11. is_contract_unsupported(rawErr: String) -> Bool
    const fnIsContractUnsupported = fnDef("is_contract_unsupported", [["rawErr", TStr]], TBool, ["pure"], [
        let_("h", TInt, call("parse_json_opt", [id("rawErr")])),
        if_(
            bin("and", bin(">=", id("h"), lit(0)), bin("==", call("json_kind", [id("h")]), lit("object"))),
            [
                bin(
                    "and",
                    call("json_has", [id("h"), lit("error")]),
                    bin("==", call("json_field_str", [id("h"), lit("error")]), lit("contract_verification_unsupported")),
                ),
            ],
            [lit(false)],
        ),
    ]);

    // 12. mcp_call_validate(astJson: String) -> String
    const fnCallValidate = fnDef("mcp_call_validate", [["astJson", TStr]], TStr, ["io"], [
        if_(
            bin("==", call("string_length", [id("astJson")]), lit(0)),
            [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"ast\"}]}"), lit(true)])],
            [
                let_("rc", TInt, call("bridge_run_compiler", [id("astJson"), lit(0)])),
                if_(
                    bin("==", id("rc"), lit(0)),
                    [call("mcp_tool_response", [lit("{\"ok\":true}"), lit(false)])],
                    [
                        let_("rawErr", TStr, call("bridge_last_output", [])),
                        let_("errNode", TInt, call("parse_json_opt", [id("rawErr")])),
                        if_(
                            bin(
                                "and",
                                bin(">=", id("errNode"), lit(0)),
                                bin(
                                    "and",
                                    bin("==", call("json_kind", [id("errNode")]), lit("object")),
                                    call("json_has", [id("errNode"), lit("error")]),
                                ),
                            ),
                            [
                                let_("errCode", TStr, call("json_field_str", [id("errNode"), lit("error")])),
                                if_(
                                    call("is_validation_error", [id("errCode")]),
                                    [call("mcp_tool_response", [call("wrap_error_payload", [id("rawErr")]), lit(true)])],
                                    [call("mcp_tool_response", [lit("{\"ok\":true}"), lit(false)])],
                                ),
                            ],
                            [call("mcp_tool_response", [call("wrap_error_payload", [id("rawErr")]), lit(true)])],
                        ),
                    ],
                ),
            ],
        ),
    ]);

    // 13. mcp_call_check(astJson: String) -> String
    const fnCallCheck = fnDef("mcp_call_check", [["astJson", TStr]], TStr, ["io"], [
        if_(
            bin("==", call("string_length", [id("astJson")]), lit(0)),
            [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"ast\"}]}"), lit(true)])],
            [
                let_("rc", TInt, call("bridge_run_compiler", [id("astJson"), lit(0)])),
                if_(
                    bin("==", id("rc"), lit(0)),
                    [call("mcp_tool_response", [lit("{\"ok\":true}"), lit(false)])],
                    [
                        let_("rawErr", TStr, call("bridge_last_output", [])),
                        if_(
                            call("is_contract_unsupported", [id("rawErr")]),
                            [
                                call("mcp_tool_response", [
                                    strCat(
                                        lit("{\"ok\":true,\"contractVerification\":\"symbolic_unchecked\",\"warnings\":["),
                                        id("rawErr"),
                                        lit("]}"),
                                    ),
                                    lit(false),
                                ]),
                            ],
                            [call("mcp_tool_response", [call("wrap_error_payload", [id("rawErr")]), lit(true)])],
                        ),
                    ],
                ),
            ],
        ),
    ]);

    // 14. format_compile_ok_json(emitWat: Bool, symbolicUnchecked: Bool) -> String
    const fnFormatCompileOkJson = fnDef(
        "format_compile_ok_json",
        [["emitWat", TBool], ["symbolicUnchecked", TBool]],
        TStr,
        ["io"],
        [
            let_("wasmB64", TStr, call("bridge_last_output", [])),
            let_("sizeBytes", TInt, call("bridge_last_wasm_size", [])),
            let_("o0", TInt, call("json_obj_new", [])),
            let_("o1", TInt, call("json_obj_set", [id("o0"), lit("ok"), call("json_from_bool", [lit(true)])])),
            let_("o2", TInt, call("json_obj_set", [id("o1"), lit("wasm"), call("json_from_str", [id("wasmB64")])])),
            let_("o3", TInt, call("json_obj_set", [id("o2"), lit("sizeBytes"), call("json_from_int", [id("sizeBytes")])])),
            let_("o4", TInt, if_(
                id("symbolicUnchecked"),
                [call("json_obj_set", [id("o3"), lit("contractVerification"), call("json_from_str", [lit("symbolic_unchecked")])])],
                [id("o3")],
            )),
            let_("o5", TInt, if_(
                id("emitWat"),
                [
                    let_("watStr", TStr, call("bridge_disassemble_last_wasm", [])),
                    call("json_obj_set", [id("o4"), lit("wat"), call("json_from_str", [id("watStr")])]),
                ],
                [id("o4")],
            )),
            call("json_to_string", [id("o5")]),
        ],
    );

    // 15. mcp_call_compile(astJson: String, emitWat: Bool, useChecked: Bool) -> String
    const fnCallCompile = fnDef(
        "mcp_call_compile",
        [["astJson", TStr], ["emitWat", TBool], ["useChecked", TBool]],
        TStr,
        ["io"],
        [
            if_(
                bin("==", call("string_length", [id("astJson")]), lit(0)),
                [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"ast\"}]}"), lit(true)])],
                [
                    let_("chkFlag", TInt, if_(id("useChecked"), [lit(1)], [lit(0)])),
                    let_("rc0", TInt, call("bridge_run_compiler", [id("astJson"), id("chkFlag")])),
                    if_(
                        bin("==", id("rc0"), lit(0)),
                        [call("mcp_tool_response", [call("format_compile_ok_json", [id("emitWat"), lit(false)]), lit(false)])],
                        [
                            let_("rawErr", TStr, call("bridge_last_output", [])),
                            if_(
                                bin("and", not_(id("useChecked")), call("is_contract_unsupported", [id("rawErr")])),
                                [
                                    let_("rc1", TInt, call("bridge_run_compiler", [id("astJson"), lit(1)])),
                                    if_(
                                        bin("==", id("rc1"), lit(0)),
                                        [call("mcp_tool_response", [call("format_compile_ok_json", [id("emitWat"), lit(true)]), lit(false)])],
                                        [call("mcp_tool_response", [call("wrap_error_payload", [call("bridge_last_output", [])]), lit(true)])],
                                    ),
                                ],
                                [call("mcp_tool_response", [call("wrap_error_payload", [id("rawErr")]), lit(true)])],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    );

    // 16. mcp_call_lint(astJson: String) -> String
    const fnCallLint = fnDef("mcp_call_lint", [["astJson", TStr]], TStr, ["io"], [
        if_(
            bin("==", call("string_length", [id("astJson")]), lit(0)),
            [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"ast\"}]}"), lit(true)])],
            [
                let_("parsedAst", TInt, call("parse_json_opt", [id("astJson")])),
                if_(
                    bin("<", id("parsedAst"), lit(0)),
                    [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"invalid_json\",\"field\":\"ast\"}]}"), lit(true)])],
                    [
                        let_("warningsStr", TStr, call("bridge_run_lint", [id("astJson")])),
                        let_("wNode", TInt, call("parse_json_opt", [id("warningsStr")])),
                        let_("cnt", TInt, if_(
                            bin("and", bin(">=", id("wNode"), lit(0)), bin("==", call("json_kind", [id("wNode")]), lit("array"))),
                            [call("json_len", [id("wNode")])],
                            [lit(0)],
                        )),
                        let_("r0", TInt, call("json_obj_new", [])),
                        let_("r1", TInt, call("json_obj_set", [id("r0"), lit("ok"), call("json_from_bool", [lit(true)])])),
                        let_("r2", TInt, call("json_obj_set", [id("r1"), lit("warnings"), if_(bin(">=", id("wNode"), lit(0)), [id("wNode")], [call("json_arr_new", [])])])),
                        let_("r3", TInt, call("json_obj_set", [id("r2"), lit("count"), call("json_from_int", [id("cnt")])])),
                        call("mcp_tool_response", [call("json_to_string", [id("r3")]), lit(false)]),
                    ],
                ),
            ],
        ),
    ]);

    // 17. mcp_call_patch(argsNode: Int) -> String
    const fnCallPatch = fnDef("mcp_call_patch", [["argsNode", TInt]], TStr, ["io"], [
        let_("astJson", TStr, call("extract_ast_json", [id("argsNode")])),
        if_(
            bin("==", call("string_length", [id("astJson")]), lit(0)),
            [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"ast\"}]}"), lit(true)])],
            [
                let_("hasPatches", TBool, bin(
                    "and",
                    bin(">=", id("argsNode"), lit(0)),
                    bin("==", call("json_kind", [id("argsNode")]), lit("object")),
                )),
                let_("patchJson", TStr, if_(
                    bin("and", id("hasPatches"), call("json_has", [id("argsNode"), lit("patches")])),
                    [call("json_node_to_json_str", [call("json_field", [id("argsNode"), lit("patches")])])],
                    [
                        if_(
                            bin("and", id("hasPatches"), call("json_has", [id("argsNode"), lit("patch")])),
                            [call("json_node_to_json_str", [call("json_field", [id("argsNode"), lit("patch")])])],
                            [lit("")],
                        ),
                    ],
                )),
                if_(
                    bin("==", call("string_length", [id("patchJson")]), lit(0)),
                    [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"patches\"}]}"), lit(true)])],
                    [
                        let_("resStr", TStr, call("bridge_run_patch", [id("astJson"), id("patchJson")])),
                        let_("resNode", TInt, call("parse_json_opt", [id("resStr")])),
                        let_("isOk", TBool, call("is_result_ok", [id("resStr")])),
                        if_(
                            id("isOk"),
                            [
                                let_("returnAst", TBool, call("get_optional_bool", [id("argsNode"), lit("returnAst"), lit(true)])),
                                if_(
                                    id("returnAst"),
                                    [
                                        let_("patched", TInt, call("json_field", [id("resNode"), lit("ast")])),
                                        let_("o0", TInt, call("json_obj_new", [])),
                                        let_("o1", TInt, call("json_obj_set", [id("o0"), lit("ok"), call("json_from_bool", [lit(true)])])),
                                        let_("o2", TInt, call("json_obj_set", [id("o1"), lit("ast"), id("patched")])),
                                        let_("o3", TInt, call("json_obj_set", [id("o2"), lit("patchedAst"), id("patched")])),
                                        let_("o4", TInt, call("json_obj_set", [id("o3"), lit("errors"), call("json_arr_new", [])])),
                                        call("mcp_tool_response", [call("json_to_string", [id("o4")]), lit(false)]),
                                    ],
                                    [call("mcp_tool_response", [lit("{\"ok\":true,\"errors\":[]}"), lit(false)])],
                                ),
                            ],
                            [call("mcp_tool_response", [id("resStr"), lit(true)])],
                        ),
                    ],
                ),
            ],
        ),
    ]);

    // 18. mcp_call_compose(argsNode: Int) -> String
    const fnCallCompose = fnDef("mcp_call_compose", [["argsNode", TInt]], TStr, ["io"], [
        if_(
            bin(
                "or",
                bin("<", id("argsNode"), lit(0)),
                bin(
                    "or",
                    bin("!=", call("json_kind", [id("argsNode")]), lit("object")),
                    not_(call("json_has", [id("argsNode"), lit("fragments")])),
                ),
            ),
            [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"fragments\"}]}"), lit(true)])],
            [
                let_("fragsField", TInt, call("json_field", [id("argsNode"), lit("fragments")])),
                let_("inputJson", TStr, if_(
                    bin("==", call("json_kind", [id("fragsField")]), lit("string")),
                    [call("json_str", [id("fragsField")])],
                    [call("json_to_string", [id("argsNode")])],
                )),
                let_("resStr", TStr, call("bridge_run_compose", [id("inputJson")])),
                let_("isOk", TBool, call("is_result_ok", [id("resStr")])),
                call("mcp_tool_response", [id("resStr"), not_(id("isOk"))]),
            ],
        ),
    ]);

    // 18b. is_bridge_error(rawRes: String) -> Bool
    const fnIsBridgeError = fnDef("is_bridge_error", [["rawRes", TStr]], TBool, ["pure"], [
        if_(
            bin(
                "and",
                bin(">", call("string_length", [id("rawRes")]), lit(0)),
                bin("==", call("substring", [id("rawRes"), lit(0), lit(1)]), lit("{")),
            ),
            [
                let_("h", TInt, call("parse_json_opt", [id("rawRes")])),
                bin(
                    "and",
                    bin(">=", id("h"), lit(0)),
                    bin(
                        "and",
                        bin("==", call("json_kind", [id("h")]), lit("object")),
                        call("json_has", [id("h"), lit("error")]),
                    ),
                ),
            ],
            [lit(false)],
        ),
    ]);

    // 18c. mcp_call_emit_bridge(argsNode: Int) -> String
    const fnCallEmitBridge = fnDef("mcp_call_emit_bridge", [["argsNode", TInt]], TStr, ["io"], [
        let_("astJson", TStr, call("extract_ast_json", [id("argsNode")])),
        if_(
            bin("==", call("string_length", [id("astJson")]), lit(0)),
            [call("mcp_tool_response", [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"module\"}]}"), lit(true)])],
            [
                let_("hasTarget", TBool, bin(
                    "and",
                    bin(">=", id("argsNode"), lit(0)),
                    bin(
                        "and",
                        bin("==", call("json_kind", [id("argsNode")]), lit("object")),
                        call("json_has", [id("argsNode"), lit("target")]),
                    ),
                )),
                let_("target", TStr, if_(
                    id("hasTarget"),
                    [
                        let_("tf", TInt, call("json_field", [id("argsNode"), lit("target")])),
                        if_(
                            bin("==", call("json_kind", [id("tf")]), lit("string")),
                            [call("json_str", [id("tf")])],
                            [call("json_to_string", [id("tf")])],
                        ),
                    ],
                    [lit("default")],
                )),
                let_("resStr", TStr, call("bridge_run_emit_bridge", [id("astJson"), id("target")])),
                if_(
                    call("is_bridge_error", [id("resStr")]),
                    [call("mcp_tool_response", [call("wrap_error_payload", [id("resStr")]), lit(true)])],
                    [
                        let_("effTarget", TStr, if_(
                            bin("==", call("string_length", [id("target")]), lit(0)),
                            [lit("default")],
                            [id("target")],
                        )),
                        let_("o0", TInt, call("json_obj_new", [])),
                        let_("o1", TInt, call("json_obj_set", [id("o0"), lit("ok"), call("json_from_bool", [lit(true)])])),
                        let_("o2", TInt, call("json_obj_set", [id("o1"), lit("target"), call("json_from_str", [id("effTarget")])])),
                        let_("o3", TInt, call("json_obj_set", [id("o2"), lit("bridgeTs"), call("json_from_str", [id("resStr")])])),
                        call("mcp_tool_response", [call("json_to_string", [id("o3")]), lit(false)]),
                    ],
                ),
            ],
        ),
    ]);

    // 19. mcp_handle_tool_call(idNode: Int, paramsNode: Int) -> String
    const fnHandleToolCall = fnDef(
        "mcp_handle_tool_call",
        [["idNode", TInt], ["paramsNode", TInt]],
        TStr,
        ["io"],
        [
            if_(
                bin(
                    "or",
                    bin("<", id("paramsNode"), lit(0)),
                    bin(
                        "or",
                        bin("!=", call("json_kind", [id("paramsNode")]), lit("object")),
                        not_(call("json_has", [id("paramsNode"), lit("name")])),
                    ),
                ),
                [call("jsonrpc_error", [id("idNode"), lit(-32602), lit("Invalid params: missing tool name")])],
                [
                    let_("toolName", TStr, call("json_field_str", [id("paramsNode"), lit("name")])),
                    let_("argsNode", TInt, if_(
                        call("json_has", [id("paramsNode"), lit("arguments")]),
                        [call("json_field", [id("paramsNode"), lit("arguments")])],
                        [lit(-1)],
                    )),
                    if_(
                        bin("==", id("toolName"), lit("edict_version")),
                        [call("jsonrpc_result", [id("idNode"), call("mcp_tool_response", [lit(mcpVersionPayloadJson), lit(false)])])],
                        [
                            if_(
                                bin("==", id("toolName"), lit("edict_validate")),
                                [call("jsonrpc_result", [id("idNode"), call("mcp_call_validate", [call("extract_ast_json", [id("argsNode")])])])],
                                [
                                    if_(
                                        bin("==", id("toolName"), lit("edict_check")),
                                        [call("jsonrpc_result", [id("idNode"), call("mcp_call_check", [call("extract_ast_json", [id("argsNode")])])])],
                                        [
                                            if_(
                                                bin("==", id("toolName"), lit("edict_compile")),
                                                [
                                                    let_("astJson", TStr, call("extract_ast_json", [id("argsNode")])),
                                                    let_("emitWat", TBool, call("get_optional_bool", [id("argsNode"), lit("emitWat"), lit(false)])),
                                                    let_("useChecked", TBool, call("get_optional_bool", [id("argsNode"), lit("checked"), lit(false)])),
                                                    call("jsonrpc_result", [id("idNode"), call("mcp_call_compile", [id("astJson"), id("emitWat"), id("useChecked")])]),
                                                ],
                                                [
                                                    if_(
                                                        bin("==", id("toolName"), lit("edict_lint")),
                                                        [call("jsonrpc_result", [id("idNode"), call("mcp_call_lint", [call("extract_ast_json", [id("argsNode")])])])],
                                                        [
                                                            if_(
                                                                bin("==", id("toolName"), lit("edict_patch")),
                                                                [call("jsonrpc_result", [id("idNode"), call("mcp_call_patch", [id("argsNode")])])],
                                                                [
                                                                    if_(
                                                                        bin("==", id("toolName"), lit("edict_compose")),
                                                                        [call("jsonrpc_result", [id("idNode"), call("mcp_call_compose", [id("argsNode")])])],
                                                                        [
                                                                            if_(
                                                                                bin("==", id("toolName"), lit("edict_emit_bridge")),
                                                                                [call("jsonrpc_result", [id("idNode"), call("mcp_call_emit_bridge", [id("argsNode")])])],
                                                                                [call("jsonrpc_error", [id("idNode"), lit(-32602), lit("Unknown tool")])],
                                                                            ),
                                                                        ],
                                                                    ),
                                                                ],
                                                            ),
                                                        ],
                                                    ),
                                                ],
                                            ),
                                        ],
                                    ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    );

    // 20. Export: handle_mcp_line(line: String) -> String
    const fnHandleMcpLine = fnDef(
        "handle_mcp_line",
        [["line", TStr]],
        TStr,
        ["io"],
        [
            let_("trimmed", TStr, call("string_trim", [id("line")])),
            if_(
                bin("==", call("string_length", [id("trimmed")]), lit(0)),
                [lit("")],
                [
                    let_("req", TInt, call("parse_json_opt", [id("trimmed")])),
                    if_(
                        bin("<", id("req"), lit(0)),
                        [call("jsonrpc_error", [lit(-1), lit(-32700), lit("Parse error")])],
                        [
                            if_(
                                bin("!=", call("json_kind", [id("req")]), lit("object")),
                                [call("jsonrpc_error", [lit(-1), lit(-32600), lit("Invalid Request")])],
                                [
                                    if_(
                                        not_(call("json_has", [id("req"), lit("id")])),
                                        [lit("")],
                                        [
                                            let_("idNode", TInt, call("json_field", [id("req"), lit("id")])),
                                            if_(
                                                bin(
                                                    "or",
                                                    not_(call("json_has", [id("req"), lit("method")])),
                                                    bin("!=", call("json_kind", [call("json_field", [id("req"), lit("method")])]), lit("string")),
                                                ),
                                                [call("jsonrpc_error", [id("idNode"), lit(-32600), lit("Invalid Request")])],
                                                [
                                                    let_("method", TStr, call("json_field_str", [id("req"), lit("method")])),
                                                    if_(
                                                        bin("==", id("method"), lit("initialize")),
                                                        [call("jsonrpc_result", [id("idNode"), lit(initResultJson)])],
                                                        [
                                                            if_(
                                                                bin("==", id("method"), lit("ping")),
                                                                [call("jsonrpc_result", [id("idNode"), lit("{}")])],
                                                                [
                                                                    if_(
                                                                        bin("==", id("method"), lit("tools/list")),
                                                                        [call("jsonrpc_result", [id("idNode"), lit(toolsListResultJson)])],
                                                                        [
                                                                            if_(
                                                                                bin("==", id("method"), lit("tools/call")),
                                                                                [
                                                                                    let_("paramsNode", TInt, if_(
                                                                                        call("json_has", [id("req"), lit("params")]),
                                                                                        [call("json_field", [id("req"), lit("params")])],
                                                                                        [lit(-1)],
                                                                                    )),
                                                                                    call("mcp_handle_tool_call", [id("idNode"), id("paramsNode")]),
                                                                                ],
                                                                                [call("jsonrpc_error", [id("idNode"), lit(-32601), lit("Method not found")])],
                                                                            ),
                                                                        ],
                                                                    ),
                                                                ],
                                                            ),
                                                        ],
                                                    ),
                                                ],
                                            ),
                                        ],
                                    ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
        true,
    );

    // 21. Export: cli_version_json() -> String
    const fnCliVersionJson = fnDef("cli_version_json", [], TStr, ["pure"], [lit(cliVersionJson)], true);

    // 22. Export: cli_format_compile_wat() -> String
    const fnCliFormatCompileWat = fnDef(
        "cli_format_compile_wat",
        [],
        TStr,
        ["io"],
        [call("format_compile_ok_json", [lit(true), lit(false)])],
        true,
    );

    // 23. Export: cli_handle_patch(stdinStr: String) -> String
    // Accepts `{ ast, patches }`, `{ module, patches }`, `{ ast, patch }`,
    // `[ast, patches]`, or 2-line NDJSON (`moduleJson\npatchJson`).
    const fnCliHandlePatch = fnDef(
        "cli_handle_patch",
        [["stdinStr", TStr]],
        TStr,
        ["io"],
        [
            let_("trimmed", TStr, call("string_trim", [id("stdinStr")])),
            let_("parsed", TInt, call("parse_json_opt", [id("trimmed")])),
            let_("resStr", TStr, if_(
                bin(">=", id("parsed"), lit(0)),
                [
                    if_(
                        bin("==", call("json_kind", [id("parsed")]), lit("object")),
                        [
                            let_("astJson", TStr, call("extract_ast_json", [id("parsed")])),
                            let_("patchJson", TStr, if_(
                                call("json_has", [id("parsed"), lit("patches")]),
                                [call("json_node_to_json_str", [call("json_field", [id("parsed"), lit("patches")])])],
                                [
                                    if_(
                                        call("json_has", [id("parsed"), lit("patch")]),
                                        [call("json_node_to_json_str", [call("json_field", [id("parsed"), lit("patch")])])],
                                        [lit("")],
                                    ),
                                ],
                            )),
                            if_(
                                bin("or", bin("==", call("string_length", [id("astJson")]), lit(0)), bin("==", call("string_length", [id("patchJson")]), lit(0))),
                                [lit("{\"ok\":false,\"errors\":[{\"error\":\"missing_field\",\"field\":\"ast|patches\"}]}")],
                                [call("bridge_run_patch", [id("astJson"), id("patchJson")])],
                            ),
                        ],
                        [
                            if_(
                                bin("and", bin("==", call("json_kind", [id("parsed")]), lit("array")), bin(">=", call("json_len", [id("parsed")]), lit(2))),
                                [
                                    let_("astJson", TStr, call("json_node_to_json_str", [call("json_at", [id("parsed"), lit(0)])])),
                                    let_("patchJson", TStr, call("json_node_to_json_str", [call("json_at", [id("parsed"), lit(1)])])),
                                    call("bridge_run_patch", [id("astJson"), id("patchJson")]),
                                ],
                                [lit("{\"ok\":false,\"errors\":[{\"error\":\"invalid_field_type\",\"path\":\"$\",\"field\":\"input\",\"expectedFormat\":\"{ ast, patches }\",\"actualFormat\":\"invalid\"}]}")],
                            ),
                        ],
                    ),
                ],
                [
                    let_("nl", TInt, call("string_indexOf", [id("trimmed"), lit("\n")])),
                    if_(
                        bin(">", id("nl"), lit(0)),
                        [
                            let_("modPart", TStr, call("string_trim", [call("substring", [id("trimmed"), lit(0), id("nl")])])),
                            let_("patchPart", TStr, call("string_trim", [call("substring", [id("trimmed"), bin("+", id("nl"), lit(1)), call("string_length", [id("trimmed")])])])),
                            call("bridge_run_patch", [id("modPart"), id("patchPart")]),
                        ],
                        [lit("{\"ok\":false,\"errors\":[{\"error\":\"invalid_json\",\"path\":\"$\"}]}")],
                    ),
                ],
            )),
            let_("_ec", TInt, call("bridge_set_exit_code", [if_(call("is_result_ok", [id("resStr")]), [lit(0)], [lit(1)])])),
            id("resStr"),
        ],
        true,
    );

    // 24. Export: cli_is_json_ok(rawJson: String) -> Int (1 if ok===true, else 0)
    const fnCliIsJsonOk = fnDef(
        "cli_is_json_ok",
        [["rawJson", TStr]],
        TInt,
        ["pure"],
        [if_(call("is_result_ok", [id("rawJson")]), [lit(1)], [lit(0)])],
        true,
    );

    return {
        kind: "module",
        id: uid("mod"),
        name: "edict_unified_cli_mcp",
        imports: [
            {
                kind: "import",
                id: uid("imp"),
                module: "__edict_bridge",
                names: [
                    "bridge_run_compiler",
                    "bridge_last_output",
                    "bridge_last_wasm_size",
                    "bridge_disassemble_last_wasm",
                    "bridge_run_lint",
                    "bridge_run_patch",
                    "bridge_run_compose",
                    "bridge_run_emit_bridge",
                    "bridge_set_exit_code",
                ],
                types: {
                    bridge_run_compiler: { kind: "fn_type", params: [TStr, TInt], effects: ["io"], returnType: TInt },
                    bridge_last_output: { kind: "fn_type", params: [], effects: ["io"], returnType: TStr },
                    bridge_last_wasm_size: { kind: "fn_type", params: [], effects: ["io"], returnType: TInt },
                    bridge_disassemble_last_wasm: { kind: "fn_type", params: [], effects: ["io"], returnType: TStr },
                    bridge_run_lint: { kind: "fn_type", params: [TStr], effects: ["io"], returnType: TStr },
                    bridge_run_patch: { kind: "fn_type", params: [TStr, TStr], effects: ["io"], returnType: TStr },
                    bridge_run_compose: { kind: "fn_type", params: [TStr], effects: ["io"], returnType: TStr },
                    bridge_run_emit_bridge: { kind: "fn_type", params: [TStr, TStr], effects: ["io"], returnType: TStr },
                    bridge_set_exit_code: { kind: "fn_type", params: [TInt], effects: ["io"], returnType: TInt },
                },
            },
        ],
        definitions: [
            fnParseJson,
            fnNodeToJsonStr,
            fnIsValidationErr,
            fnIsResultOk,
            fnJsonRpcResult,
            fnJsonRpcError,
            fnToolResponse,
            fnExtractAstJson,
            fnGetOptBool,
            fnWrapErrorPayload,
            fnIsContractUnsupported,
            fnCallValidate,
            fnCallCheck,
            fnFormatCompileOkJson,
            fnCallCompile,
            fnCallLint,
            fnCallPatch,
            fnCallCompose,
            fnIsBridgeError,
            fnCallEmitBridge,
            fnHandleToolCall,
            fnHandleMcpLine,
            fnCliVersionJson,
            fnCliFormatCompileWat,
            fnCliHandlePatch,
            fnCliIsJsonOk,
        ],
    };
}

/**
 * Compile an Edict module directly using Stage 2 `compiler.wasm` (`compile_checked`)
 * and verify its imports match `allowedImportModule` (or 0 imports when omitted).
 */
export function compileModuleWithStage2(
    compilerWasm: Uint8Array,
    ast: EdictModule,
    label: string,
    allowedImportModule?: string,
): Uint8Array {
    const serialized = JSON.stringify(ast);
    const state: RuntimeState = {
        outputParts: [],
        instance: null,
        rawBytesOut: true,
    };
    const adapter = {
        readFile: () => ({ ok: true as const, data: serialized }),
    } as unknown as EdictHostAdapter;

    const mod = new WebAssembly.Module(compilerWasm as BufferSource);
    const imports = createHostImports(state, adapter);
    const instance = new WebAssembly.Instance(mod, imports);
    state.instance = instance;

    const compileChecked = instance.exports.compile_checked as () => number;
    const rc = compileChecked();
    if (rc !== 0 || !state.outputBytes) {
        throw new Error(`Stage 2 failed to compile ${label}: ${state.outputParts.join("")}`);
    }

    const outMod = new WebAssembly.Module(state.outputBytes as BufferSource);
    const outImps = WebAssembly.Module.imports(outMod);
    const disallowed = allowedImportModule
        ? outImps.filter(i => i.module !== allowedImportModule)
        : outImps;
    if (disallowed.length > 0) {
        throw new Error(
            `${label} has disallowed imports: ${disallowed.map(i => `${i.module}.${i.name}`).join(", ")}`,
        );
    }

    return state.outputBytes;
}

// =============================================================================
// 2. Pure-WASM Unified WASI Preview 1 Runtime + Cross-Memory Bridges + `_start`
// =============================================================================

const SCRATCH_BYTES = 256;
const STDIN_BUF_BYTES = 65536;
const OFF_IOV_PTR = 0;
const OFF_IOV_LEN = 4;
const OFF_NBYTES = 8;
const OFF_SIZE2 = 12;
const OFF_TEXT = 32;

// Subcommand numeric IDs dispatched from WASI argv[1]
const CMD_UNKNOWN = 0;
const CMD_VERSION = 1;
const CMD_CHECK = 2;
const CMD_COMPILE = 3;
const CMD_LINT = 4;
const CMD_PATCH = 5;
const CMD_COMPOSE = 6;
const CMD_MCP = 7;
const CMD_BRIDGE = 8;

function emitStoreAscii(
    mod: binaryen.Module,
    baseExpr: () => binaryen.ExpressionRef,
    baseOffset: number,
    text: string,
): binaryen.ExpressionRef[] {
    const stmts: binaryen.ExpressionRef[] = [];
    for (let i = 0; i < text.length; i++) {
        stmts.push(
            mod.i32.store8(baseOffset + i, 0, baseExpr(), mod.i32.const(text.charCodeAt(i))),
        );
    }
    return stmts;
}

function emitCheckCstrEq(
    mod: binaryen.Module,
    cstrLocal: number,
    expected: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    let cond = mod.i32.eq(
        mod.i32.load8_u(expected.length, 0, mod.local.get(cstrLocal, i32)),
        mod.i32.const(0),
    );
    for (let i = expected.length - 1; i >= 0; i--) {
        const byteMatch = mod.i32.eq(
            mod.i32.load8_u(i, 0, mod.local.get(cstrLocal, i32)),
            mod.i32.const(expected.charCodeAt(i)),
        );
        cond = mod.if(byteMatch, cond, mod.i32.const(0));
    }
    return cond;
}

function emitCheckCstrPrefix(
    mod: binaryen.Module,
    cstrLocal: number,
    prefix: string,
): binaryen.ExpressionRef {
    const i32 = binaryen.i32;
    let cond: binaryen.ExpressionRef = mod.i32.const(1);
    for (let i = prefix.length - 1; i >= 0; i--) {
        const byteMatch = mod.i32.eq(
            mod.i32.load8_u(i, 0, mod.local.get(cstrLocal, i32)),
            mod.i32.const(prefix.charCodeAt(i)),
        );
        cond = mod.if(byteMatch, cond, mod.i32.const(0));
    }
    return cond;
}

/**
 * Build the pure-WASM WASI Preview 1 runtime module that:
 *   - Implements all 15 `host.*` imports of Stage 2 `compiler.wasm` (memory 0)
 *   - Implements all 9 `__edict_bridge.*` imports of `cli-mcp-handler.wasm`
 *     bridging memories 0 (compiler), 1 (wat-disassembler), 2 (edict-tools),
 *     3 (cli/mcp), and 4 (edict-bridge-gen)
 *   - Implements the WASI `_start` argv subcommand dispatcher for:
 *     `version`, `check`, `compile [--checked] [--raw-wasm] [--wat]`,
 *     `lint`, `patch`, `compose`, `bridge [--target default|workers]`, `mcp`
 */
export function buildUnifiedWasiRuntimeWasm(): Uint8Array {
    const mod = new binaryen.Module();
    const i32 = binaryen.i32;
    const i64 = binaryen.i64;
    const f64 = binaryen.f64;
    const none = binaryen.none;

    mod.setMemory(1, 4096);

    // ── WASI Preview 1 syscall imports (ONLY external imports kept at link time) ──
    mod.addFunctionImport("__wasi_fd_read", "wasi_snapshot_preview1", "fd_read", binaryen.createType([i32, i32, i32, i32]), i32);
    mod.addFunctionImport("__wasi_fd_write", "wasi_snapshot_preview1", "fd_write", binaryen.createType([i32, i32, i32, i32]), i32);
    mod.addFunctionImport("__wasi_proc_exit", "wasi_snapshot_preview1", "proc_exit", binaryen.createType([i32]), none);
    mod.addFunctionImport("__wasi_args_sizes_get", "wasi_snapshot_preview1", "args_sizes_get", binaryen.createType([i32, i32]), i32);
    mod.addFunctionImport("__wasi_args_get", "wasi_snapshot_preview1", "args_get", binaryen.createType([i32, i32]), i32);

    // ── Internal imports from Module 0 (Stage 2 compiler, memory 0) ──────
    mod.addFunctionImport("__core_alloc", "__core", "__alloc", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__core_get_heap_ptr", "__core", "__get_heap_ptr", none, i32);
    mod.addFunctionImport("__core_set_heap_ptr", "__core", "__set_heap_ptr", binaryen.createType([i32]), none);
    mod.addFunctionImport("__core_main", "__core", "main", none, i32);
    mod.addFunctionImport("__core_compile_checked", "__core", "compile_checked", none, i32);

    // ── Internal imports from Module 1 (WAT disassembler, memory 1) ──────
    mod.addFunctionImport("__wat_alloc", "__wat", "__alloc", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__wat_get_heap_ptr", "__wat", "__get_heap_ptr", none, i32);
    mod.addFunctionImport("__wat_set_heap_ptr", "__wat", "__set_heap_ptr", binaryen.createType([i32]), none);
    mod.addFunctionImport("__wat_disassemble_wasm", "__wat", "disassemble_wasm", binaryen.createType([i32]), i32);

    // ── Internal imports from Module 2 (edict-tools, memory 2) ───────────
    mod.addFunctionImport("__tools_alloc", "__tools", "__alloc", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__tools_get_heap_ptr", "__tools", "__get_heap_ptr", none, i32);
    mod.addFunctionImport("__tools_set_heap_ptr", "__tools", "__set_heap_ptr", binaryen.createType([i32]), none);
    mod.addFunctionImport("__tools_edict_lint", "__tools", "edict_lint", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__tools_edict_patch", "__tools", "edict_patch", binaryen.createType([i32, i32]), i32);
    mod.addFunctionImport("__tools_edict_compose", "__tools", "edict_compose", binaryen.createType([i32]), i32);

    // ── Internal imports from Module 3 (cli-mcp-handler, memory 3) ───────
    mod.addFunctionImport("__cli_alloc", "__cli", "__alloc", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__cli_get_heap_ptr", "__cli", "__get_heap_ptr", none, i32);
    mod.addFunctionImport("__cli_set_heap_ptr", "__cli", "__set_heap_ptr", binaryen.createType([i32]), none);
    mod.addFunctionImport("__cli_handle_mcp_line", "__cli", "handle_mcp_line", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__cli_version_json", "__cli", "cli_version_json", none, i32);
    mod.addFunctionImport("__cli_format_compile_wat", "__cli", "cli_format_compile_wat", none, i32);
    mod.addFunctionImport("__cli_handle_patch", "__cli", "cli_handle_patch", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__cli_is_json_ok", "__cli", "cli_is_json_ok", binaryen.createType([i32]), i32);

    // ── Internal imports from Module 4 (edict-bridge-gen, memory 4) ──────
    mod.addFunctionImport("__bridge_alloc", "__bridge", "__alloc", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__bridge_get_heap_ptr", "__bridge", "__get_heap_ptr", none, i32);
    mod.addFunctionImport("__bridge_set_heap_ptr", "__bridge", "__set_heap_ptr", binaryen.createType([i32]), none);
    mod.addFunctionImport("__bridge_emit_bridge", "__bridge", "emit_bridge", binaryen.createType([i32, i32]), i32);

    // ── Internal multi-memory primitives (emitted by static linker) ──────
    mod.addFunctionImport("__mem_copy_0_to_1", "__mem", "__mem_copy_0_to_1", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_0_to_2", "__mem", "__mem_copy_0_to_2", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_2_to_0", "__mem", "__mem_copy_2_to_0", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_0_to_3", "__mem", "__mem_copy_0_to_3", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_3_to_0", "__mem", "__mem_copy_3_to_0", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_1_to_3", "__mem", "__mem_copy_1_to_3", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_2_to_3", "__mem", "__mem_copy_2_to_3", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_3_to_2", "__mem", "__mem_copy_3_to_2", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_0_to_4", "__mem", "__mem_copy_0_to_4", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_4_to_0", "__mem", "__mem_copy_4_to_0", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_3_to_4", "__mem", "__mem_copy_3_to_4", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem_copy_4_to_3", "__mem", "__mem_copy_4_to_3", binaryen.createType([i32, i32, i32]), none);
    mod.addFunctionImport("__mem1_load_i32", "__mem", "__mem1_load_i32", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__mem2_load_i32", "__mem", "__mem2_load_i32", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__mem3_load_i32", "__mem", "__mem3_load_i32", binaryen.createType([i32]), i32);
    mod.addFunctionImport("__mem3_store_i32", "__mem", "__mem3_store_i32", binaryen.createType([i32, i32]), none);
    mod.addFunctionImport("__mem4_load_i32", "__mem", "__mem4_load_i32", binaryen.createType([i32]), i32);

    // ── Runtime globals ──────────────────────────────────────────────────
    mod.addGlobal("__rt_scratch", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_stdin_str", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_empty_str", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_cmd", i32, true, mod.i32.const(CMD_UNKNOWN));
    mod.addGlobal("__rt_raw_mode", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_checked_mode", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_wat_mode", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_target_str", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_exit_code", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_wasm_handle", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_wasm_flat", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_wasm_size", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_print_str", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_out_mem3", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_last_wasm_mem1", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_wat_base", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_tools_base", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_bridge_base", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_in_buf", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_in_pos", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_in_len", i32, true, mod.i32.const(0));
    mod.addGlobal("__rt_in_eof", i32, true, mod.i32.const(0));

    // ── __rt_ensure_scratch() -> i32 ─────────────────────────────────────
    mod.addFunction(
        "__rt_ensure_scratch",
        none,
        i32,
        [i32],
        mod.block(null, [
            mod.local.set(0, mod.global.get("__rt_scratch", i32)),
            mod.if(
                mod.i32.eqz(mod.local.get(0, i32)),
                mod.block(null, [
                    mod.local.set(0, mod.call("__core_alloc", [mod.i32.const(SCRATCH_BYTES)], i32)),
                    mod.global.set("__rt_scratch", mod.local.get(0, i32)),
                ], none),
            ),
            mod.local.get(0, i32),
        ], i32),
    );

    // ── __rt_get_empty_str() -> i32 ──────────────────────────────────────
    mod.addFunction(
        "__rt_get_empty_str",
        none,
        i32,
        [i32],
        mod.block(null, [
            mod.local.set(0, mod.global.get("__rt_empty_str", i32)),
            mod.if(
                mod.i32.eqz(mod.local.get(0, i32)),
                mod.block(null, [
                    mod.local.set(0, mod.call("__core_alloc", [mod.i32.const(4)], i32)),
                    mod.i32.store(0, 0, mod.local.get(0, i32), mod.i32.const(0)),
                    mod.global.set("__rt_empty_str", mod.local.get(0, i32)),
                ], none),
            ),
            mod.local.get(0, i32),
        ], i32),
    );

    // ── __wasi_write_all(fd: i32, ptr: i32, len: i32) -> i32 ─────────────
    {
        const fd = 0, ptr = 1, len = 2, written = 3, err = 4, n = 5, sc = 6;
        mod.addFunction(
            "__wasi_write_all",
            binaryen.createType([i32, i32, i32]),
            i32,
            [i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.local.set(written, mod.i32.const(0)),
                mod.block("__w_done", [
                    mod.loop("__w_loop", mod.block(null, [
                        mod.br("__w_done", mod.i32.ge_u(mod.local.get(written, i32), mod.local.get(len, i32))),
                        mod.i32.store(OFF_IOV_PTR, 0, mod.local.get(sc, i32), mod.i32.add(mod.local.get(ptr, i32), mod.local.get(written, i32))),
                        mod.i32.store(OFF_IOV_LEN, 0, mod.local.get(sc, i32), mod.i32.sub(mod.local.get(len, i32), mod.local.get(written, i32))),
                        mod.local.set(
                            err,
                            mod.call(
                                "__wasi_fd_write",
                                [
                                    mod.local.get(fd, i32),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_IOV_PTR)),
                                    mod.i32.const(1),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_NBYTES)),
                                ],
                                i32,
                            ),
                        ),
                        mod.if(
                            mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
                            mod.block(null, [
                                mod.local.set(written, mod.i32.sub(mod.i32.const(0), mod.local.get(err, i32))),
                                mod.br("__w_done"),
                            ], none),
                        ),
                        mod.local.set(n, mod.i32.load(OFF_NBYTES, 0, mod.local.get(sc, i32))),
                        mod.br("__w_done", mod.i32.eqz(mod.local.get(n, i32))),
                        mod.local.set(written, mod.i32.add(mod.local.get(written, i32), mod.local.get(n, i32))),
                        mod.br("__w_loop"),
                    ], none)),
                ], none),
                mod.local.get(written, i32),
            ], i32),
        );
    }

    // ── __wasi_read_fd_all(fd: i32, initCap: i32) -> i32 (Edict String on mem 0) ──
    {
        const fd = 0, initCap = 1, cap = 2, buf = 3, total = 4, err = 5, n = 6, newCap = 7, newBuf = 8, sc = 9;
        mod.addFunction(
            "__wasi_read_fd_all",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.local.set(cap, mod.local.get(initCap, i32)),
                mod.local.set(buf, mod.call("__core_alloc", [mod.i32.add(mod.local.get(cap, i32), mod.i32.const(4))], i32)),
                mod.local.set(total, mod.i32.const(0)),
                mod.block("__r_done", [
                    mod.loop("__r_loop", mod.block(null, [
                        mod.if(
                            mod.i32.ge_u(mod.local.get(total, i32), mod.local.get(cap, i32)),
                            mod.block(null, [
                                mod.local.set(newCap, mod.i32.shl(mod.local.get(cap, i32), mod.i32.const(1))),
                                mod.local.set(newBuf, mod.call("__core_alloc", [mod.i32.add(mod.local.get(newCap, i32), mod.i32.const(4))], i32)),
                                mod.mem.copy(
                                    mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                                    mod.i32.add(mod.local.get(buf, i32), mod.i32.const(4)),
                                    mod.local.get(total, i32),
                                ),
                                mod.local.set(buf, mod.local.get(newBuf, i32)),
                                mod.local.set(cap, mod.local.get(newCap, i32)),
                            ], none),
                        ),
                        mod.i32.store(
                            OFF_IOV_PTR, 0,
                            mod.local.get(sc, i32),
                            mod.i32.add(mod.i32.add(mod.local.get(buf, i32), mod.i32.const(4)), mod.local.get(total, i32)),
                        ),
                        mod.i32.store(
                            OFF_IOV_LEN, 0,
                            mod.local.get(sc, i32),
                            mod.i32.sub(mod.local.get(cap, i32), mod.local.get(total, i32)),
                        ),
                        mod.local.set(
                            err,
                            mod.call(
                                "__wasi_fd_read",
                                [
                                    mod.local.get(fd, i32),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_IOV_PTR)),
                                    mod.i32.const(1),
                                    mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_NBYTES)),
                                ],
                                i32,
                            ),
                        ),
                        mod.br("__r_done", mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0))),
                        mod.local.set(n, mod.i32.load(OFF_NBYTES, 0, mod.local.get(sc, i32))),
                        mod.br("__r_done", mod.i32.eqz(mod.local.get(n, i32))),
                        mod.local.set(total, mod.i32.add(mod.local.get(total, i32), mod.local.get(n, i32))),
                        mod.br("__r_loop"),
                    ], none)),
                ], none),
                mod.i32.store(0, 0, mod.local.get(buf, i32), mod.local.get(total, i32)),
                mod.local.get(buf, i32),
            ], i32),
        );
    }

    // ── __wasi_read_line() -> i32 (Edict String ptr on mem 0, or 0 on EOF) ─
    {
        const sc = 0, cap = 1, lineBuf = 2, lineLen = 3, inBuf = 4;
        const pos = 5, inLen = 6, scan = 7, chunkLen = 8, need = 9;
        const newCap = 10, newBuf = 11, err = 12, n = 13, ret = 14;
        mod.addFunction(
            "__wasi_read_line",
            none,
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.local.set(inBuf, mod.global.get("__rt_in_buf", i32)),
                mod.local.set(cap, mod.i32.const(4096)),
                mod.local.set(lineBuf, mod.call("__core_alloc", [mod.i32.add(mod.local.get(cap, i32), mod.i32.const(4))], i32)),
                mod.local.set(lineLen, mod.i32.const(0)),
                mod.local.set(ret, mod.i32.const(0)),
                mod.block("__rl_done", [
                    mod.loop("__rl_loop", mod.block(null, [
                        mod.local.set(pos, mod.global.get("__rt_in_pos", i32)),
                        mod.local.set(inLen, mod.global.get("__rt_in_len", i32)),
                        mod.if(
                            mod.i32.ge_u(mod.local.get(pos, i32), mod.local.get(inLen, i32)),
                            mod.block(null, [
                                mod.br("__rl_done", mod.i32.ne(mod.global.get("__rt_in_eof", i32), mod.i32.const(0))),
                                mod.i32.store(OFF_IOV_PTR, 0, mod.local.get(sc, i32), mod.local.get(inBuf, i32)),
                                mod.i32.store(OFF_IOV_LEN, 0, mod.local.get(sc, i32), mod.i32.const(STDIN_BUF_BYTES)),
                                mod.local.set(
                                    err,
                                    mod.call(
                                        "__wasi_fd_read",
                                        [
                                            mod.i32.const(0),
                                            mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_IOV_PTR)),
                                            mod.i32.const(1),
                                            mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_NBYTES)),
                                        ],
                                        i32,
                                    ),
                                ),
                                mod.if(
                                    mod.i32.ne(mod.local.get(err, i32), mod.i32.const(0)),
                                    mod.block(null, [
                                        mod.global.set("__rt_in_eof", mod.i32.const(1)),
                                        mod.br("__rl_done"),
                                    ], none),
                                ),
                                mod.local.set(n, mod.i32.load(OFF_NBYTES, 0, mod.local.get(sc, i32))),
                                mod.if(
                                    mod.i32.eqz(mod.local.get(n, i32)),
                                    mod.block(null, [
                                        mod.global.set("__rt_in_eof", mod.i32.const(1)),
                                        mod.br("__rl_done"),
                                    ], none),
                                ),
                                mod.local.set(pos, mod.i32.const(0)),
                                mod.local.set(inLen, mod.local.get(n, i32)),
                                mod.global.set("__rt_in_pos", mod.i32.const(0)),
                                mod.global.set("__rt_in_len", mod.local.get(n, i32)),
                            ], none),
                        ),
                        mod.local.set(scan, mod.local.get(pos, i32)),
                        mod.block("__sc_done", [
                            mod.loop("__sc_loop", mod.block(null, [
                                mod.br("__sc_done", mod.i32.ge_u(mod.local.get(scan, i32), mod.local.get(inLen, i32))),
                                mod.br(
                                    "__sc_done",
                                    mod.i32.eq(
                                        mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(inBuf, i32), mod.local.get(scan, i32))),
                                        mod.i32.const(10),
                                    ),
                                ),
                                mod.local.set(scan, mod.i32.add(mod.local.get(scan, i32), mod.i32.const(1))),
                                mod.br("__sc_loop"),
                            ], none)),
                        ], none),
                        mod.local.set(chunkLen, mod.i32.sub(mod.local.get(scan, i32), mod.local.get(pos, i32))),
                        mod.local.set(need, mod.i32.add(mod.local.get(lineLen, i32), mod.local.get(chunkLen, i32))),
                        mod.if(
                            mod.i32.gt_u(mod.local.get(need, i32), mod.local.get(cap, i32)),
                            mod.block(null, [
                                mod.local.set(newCap, mod.local.get(cap, i32)),
                                mod.loop("__grow_loop", mod.block(null, [
                                    mod.local.set(newCap, mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(1))),
                                    mod.br("__grow_loop", mod.i32.lt_u(mod.local.get(newCap, i32), mod.local.get(need, i32))),
                                ], none)),
                                mod.local.set(newBuf, mod.call("__core_alloc", [mod.i32.add(mod.local.get(newCap, i32), mod.i32.const(4))], i32)),
                                mod.if(
                                    mod.i32.gt_u(mod.local.get(lineLen, i32), mod.i32.const(0)),
                                    mod.mem.copy(
                                        mod.i32.add(mod.local.get(newBuf, i32), mod.i32.const(4)),
                                        mod.i32.add(mod.local.get(lineBuf, i32), mod.i32.const(4)),
                                        mod.local.get(lineLen, i32),
                                    ),
                                ),
                                mod.local.set(lineBuf, mod.local.get(newBuf, i32)),
                                mod.local.set(cap, mod.local.get(newCap, i32)),
                            ], none),
                        ),
                        mod.if(
                            mod.i32.gt_u(mod.local.get(chunkLen, i32), mod.i32.const(0)),
                            mod.block(null, [
                                mod.mem.copy(
                                    mod.i32.add(mod.i32.add(mod.local.get(lineBuf, i32), mod.i32.const(4)), mod.local.get(lineLen, i32)),
                                    mod.i32.add(mod.local.get(inBuf, i32), mod.local.get(pos, i32)),
                                    mod.local.get(chunkLen, i32),
                                ),
                                mod.local.set(lineLen, mod.local.get(need, i32)),
                            ], none),
                        ),
                        mod.if(
                            mod.i32.lt_u(mod.local.get(scan, i32), mod.local.get(inLen, i32)),
                            mod.block(null, [
                                mod.global.set("__rt_in_pos", mod.i32.add(mod.local.get(scan, i32), mod.i32.const(1))),
                                mod.i32.store(0, 0, mod.local.get(lineBuf, i32), mod.local.get(lineLen, i32)),
                                mod.local.set(ret, mod.local.get(lineBuf, i32)),
                                mod.br("__rl_done"),
                            ], none),
                        ),
                        mod.global.set("__rt_in_pos", mod.local.get(inLen, i32)),
                        mod.br("__rl_loop"),
                    ], none)),
                ], none),
                mod.if(
                    mod.i32.and(mod.i32.eqz(mod.local.get(ret, i32)), mod.i32.gt_u(mod.local.get(lineLen, i32), mod.i32.const(0))),
                    mod.block(null, [
                        mod.i32.store(0, 0, mod.local.get(lineBuf, i32), mod.local.get(lineLen, i32)),
                        mod.local.set(ret, mod.local.get(lineBuf, i32)),
                    ], none),
                ),
                mod.local.get(ret, i32),
            ], i32),
        );
    }

    // ── __wasi_write_mem3_str_nl(fd: i32, ptrMem3: i32) -> none ──────────
    {
        const fd = 0, ptrMem3 = 1, len = 2, outBuf = 3;
        mod.addFunction(
            "__wasi_write_mem3_str_nl",
            binaryen.createType([i32, i32]),
            none,
            [i32, i32],
            mod.block(null, [
                mod.local.set(len, mod.call("__mem3_load_i32", [mod.local.get(ptrMem3, i32)], i32)),
                mod.local.set(outBuf, mod.call("__core_alloc", [mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))], i32)),
                mod.if(
                    mod.i32.gt_u(mod.local.get(len, i32), mod.i32.const(0)),
                    mod.call(
                        "__mem_copy_3_to_0",
                        [
                            mod.local.get(outBuf, i32),
                            mod.i32.add(mod.local.get(ptrMem3, i32), mod.i32.const(4)),
                            mod.local.get(len, i32),
                        ],
                        none,
                    ),
                ),
                mod.i32.store8(0, 0, mod.i32.add(mod.local.get(outBuf, i32), mod.local.get(len, i32)), mod.i32.const(10)),
                mod.drop(
                    mod.call(
                        "__wasi_write_all",
                        [mod.local.get(fd, i32), mod.local.get(outBuf, i32), mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))],
                        i32,
                    ),
                ),
            ], none),
        );
    }

    // ── __wasi_write_mem2_str_nl(fd: i32, ptrMem2: i32) -> none ──────────
    {
        const fd = 0, ptrMem2 = 1, len = 2, outBuf = 3;
        mod.addFunction(
            "__wasi_write_mem2_str_nl",
            binaryen.createType([i32, i32]),
            none,
            [i32, i32],
            mod.block(null, [
                mod.local.set(len, mod.call("__mem2_load_i32", [mod.local.get(ptrMem2, i32)], i32)),
                mod.local.set(outBuf, mod.call("__core_alloc", [mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))], i32)),
                mod.if(
                    mod.i32.gt_u(mod.local.get(len, i32), mod.i32.const(0)),
                    mod.call(
                        "__mem_copy_2_to_0",
                        [
                            mod.local.get(outBuf, i32),
                            mod.i32.add(mod.local.get(ptrMem2, i32), mod.i32.const(4)),
                            mod.local.get(len, i32),
                        ],
                        none,
                    ),
                ),
                mod.i32.store8(0, 0, mod.i32.add(mod.local.get(outBuf, i32), mod.local.get(len, i32)), mod.i32.const(10)),
                mod.drop(
                    mod.call(
                        "__wasi_write_all",
                        [mod.local.get(fd, i32), mod.local.get(outBuf, i32), mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))],
                        i32,
                    ),
                ),
            ], none),
        );
    }

    // ── Base64 + Persistent Bytes Rope Helpers ───────────────────────────
    {
        const ch = 0;
        const g = () => mod.local.get(ch, i32);
        mod.addFunction(
            "__b64_val",
            binaryen.createType([i32]),
            i32,
            [],
            mod.if(
                mod.i32.and(mod.i32.ge_u(g(), mod.i32.const(65)), mod.i32.le_u(g(), mod.i32.const(90))),
                mod.i32.sub(g(), mod.i32.const(65)),
                mod.if(
                    mod.i32.and(mod.i32.ge_u(g(), mod.i32.const(97)), mod.i32.le_u(g(), mod.i32.const(122))),
                    mod.i32.sub(g(), mod.i32.const(71)),
                    mod.if(
                        mod.i32.and(mod.i32.ge_u(g(), mod.i32.const(48)), mod.i32.le_u(g(), mod.i32.const(57))),
                        mod.i32.add(g(), mod.i32.const(4)),
                        mod.if(
                            mod.i32.eq(g(), mod.i32.const(43)),
                            mod.i32.const(62),
                            mod.if(
                                mod.i32.eq(g(), mod.i32.const(47)),
                                mod.i32.const(63),
                                mod.i32.const(-1),
                            ),
                        ),
                    ),
                ),
            ),
        );
    }

    {
        const idx = 0;
        const g = () => mod.local.get(idx, i32);
        mod.addFunction(
            "__b64_char",
            binaryen.createType([i32]),
            i32,
            [],
            mod.if(
                mod.i32.lt_u(g(), mod.i32.const(26)),
                mod.i32.add(g(), mod.i32.const(65)),
                mod.if(
                    mod.i32.lt_u(g(), mod.i32.const(52)),
                    mod.i32.add(g(), mod.i32.const(71)),
                    mod.if(
                        mod.i32.lt_u(g(), mod.i32.const(62)),
                        mod.i32.sub(g(), mod.i32.const(4)),
                        mod.if(
                            mod.i32.eq(g(), mod.i32.const(62)),
                            mod.i32.const(43),
                            mod.i32.const(47),
                        ),
                    ),
                ),
            ),
        );
    }

    {
        const h = 0, total = 1, out = 2, stack = 3, stackCap = 4, sp = 5;
        const pos = 6, node = 7, tag = 8, nlen = 9, newCap = 10, newStack = 11;
        mod.addFunction(
            "__bytes_flatten",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(total, mod.if(mod.i32.eqz(mod.local.get(h, i32)), mod.i32.const(0), mod.i32.load(4, 0, mod.local.get(h, i32)))),
                mod.local.set(out, mod.call("__core_alloc", [mod.i32.add(mod.local.get(total, i32), mod.i32.const(4))], i32)),
                mod.i32.store(0, 0, mod.local.get(out, i32), mod.local.get(total, i32)),
                mod.if(
                    mod.i32.gt_u(mod.local.get(total, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(stackCap, mod.i32.const(1024)),
                        mod.local.set(stack, mod.call("__core_alloc", [mod.i32.const(4096)], i32)),
                        mod.i32.store(0, 0, mod.local.get(stack, i32), mod.local.get(h, i32)),
                        mod.local.set(sp, mod.i32.const(1)),
                        mod.local.set(pos, mod.local.get(total, i32)),
                        mod.block("__fl_done", [
                            mod.loop("__fl_loop", mod.block(null, [
                                mod.br("__fl_done", mod.i32.eqz(mod.local.get(sp, i32))),
                                mod.local.set(sp, mod.i32.sub(mod.local.get(sp, i32), mod.i32.const(1))),
                                mod.local.set(node, mod.i32.load(0, 0, mod.i32.add(mod.local.get(stack, i32), mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2))))),
                                mod.block("__push_done", [
                                    mod.loop("__push_loop", mod.block(null, [
                                        mod.br("__push_done", mod.i32.eqz(mod.local.get(node, i32))),
                                        mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(node, i32))),
                                        mod.br("__push_done", mod.i32.ne(mod.local.get(tag, i32), mod.i32.const(2))),
                                        mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.i32.const(1))),
                                        mod.i32.store8(4, 0, mod.i32.add(mod.local.get(out, i32), mod.local.get(pos, i32)), mod.i32.load(12, 0, mod.local.get(node, i32))),
                                        mod.local.set(node, mod.i32.load(8, 0, mod.local.get(node, i32))),
                                        mod.br("__push_loop"),
                                    ], none)),
                                ], none),
                                mod.if(
                                    mod.i32.ne(mod.local.get(node, i32), mod.i32.const(0)),
                                    mod.block(null, [
                                        mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(node, i32))),
                                        mod.if(
                                            mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(1)),
                                            mod.block(null, [
                                                mod.local.set(nlen, mod.i32.load(4, 0, mod.local.get(node, i32))),
                                                mod.local.set(pos, mod.i32.sub(mod.local.get(pos, i32), mod.local.get(nlen, i32))),
                                                mod.mem.copy(
                                                    mod.i32.add(mod.i32.add(mod.local.get(out, i32), mod.i32.const(4)), mod.local.get(pos, i32)),
                                                    mod.i32.load(8, 0, mod.local.get(node, i32)),
                                                    mod.local.get(nlen, i32),
                                                ),
                                            ], none),
                                            mod.if(
                                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(3)),
                                                mod.block(null, [
                                                    mod.if(
                                                        mod.i32.gt_u(mod.i32.add(mod.local.get(sp, i32), mod.i32.const(2)), mod.local.get(stackCap, i32)),
                                                        mod.block(null, [
                                                            mod.local.set(newCap, mod.i32.shl(mod.local.get(stackCap, i32), mod.i32.const(1))),
                                                            mod.local.set(newStack, mod.call("__core_alloc", [mod.i32.shl(mod.local.get(newCap, i32), mod.i32.const(2))], i32)),
                                                            mod.mem.copy(mod.local.get(newStack, i32), mod.local.get(stack, i32), mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2))),
                                                            mod.local.set(stack, mod.local.get(newStack, i32)),
                                                            mod.local.set(stackCap, mod.local.get(newCap, i32)),
                                                        ], none),
                                                    ),
                                                    mod.i32.store(0, 0, mod.i32.add(mod.local.get(stack, i32), mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2))), mod.i32.load(8, 0, mod.local.get(node, i32))),
                                                    mod.i32.store(4, 0, mod.i32.add(mod.local.get(stack, i32), mod.i32.shl(mod.local.get(sp, i32), mod.i32.const(2))), mod.i32.load(12, 0, mod.local.get(node, i32))),
                                                    mod.local.set(sp, mod.i32.add(mod.local.get(sp, i32), mod.i32.const(2))),
                                                ], none),
                                            ),
                                        ),
                                    ], none),
                                ),
                                mod.br("__fl_loop"),
                            ], none)),
                        ], none),
                    ], none),
                ),
                mod.local.get(out, i32),
            ], i32),
        );
    }

    // =========================================================================
    // Replacements for all 15 `host.*` imports of Stage 2 `compiler.wasm`
    // =========================================================================
    const exportFn = (
        name: string,
        params: binaryen.Type,
        result: binaryen.Type,
        vars: binaryen.Type[],
        body: binaryen.ExpressionRef,
    ): void => {
        mod.addFunction(name, params, result, vars, body);
        mod.addFunctionExport(name, name);
    };

    exportFn("isOk", binaryen.createType([i32]), i32, [], mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)));
    exportFn(
        "unwrapOkOr",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.if(mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(0)), mod.i32.load(8, 0, mod.local.get(0, i32)), mod.local.get(1, i32)),
    );
    exportFn(
        "unwrapErrOr",
        binaryen.createType([i32, i32]),
        i32,
        [],
        mod.if(mod.i32.eq(mod.i32.load(0, 0, mod.local.get(0, i32)), mod.i32.const(1)), mod.i32.load(8, 0, mod.local.get(0, i32)), mod.local.get(1, i32)),
    );
    exportFn(
        "readFile",
        binaryen.createType([i32]),
        i32,
        [i32],
        mod.block(null, [
            mod.local.set(1, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
            mod.i32.store(0, 0, mod.local.get(1, i32), mod.i32.const(0)),
            mod.i32.store(8, 0, mod.local.get(1, i32), mod.global.get("__rt_stdin_str", i32)),
            mod.local.get(1, i32),
        ], i32),
    );
    exportFn(
        "print",
        binaryen.createType([i32]),
        i32,
        [],
        mod.block(null, [
            mod.global.set("__rt_last_print_str", mod.local.get(0, i32)),
            mod.local.get(0, i32),
        ], i32),
    );
    exportFn("bytes_new", none, i32, [], mod.i32.const(0));
    exportFn(
        "bytes_len",
        binaryen.createType([i32]),
        i32,
        [],
        mod.if(mod.i32.eqz(mod.local.get(0, i32)), mod.i32.const(0), mod.i32.load(4, 0, mod.local.get(0, i32))),
    );
    {
        const prev = 0, byte = 1, p = 2, prevLen = 3;
        exportFn(
            "bytes_push",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(prevLen, mod.if(mod.i32.eqz(mod.local.get(prev, i32)), mod.i32.const(0), mod.i32.load(4, 0, mod.local.get(prev, i32)))),
                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(2)),
                mod.i32.store(4, 0, mod.local.get(p, i32), mod.i32.add(mod.local.get(prevLen, i32), mod.i32.const(1))),
                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(prev, i32)),
                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.and(mod.local.get(byte, i32), mod.i32.const(0xFF))),
                mod.local.get(p, i32),
            ], i32),
        );
    }
    {
        const a = 0, b = 1, lenA = 2, lenB = 3, p = 4;
        exportFn(
            "bytes_concat",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32],
            mod.block(null, [
                mod.local.set(lenA, mod.if(mod.i32.eqz(mod.local.get(a, i32)), mod.i32.const(0), mod.i32.load(4, 0, mod.local.get(a, i32)))),
                mod.if(
                    mod.i32.eqz(mod.local.get(lenA, i32)),
                    mod.local.get(b, i32),
                    mod.block(null, [
                        mod.local.set(lenB, mod.if(mod.i32.eqz(mod.local.get(b, i32)), mod.i32.const(0), mod.i32.load(4, 0, mod.local.get(b, i32)))),
                        mod.if(
                            mod.i32.eqz(mod.local.get(lenB, i32)),
                            mod.local.get(a, i32),
                            mod.block(null, [
                                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(3)),
                                mod.i32.store(4, 0, mod.local.get(p, i32), mod.i32.add(mod.local.get(lenA, i32), mod.local.get(lenB, i32))),
                                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(a, i32)),
                                mod.i32.store(12, 0, mod.local.get(p, i32), mod.local.get(b, i32)),
                                mod.local.get(p, i32),
                            ], i32),
                        ),
                    ], i32),
                ),
            ], i32),
        );
    }
    {
        const h = 0, idx = 1, cur = 2, tag = 3, left = 4, leftLen = 5, result = 6;
        exportFn(
            "bytes_get",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(result, mod.i32.const(-1)),
                mod.if(
                    mod.i32.and(
                        mod.i32.ne(mod.local.get(h, i32), mod.i32.const(0)),
                        mod.i32.and(mod.i32.ge_s(mod.local.get(idx, i32), mod.i32.const(0)), mod.i32.lt_s(mod.local.get(idx, i32), mod.i32.load(4, 0, mod.local.get(h, i32)))),
                    ),
                    mod.block("__bg_done", [
                        mod.local.set(cur, mod.local.get(h, i32)),
                        mod.loop("__bg_loop", mod.block(null, [
                            mod.br("__bg_done", mod.i32.eqz(mod.local.get(cur, i32))),
                            mod.local.set(tag, mod.i32.load(0, 0, mod.local.get(cur, i32))),
                            mod.if(
                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(1)),
                                mod.block(null, [
                                    mod.local.set(result, mod.i32.load8_u(0, 0, mod.i32.add(mod.i32.load(8, 0, mod.local.get(cur, i32)), mod.local.get(idx, i32)))),
                                    mod.br("__bg_done"),
                                ], none),
                            ),
                            mod.if(
                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(2)),
                                mod.block(null, [
                                    mod.if(
                                        mod.i32.eq(mod.local.get(idx, i32), mod.i32.sub(mod.i32.load(4, 0, mod.local.get(cur, i32)), mod.i32.const(1))),
                                        mod.block(null, [
                                            mod.local.set(result, mod.i32.load(12, 0, mod.local.get(cur, i32))),
                                            mod.br("__bg_done"),
                                        ], none),
                                    ),
                                    mod.local.set(cur, mod.i32.load(8, 0, mod.local.get(cur, i32))),
                                    mod.br("__bg_loop"),
                                ], none),
                            ),
                            mod.if(
                                mod.i32.eq(mod.local.get(tag, i32), mod.i32.const(3)),
                                mod.block(null, [
                                    mod.local.set(left, mod.i32.load(8, 0, mod.local.get(cur, i32))),
                                    mod.local.set(leftLen, mod.if(mod.i32.eqz(mod.local.get(left, i32)), mod.i32.const(0), mod.i32.load(4, 0, mod.local.get(left, i32)))),
                                    mod.if(
                                        mod.i32.lt_s(mod.local.get(idx, i32), mod.local.get(leftLen, i32)),
                                        mod.local.set(cur, mod.local.get(left, i32)),
                                        mod.block(null, [
                                            mod.local.set(idx, mod.i32.sub(mod.local.get(idx, i32), mod.local.get(leftLen, i32))),
                                            mod.local.set(cur, mod.i32.load(12, 0, mod.local.get(cur, i32))),
                                        ], none),
                                    ),
                                    mod.br("__bg_loop"),
                                ], none),
                            ),
                            mod.br("__bg_done"),
                        ], none)),
                    ], none),
                ),
                mod.local.get(result, i32),
            ], i32),
        );
    }
    {
        const strPtr = 0, len = 1, p = 2;
        exportFn(
            "bytes_from_string",
            binaryen.createType([i32]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(len, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
                mod.if(
                    mod.i32.eqz(mod.local.get(len, i32)),
                    mod.i32.const(0),
                    mod.block(null, [
                        mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                        mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                        mod.i32.store(4, 0, mod.local.get(p, i32), mod.local.get(len, i32)),
                        mod.i32.store(8, 0, mod.local.get(p, i32), mod.i32.add(mod.local.get(strPtr, i32), mod.i32.const(4))),
                        mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                        mod.local.get(p, i32),
                    ], i32),
                ),
            ], i32),
        );
    }
    {
        const val = 0, buf = 1, p = 2;
        exportFn(
            "bytes_from_f64_le",
            binaryen.createType([f64]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(buf, mod.call("__core_alloc", [mod.i32.const(8)], i32)),
                mod.f64.store(0, 0, mod.local.get(buf, i32), mod.local.get(val, f64)),
                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                mod.i32.store(4, 0, mod.local.get(p, i32), mod.i32.const(8)),
                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(buf, i32)),
                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                mod.local.get(p, i32),
            ], i32),
        );
    }
    {
        const strPtr = 0, slen = 1, i = 2, ch = 3, neg = 4, hasDig = 5;
        const buf = 6, outLen = 7, byte = 8, signBit = 9, p = 10;
        const uval = 11, val = 12;
        exportFn(
            "bytes_from_i64_leb",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32, i64, i64],
            mod.block(null, [
                mod.local.set(slen, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
                mod.local.set(i, mod.i32.const(0)),
                mod.block("__ws_done", [
                    mod.loop("__ws_loop", mod.block(null, [
                        mod.br("__ws_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(slen, i32))),
                        mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                        mod.br("__ws_done", mod.i32.gt_u(mod.local.get(ch, i32), mod.i32.const(32))),
                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                        mod.br("__ws_loop"),
                    ], none)),
                ], none),
                mod.local.set(neg, mod.i32.const(0)),
                mod.if(
                    mod.i32.lt_u(mod.local.get(i, i32), mod.local.get(slen, i32)),
                    mod.block(null, [
                        mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                        mod.if(
                            mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(45)),
                            mod.block(null, [
                                mod.local.set(neg, mod.i32.const(1)),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                            ], none),
                            mod.if(mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(43)), mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1)))),
                        ),
                    ], none),
                ),
                mod.local.set(uval, mod.i64.const(0, 0)),
                mod.local.set(hasDig, mod.i32.const(0)),
                mod.block("__dig_done", [
                    mod.loop("__dig_loop", mod.block(null, [
                        mod.br("__dig_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(slen, i32))),
                        mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                        mod.br("__dig_done", mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(46))),
                        mod.if(
                            mod.i32.and(mod.i32.ge_u(mod.local.get(ch, i32), mod.i32.const(48)), mod.i32.le_u(mod.local.get(ch, i32), mod.i32.const(57))),
                            mod.block(null, [
                                mod.local.set(
                                    uval,
                                    mod.i64.add(
                                        mod.i64.mul(mod.local.get(uval, i64), mod.i64.const(10, 0)),
                                        mod.i64.extend_u.i32(mod.i32.sub(mod.local.get(ch, i32), mod.i32.const(48))),
                                    ),
                                ),
                                mod.local.set(hasDig, mod.i32.const(1)),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br("__dig_loop"),
                            ], none),
                            mod.block(null, [
                                mod.if(mod.i32.gt_u(mod.local.get(ch, i32), mod.i32.const(32)), mod.local.set(hasDig, mod.i32.const(0))),
                                mod.br("__dig_done"),
                            ], none),
                        ),
                    ], none)),
                ], none),
                mod.local.set(
                    val,
                    mod.if(
                        mod.i32.eqz(mod.local.get(hasDig, i32)),
                        mod.i64.const(0, 0),
                        mod.if(mod.local.get(neg, i32), mod.i64.sub(mod.i64.const(0, 0), mod.local.get(uval, i64)), mod.local.get(uval, i64)),
                    ),
                ),
                mod.local.set(buf, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.local.set(outLen, mod.i32.const(0)),
                mod.block("__leb_done", [
                    mod.loop("__leb_loop", mod.block(null, [
                        mod.local.set(byte, mod.i32.wrap.i64(mod.i64.and(mod.local.get(val, i64), mod.i64.const(0x7F, 0)))),
                        mod.local.set(val, mod.i64.shr_s(mod.local.get(val, i64), mod.i64.const(7, 0))),
                        mod.local.set(signBit, mod.i32.and(mod.local.get(byte, i32), mod.i32.const(0x40))),
                        mod.if(
                            mod.i32.or(
                                mod.i32.and(mod.i64.eqz(mod.local.get(val, i64)), mod.i32.eqz(mod.local.get(signBit, i32))),
                                mod.i32.and(mod.i64.eq(mod.local.get(val, i64), mod.i64.const(-1, -1)), mod.i32.ne(mod.local.get(signBit, i32), mod.i32.const(0))),
                            ),
                            mod.block(null, [
                                mod.i32.store8(0, 0, mod.i32.add(mod.local.get(buf, i32), mod.local.get(outLen, i32)), mod.local.get(byte, i32)),
                                mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))),
                                mod.br("__leb_done"),
                            ], none),
                            mod.block(null, [
                                mod.i32.store8(0, 0, mod.i32.add(mod.local.get(buf, i32), mod.local.get(outLen, i32)), mod.i32.or(mod.local.get(byte, i32), mod.i32.const(0x80))),
                                mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))),
                                mod.br("__leb_loop"),
                            ], none),
                        ),
                    ], none)),
                ], none),
                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                mod.i32.store(4, 0, mod.local.get(p, i32), mod.local.get(outLen, i32)),
                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(buf, i32)),
                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                mod.local.get(p, i32),
            ], i32),
        );
    }
    {
        const strPtr = 0, slen = 1, maxOut = 2, buf = 3, outLen = 4;
        const acc = 5, bits = 6, i = 7, ch = 8, v = 9, p = 10;
        exportFn(
            "bytes_from_base64",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(slen, mod.i32.load(0, 0, mod.local.get(strPtr, i32))),
                mod.if(
                    mod.i32.eqz(mod.local.get(slen, i32)),
                    mod.i32.const(0),
                    mod.block(null, [
                        mod.local.set(maxOut, mod.i32.add(mod.i32.shr_u(mod.i32.mul(mod.local.get(slen, i32), mod.i32.const(3)), mod.i32.const(2)), mod.i32.const(4))),
                        mod.local.set(buf, mod.call("__core_alloc", [mod.local.get(maxOut, i32)], i32)),
                        mod.local.set(outLen, mod.i32.const(0)),
                        mod.local.set(acc, mod.i32.const(0)),
                        mod.local.set(bits, mod.i32.const(0)),
                        mod.local.set(i, mod.i32.const(0)),
                        mod.block("__b64d_done", [
                            mod.loop("__b64d_loop", mod.block(null, [
                                mod.br("__b64d_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(slen, i32))),
                                mod.local.set(ch, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(strPtr, i32), mod.local.get(i, i32)))),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br("__b64d_done", mod.i32.eq(mod.local.get(ch, i32), mod.i32.const(61))),
                                mod.local.set(v, mod.call("__b64_val", [mod.local.get(ch, i32)], i32)),
                                mod.br("__b64d_loop", mod.i32.lt_s(mod.local.get(v, i32), mod.i32.const(0))),
                                mod.local.set(acc, mod.i32.or(mod.i32.shl(mod.local.get(acc, i32), mod.i32.const(6)), mod.local.get(v, i32))),
                                mod.local.set(bits, mod.i32.add(mod.local.get(bits, i32), mod.i32.const(6))),
                                mod.if(
                                    mod.i32.ge_u(mod.local.get(bits, i32), mod.i32.const(8)),
                                    mod.block(null, [
                                        mod.local.set(bits, mod.i32.sub(mod.local.get(bits, i32), mod.i32.const(8))),
                                        mod.i32.store8(
                                            0, 0,
                                            mod.i32.add(mod.local.get(buf, i32), mod.local.get(outLen, i32)),
                                            mod.i32.and(mod.i32.shr_u(mod.local.get(acc, i32), mod.local.get(bits, i32)), mod.i32.const(0xFF)),
                                        ),
                                        mod.local.set(outLen, mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))),
                                    ], none),
                                ),
                                mod.br("__b64d_loop"),
                            ], none)),
                        ], none),
                        mod.if(
                            mod.i32.eqz(mod.local.get(outLen, i32)),
                            mod.i32.const(0),
                            mod.block(null, [
                                mod.local.set(p, mod.call("__core_alloc", [mod.i32.const(16)], i32)),
                                mod.i32.store(0, 0, mod.local.get(p, i32), mod.i32.const(1)),
                                mod.i32.store(4, 0, mod.local.get(p, i32), mod.local.get(outLen, i32)),
                                mod.i32.store(8, 0, mod.local.get(p, i32), mod.local.get(buf, i32)),
                                mod.i32.store(12, 0, mod.local.get(p, i32), mod.i32.const(0)),
                                mod.local.get(p, i32),
                            ], i32),
                        ),
                    ], i32),
                ),
            ], i32),
        );
    }
    // 15. bytes_to_base64(h: i32) -> String
    // Fast path: when `__rt_raw_mode != 0` (CLI `--raw-wasm` or `check`), skip base64!
    {
        const h = 0, flat = 1, n = 2, b64Len = 3, out = 4, i = 5, o = 6;
        const b0 = 7, b1 = 8, b2 = 9, rem = 10;
        exportFn(
            "bytes_to_base64",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.global.set("__rt_last_wasm_handle", mod.local.get(h, i32)),
                mod.if(
                    mod.i32.ne(mod.global.get("__rt_raw_mode", i32), mod.i32.const(0)),
                    mod.call("__rt_get_empty_str", [], i32),
                    mod.block(null, [
                        mod.local.set(flat, mod.call("__bytes_flatten", [mod.local.get(h, i32)], i32)),
                        mod.local.set(n, mod.i32.load(0, 0, mod.local.get(flat, i32))),
                        mod.global.set("__rt_last_wasm_flat", mod.local.get(flat, i32)),
                        mod.global.set("__rt_last_wasm_size", mod.local.get(n, i32)),
                        mod.if(
                            mod.i32.eqz(mod.local.get(n, i32)),
                            mod.call("__rt_get_empty_str", [], i32),
                            mod.block(null, [
                                mod.local.set(
                                    b64Len,
                                    mod.i32.shl(
                                        mod.i32.div_s(mod.i32.add(mod.local.get(n, i32), mod.i32.const(2)), mod.i32.const(3)),
                                        mod.i32.const(2),
                                    ),
                                ),
                                mod.local.set(out, mod.call("__core_alloc", [mod.i32.add(mod.local.get(b64Len, i32), mod.i32.const(4))], i32)),
                                mod.i32.store(0, 0, mod.local.get(out, i32), mod.local.get(b64Len, i32)),
                                mod.local.set(i, mod.i32.const(0)),
                                mod.local.set(o, mod.i32.const(0)),
                                mod.block("__b64e_done", [
                                    mod.loop("__b64e_loop", mod.block(null, [
                                        mod.br("__b64e_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(n, i32))),
                                        mod.local.set(rem, mod.i32.sub(mod.local.get(n, i32), mod.local.get(i, i32))),
                                        mod.local.set(b0, mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(flat, i32), mod.local.get(i, i32)))),
                                        mod.local.set(b1, mod.if(mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(1)), mod.i32.load8_u(5, 0, mod.i32.add(mod.local.get(flat, i32), mod.local.get(i, i32))), mod.i32.const(0))),
                                        mod.local.set(b2, mod.if(mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(2)), mod.i32.load8_u(6, 0, mod.i32.add(mod.local.get(flat, i32), mod.local.get(i, i32))), mod.i32.const(0))),
                                        mod.i32.store8(4, 0, mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)), mod.call("__b64_char", [mod.i32.shr_u(mod.local.get(b0, i32), mod.i32.const(2))], i32)),
                                        mod.i32.store8(5, 0, mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)), mod.call("__b64_char", [mod.i32.or(mod.i32.shl(mod.i32.and(mod.local.get(b0, i32), mod.i32.const(0x03)), mod.i32.const(4)), mod.i32.shr_u(mod.local.get(b1, i32), mod.i32.const(4)))], i32)),
                                        mod.i32.store8(
                                            6, 0,
                                            mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)),
                                            mod.if(
                                                mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(1)),
                                                mod.call("__b64_char", [mod.i32.or(mod.i32.shl(mod.i32.and(mod.local.get(b1, i32), mod.i32.const(0x0F)), mod.i32.const(2)), mod.i32.shr_u(mod.local.get(b2, i32), mod.i32.const(6)))], i32),
                                                mod.i32.const(61),
                                            ),
                                        ),
                                        mod.i32.store8(
                                            7, 0,
                                            mod.i32.add(mod.local.get(out, i32), mod.local.get(o, i32)),
                                            mod.if(
                                                mod.i32.gt_u(mod.local.get(rem, i32), mod.i32.const(2)),
                                                mod.call("__b64_char", [mod.i32.and(mod.local.get(b2, i32), mod.i32.const(0x3F))], i32),
                                                mod.i32.const(61),
                                            ),
                                        ),
                                        mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(3))),
                                        mod.local.set(o, mod.i32.add(mod.local.get(o, i32), mod.i32.const(4))),
                                        mod.br("__b64e_loop"),
                                    ], none)),
                                ], none),
                                mod.local.get(out, i32),
                            ], i32),
                        ),
                    ], i32),
                ),
            ], i32),
        );
    }

    // =========================================================================
    // Cross-memory `__edict_bridge.*` implementations
    // =========================================================================

    // 1. bridge_run_compiler(astPtrMem3: i32, useChecked: i32) -> i32 (0=ok, 1=err)
    {
        const astMem3 = 0, useChecked = 1, savedHeap = 2, astLen = 3, astMem0 = 4;
        const rc = 5, printPtr = 6, outLen = 7, outMem3 = 8, flatPtr = 9, wLen = 10, wMem1 = 11;
        exportFn(
            "bridge_run_compiler",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(savedHeap, mod.call("__core_get_heap_ptr", [], i32)),
                mod.local.set(astLen, mod.call("__mem3_load_i32", [mod.local.get(astMem3, i32)], i32)),
                mod.local.set(astMem0, mod.call("__core_alloc", [mod.i32.add(mod.local.get(astLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_3_to_0", [mod.local.get(astMem0, i32), mod.local.get(astMem3, i32), mod.i32.add(mod.local.get(astLen, i32), mod.i32.const(4))], none),
                mod.global.set("__rt_raw_mode", mod.i32.const(0)),
                mod.global.set("__rt_stdin_str", mod.local.get(astMem0, i32)),
                mod.global.set("__rt_last_print_str", mod.i32.const(0)),
                mod.global.set("__rt_last_wasm_handle", mod.i32.const(0)),
                mod.global.set("__rt_last_wasm_flat", mod.i32.const(0)),
                mod.global.set("__rt_last_wasm_size", mod.i32.const(0)),
                mod.global.set("__rt_last_out_mem3", mod.i32.const(0)),
                mod.global.set("__rt_last_wasm_mem1", mod.i32.const(0)),
                mod.local.set(
                    rc,
                    mod.if(
                        mod.i32.ne(mod.local.get(useChecked, i32), mod.i32.const(0)),
                        mod.call("__core_compile_checked", [], i32),
                        mod.call("__core_main", [], i32),
                    ),
                ),
                // Copy print output (base64 WASM or structured error JSON) from memory 0 -> memory 3
                mod.local.set(printPtr, mod.global.get("__rt_last_print_str", i32)),
                mod.if(
                    mod.i32.ne(mod.local.get(printPtr, i32), mod.i32.const(0)),
                    mod.block(null, [
                        mod.local.set(outLen, mod.i32.load(0, 0, mod.local.get(printPtr, i32))),
                        mod.local.set(outMem3, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_3", [mod.local.get(outMem3, i32), mod.local.get(printPtr, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                        mod.global.set("__rt_last_out_mem3", mod.local.get(outMem3, i32)),
                    ], none),
                    mod.block(null, [
                        mod.local.set(outMem3, mod.call("__cli_alloc", [mod.i32.const(4)], i32)),
                        mod.call("__mem3_store_i32", [mod.local.get(outMem3, i32), mod.i32.const(0)], none),
                        mod.global.set("__rt_last_out_mem3", mod.local.get(outMem3, i32)),
                    ], none),
                ),
                // Copy flattened raw WASM bytes from memory 0 -> memory 1 (clean arena) before resetting memory 0
                mod.local.set(flatPtr, mod.global.get("__rt_last_wasm_flat", i32)),
                mod.if(
                    mod.i32.and(mod.i32.eqz(mod.local.get(rc, i32)), mod.i32.ne(mod.local.get(flatPtr, i32), mod.i32.const(0))),
                    mod.block(null, [
                        mod.call("__wat_set_heap_ptr", [mod.global.get("__rt_wat_base", i32)], none),
                        mod.local.set(wLen, mod.i32.load(0, 0, mod.local.get(flatPtr, i32))),
                        mod.local.set(wMem1, mod.call("__wat_alloc", [mod.i32.add(mod.local.get(wLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_1", [mod.local.get(wMem1, i32), mod.local.get(flatPtr, i32), mod.i32.add(mod.local.get(wLen, i32), mod.i32.const(4))], none),
                        mod.global.set("__rt_last_wasm_mem1", mod.local.get(wMem1, i32)),
                    ], none),
                ),
                mod.call("__core_set_heap_ptr", [mod.local.get(savedHeap, i32)], none),
                mod.local.get(rc, i32),
            ], i32),
        );
    }

    // 2. bridge_last_output() -> i32 (String ptr on memory 3)
    exportFn("bridge_last_output", none, i32, [], mod.global.get("__rt_last_out_mem3", i32));

    // 3. bridge_last_wasm_size() -> i32
    exportFn("bridge_last_wasm_size", none, i32, [], mod.global.get("__rt_last_wasm_size", i32));

    // 4. bridge_disassemble_last_wasm() -> i32 (String ptr on memory 3)
    {
        const wMem1 = 0, watMem1 = 1, watLen = 2, watMem3 = 3;
        exportFn(
            "bridge_disassemble_last_wasm",
            none,
            i32,
            [i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(wMem1, mod.global.get("__rt_last_wasm_mem1", i32)),
                mod.if(
                    mod.i32.eqz(mod.local.get(wMem1, i32)),
                    mod.block(null, [
                        mod.local.set(watMem3, mod.call("__cli_alloc", [mod.i32.const(4)], i32)),
                        mod.call("__mem3_store_i32", [mod.local.get(watMem3, i32), mod.i32.const(0)], none),
                        mod.local.get(watMem3, i32),
                    ], i32),
                    mod.block(null, [
                        mod.local.set(watMem1, mod.call("__wat_disassemble_wasm", [mod.local.get(wMem1, i32)], i32)),
                        mod.local.set(watLen, mod.call("__mem1_load_i32", [mod.local.get(watMem1, i32)], i32)),
                        mod.local.set(watMem3, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(watLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_1_to_3", [mod.local.get(watMem3, i32), mod.local.get(watMem1, i32), mod.i32.add(mod.local.get(watLen, i32), mod.i32.const(4))], none),
                        mod.call("__wat_set_heap_ptr", [mod.global.get("__rt_wat_base", i32)], none),
                        mod.global.set("__rt_last_wasm_mem1", mod.i32.const(0)),
                        mod.local.get(watMem3, i32),
                    ], i32),
                ),
            ], i32),
        );
    }

    // 5. bridge_run_lint(modPtrMem3: i32) -> i32 (String ptr on memory 3)
    {
        const inMem3 = 0, inLen = 1, inMem2 = 2, outMem2 = 3, outLen = 4, outMem3 = 5;
        exportFn(
            "bridge_run_lint",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.call("__tools_set_heap_ptr", [mod.global.get("__rt_tools_base", i32)], none),
                mod.local.set(inLen, mod.call("__mem3_load_i32", [mod.local.get(inMem3, i32)], i32)),
                mod.local.set(inMem2, mod.call("__tools_alloc", [mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_3_to_2", [mod.local.get(inMem2, i32), mod.local.get(inMem3, i32), mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], none),
                mod.local.set(outMem2, mod.call("__tools_edict_lint", [mod.local.get(inMem2, i32)], i32)),
                mod.local.set(outLen, mod.call("__mem2_load_i32", [mod.local.get(outMem2, i32)], i32)),
                mod.local.set(outMem3, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_2_to_3", [mod.local.get(outMem3, i32), mod.local.get(outMem2, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                mod.call("__tools_set_heap_ptr", [mod.global.get("__rt_tools_base", i32)], none),
                mod.local.get(outMem3, i32),
            ], i32),
        );
    }

    // 6. bridge_run_patch(modPtrMem3: i32, patchPtrMem3: i32) -> i32 (String ptr on memory 3)
    {
        const mMem3 = 0, pMem3 = 1, mLen = 2, pLen = 3, mMem2 = 4, pMem2 = 5, outMem2 = 6, outLen = 7, outMem3 = 8;
        exportFn(
            "bridge_run_patch",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.call("__tools_set_heap_ptr", [mod.global.get("__rt_tools_base", i32)], none),
                mod.local.set(mLen, mod.call("__mem3_load_i32", [mod.local.get(mMem3, i32)], i32)),
                mod.local.set(mMem2, mod.call("__tools_alloc", [mod.i32.add(mod.local.get(mLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_3_to_2", [mod.local.get(mMem2, i32), mod.local.get(mMem3, i32), mod.i32.add(mod.local.get(mLen, i32), mod.i32.const(4))], none),
                mod.local.set(pLen, mod.call("__mem3_load_i32", [mod.local.get(pMem3, i32)], i32)),
                mod.local.set(pMem2, mod.call("__tools_alloc", [mod.i32.add(mod.local.get(pLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_3_to_2", [mod.local.get(pMem2, i32), mod.local.get(pMem3, i32), mod.i32.add(mod.local.get(pLen, i32), mod.i32.const(4))], none),
                mod.local.set(outMem2, mod.call("__tools_edict_patch", [mod.local.get(mMem2, i32), mod.local.get(pMem2, i32)], i32)),
                mod.local.set(outLen, mod.call("__mem2_load_i32", [mod.local.get(outMem2, i32)], i32)),
                mod.local.set(outMem3, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_2_to_3", [mod.local.get(outMem3, i32), mod.local.get(outMem2, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                mod.call("__tools_set_heap_ptr", [mod.global.get("__rt_tools_base", i32)], none),
                mod.local.get(outMem3, i32),
            ], i32),
        );
    }

    // 7. bridge_run_compose(fragsPtrMem3: i32) -> i32 (String ptr on memory 3)
    {
        const inMem3 = 0, inLen = 1, inMem2 = 2, outMem2 = 3, outLen = 4, outMem3 = 5;
        exportFn(
            "bridge_run_compose",
            binaryen.createType([i32]),
            i32,
            [i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.call("__tools_set_heap_ptr", [mod.global.get("__rt_tools_base", i32)], none),
                mod.local.set(inLen, mod.call("__mem3_load_i32", [mod.local.get(inMem3, i32)], i32)),
                mod.local.set(inMem2, mod.call("__tools_alloc", [mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_3_to_2", [mod.local.get(inMem2, i32), mod.local.get(inMem3, i32), mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], none),
                mod.local.set(outMem2, mod.call("__tools_edict_compose", [mod.local.get(inMem2, i32)], i32)),
                mod.local.set(outLen, mod.call("__mem2_load_i32", [mod.local.get(outMem2, i32)], i32)),
                mod.local.set(outMem3, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_2_to_3", [mod.local.get(outMem3, i32), mod.local.get(outMem2, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                mod.call("__tools_set_heap_ptr", [mod.global.get("__rt_tools_base", i32)], none),
                mod.local.get(outMem3, i32),
            ], i32),
        );
    }

    // 8. bridge_run_emit_bridge(modPtrMem3: i32, targetPtrMem3: i32) -> i32 (String ptr on memory 3)
    {
        const mMem3 = 0, tMem3 = 1, mLen = 2, tLen = 3, mMem4 = 4, tMem4 = 5, outMem4 = 6, outLen = 7, outMem3 = 8;
        exportFn(
            "bridge_run_emit_bridge",
            binaryen.createType([i32, i32]),
            i32,
            [i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.call("__bridge_set_heap_ptr", [mod.global.get("__rt_bridge_base", i32)], none),
                mod.local.set(mLen, mod.call("__mem3_load_i32", [mod.local.get(mMem3, i32)], i32)),
                mod.local.set(mMem4, mod.call("__bridge_alloc", [mod.i32.add(mod.local.get(mLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_3_to_4", [mod.local.get(mMem4, i32), mod.local.get(mMem3, i32), mod.i32.add(mod.local.get(mLen, i32), mod.i32.const(4))], none),
                mod.local.set(tLen, mod.call("__mem3_load_i32", [mod.local.get(tMem3, i32)], i32)),
                mod.local.set(tMem4, mod.call("__bridge_alloc", [mod.i32.add(mod.local.get(tLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_3_to_4", [mod.local.get(tMem4, i32), mod.local.get(tMem3, i32), mod.i32.add(mod.local.get(tLen, i32), mod.i32.const(4))], none),
                mod.local.set(outMem4, mod.call("__bridge_emit_bridge", [mod.local.get(mMem4, i32), mod.local.get(tMem4, i32)], i32)),
                mod.local.set(outLen, mod.call("__mem4_load_i32", [mod.local.get(outMem4, i32)], i32)),
                mod.local.set(outMem3, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                mod.call("__mem_copy_4_to_3", [mod.local.get(outMem3, i32), mod.local.get(outMem4, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                mod.call("__bridge_set_heap_ptr", [mod.global.get("__rt_bridge_base", i32)], none),
                mod.local.get(outMem3, i32),
            ], i32),
        );
    }

    // 9. bridge_set_exit_code(code: i32) -> i32
    exportFn(
        "bridge_set_exit_code",
        binaryen.createType([i32]),
        i32,
        [],
        mod.block(null, [
            mod.global.set("__rt_exit_code", mod.local.get(0, i32)),
            mod.local.get(0, i32),
        ], i32),
    );

    // ── __cstr_to_edict_str(cstr: i32) -> i32 (Edict String on mem 0) ───
    {
        const cstr = 0, len = 1, out = 2;
        mod.addFunction(
            "__cstr_to_edict_str",
            binaryen.createType([i32]),
            i32,
            [i32, i32],
            mod.block(null, [
                mod.local.set(len, mod.i32.const(0)),
                mod.block("__cstr_done", [
                    mod.loop("__cstr_loop", mod.block(null, [
                        mod.br(
                            "__cstr_done",
                            mod.i32.eqz(mod.i32.load8_u(0, 0, mod.i32.add(mod.local.get(cstr, i32), mod.local.get(len, i32)))),
                        ),
                        mod.local.set(len, mod.i32.add(mod.local.get(len, i32), mod.i32.const(1))),
                        mod.br("__cstr_loop"),
                    ], none)),
                ], none),
                mod.local.set(out, mod.call("__core_alloc", [mod.i32.add(mod.local.get(len, i32), mod.i32.const(4))], i32)),
                mod.i32.store(0, 0, mod.local.get(out, i32), mod.local.get(len, i32)),
                mod.if(
                    mod.i32.gt_u(mod.local.get(len, i32), mod.i32.const(0)),
                    mod.mem.copy(
                        mod.i32.add(mod.local.get(out, i32), mod.i32.const(4)),
                        mod.local.get(cstr, i32),
                        mod.local.get(len, i32),
                    ),
                ),
                mod.local.get(out, i32),
            ], i32),
        );
    }

    // =========================================================================
    // WASI argv Parser: subcommand (`argv[1]`) + flags (`argv[2..]`)
    // =========================================================================
    {
        const sc = 0, err = 1, argc = 2, bufSize = 3, argvPtr = 4, argvBuf = 5, i = 6, cstr = 7;
        mod.addFunction(
            "__wasi_parse_cli_args",
            none,
            none,
            [i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.local.set(
                    err,
                    mod.call(
                        "__wasi_args_sizes_get",
                        [
                            mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_NBYTES)),
                            mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_SIZE2)),
                        ],
                        i32,
                    ),
                ),
                mod.local.set(argc, mod.i32.load(OFF_NBYTES, 0, mod.local.get(sc, i32))),
                mod.local.set(bufSize, mod.i32.load(OFF_SIZE2, 0, mod.local.get(sc, i32))),
                mod.if(
                    mod.i32.and(mod.i32.eqz(mod.local.get(err, i32)), mod.i32.gt_u(mod.local.get(argc, i32), mod.i32.const(1))),
                    mod.block(null, [
                        mod.local.set(argvPtr, mod.call("__core_alloc", [mod.i32.shl(mod.local.get(argc, i32), mod.i32.const(2))], i32)),
                        mod.local.set(argvBuf, mod.call("__core_alloc", [mod.local.get(bufSize, i32)], i32)),
                        mod.drop(mod.call("__wasi_args_get", [mod.local.get(argvPtr, i32), mod.local.get(argvBuf, i32)], i32)),
                        // Parse subcommand in argv[1]
                        mod.local.set(cstr, mod.i32.load(4, 0, mod.local.get(argvPtr, i32))),
                        mod.if(
                            mod.i32.or(emitCheckCstrEq(mod, cstr, "version"), emitCheckCstrEq(mod, cstr, "--version")),
                            mod.global.set("__rt_cmd", mod.i32.const(CMD_VERSION)),
                            mod.if(
                                emitCheckCstrEq(mod, cstr, "check"),
                                mod.global.set("__rt_cmd", mod.i32.const(CMD_CHECK)),
                                mod.if(
                                    emitCheckCstrEq(mod, cstr, "compile"),
                                    mod.global.set("__rt_cmd", mod.i32.const(CMD_COMPILE)),
                                    mod.if(
                                        emitCheckCstrEq(mod, cstr, "lint"),
                                        mod.global.set("__rt_cmd", mod.i32.const(CMD_LINT)),
                                        mod.if(
                                            emitCheckCstrEq(mod, cstr, "patch"),
                                            mod.global.set("__rt_cmd", mod.i32.const(CMD_PATCH)),
                                            mod.if(
                                                emitCheckCstrEq(mod, cstr, "compose"),
                                                mod.global.set("__rt_cmd", mod.i32.const(CMD_COMPOSE)),
                                                mod.if(
                                                    emitCheckCstrEq(mod, cstr, "mcp"),
                                                    mod.global.set("__rt_cmd", mod.i32.const(CMD_MCP)),
                                                    mod.if(
                                                        emitCheckCstrEq(mod, cstr, "bridge"),
                                                        mod.global.set("__rt_cmd", mod.i32.const(CMD_BRIDGE)),
                                                    ),
                                                ),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                        // Parse optional flags in argv[2..argc-1]
                        mod.local.set(i, mod.i32.const(2)),
                        mod.block("__flags_done", [
                            mod.loop("__flags_loop", mod.block(null, [
                                mod.br("__flags_done", mod.i32.ge_u(mod.local.get(i, i32), mod.local.get(argc, i32))),
                                mod.local.set(
                                    cstr,
                                    mod.i32.load(0, 0, mod.i32.add(mod.local.get(argvPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2)))),
                                ),
                                mod.if(emitCheckCstrEq(mod, cstr, "--raw-wasm"), mod.global.set("__rt_raw_mode", mod.i32.const(1))),
                                mod.if(emitCheckCstrEq(mod, cstr, "--checked"), mod.global.set("__rt_checked_mode", mod.i32.const(1))),
                                mod.if(emitCheckCstrEq(mod, cstr, "--wat"), mod.global.set("__rt_wat_mode", mod.i32.const(1))),
                                mod.if(
                                    emitCheckCstrEq(mod, cstr, "--target"),
                                    mod.if(
                                        mod.i32.lt_u(mod.i32.add(mod.local.get(i, i32), mod.i32.const(1)), mod.local.get(argc, i32)),
                                        mod.block(null, [
                                            mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                            mod.local.set(
                                                cstr,
                                                mod.i32.load(0, 0, mod.i32.add(mod.local.get(argvPtr, i32), mod.i32.shl(mod.local.get(i, i32), mod.i32.const(2)))),
                                            ),
                                            mod.global.set("__rt_target_str", mod.call("__cstr_to_edict_str", [mod.local.get(cstr, i32)], i32)),
                                        ], none),
                                        mod.global.set("__rt_target_str", mod.call("__cstr_to_edict_str", [mod.local.get(cstr, i32)], i32)),
                                    ),
                                ),
                                mod.if(
                                    emitCheckCstrPrefix(mod, cstr, "--target="),
                                    mod.global.set(
                                        "__rt_target_str",
                                        mod.call("__cstr_to_edict_str", [mod.i32.add(mod.local.get(cstr, i32), mod.i32.const(9))], i32),
                                    ),
                                ),
                                mod.local.set(i, mod.i32.add(mod.local.get(i, i32), mod.i32.const(1))),
                                mod.br("__flags_loop"),
                            ], none)),
                        ], none),
                    ], none),
                ),
            ], none),
        );
    }

    // ── MCP stdio server loop (invoked by `edict mcp`) ───────────────────
    {
        const compBase = 0, cliBase = 1, lineMem0 = 2, lineLen = 3;
        const lineMem3 = 4, respMem3 = 5, respLen = 6;
        mod.addFunction(
            "__run_mcp_server",
            none,
            none,
            [i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.global.set("__rt_in_buf", mod.call("__core_alloc", [mod.i32.const(STDIN_BUF_BYTES)], i32)),
                mod.global.set("__rt_in_pos", mod.i32.const(0)),
                mod.global.set("__rt_in_len", mod.i32.const(0)),
                mod.global.set("__rt_in_eof", mod.i32.const(0)),
                mod.local.set(compBase, mod.call("__core_get_heap_ptr", [], i32)),
                mod.local.set(cliBase, mod.call("__cli_get_heap_ptr", [], i32)),
                mod.block("__srv_done", [
                    mod.loop("__srv_loop", mod.block(null, [
                        mod.call("__core_set_heap_ptr", [mod.local.get(compBase, i32)], none),
                        mod.call("__wat_set_heap_ptr", [mod.global.get("__rt_wat_base", i32)], none),
                        mod.call("__tools_set_heap_ptr", [mod.global.get("__rt_tools_base", i32)], none),
                        mod.call("__bridge_set_heap_ptr", [mod.global.get("__rt_bridge_base", i32)], none),
                        mod.call("__cli_set_heap_ptr", [mod.local.get(cliBase, i32)], none),
                        mod.local.set(lineMem0, mod.call("__wasi_read_line", [], i32)),
                        mod.br("__srv_done", mod.i32.eqz(mod.local.get(lineMem0, i32))),
                        mod.local.set(lineLen, mod.i32.load(0, 0, mod.local.get(lineMem0, i32))),
                        mod.br("__srv_loop", mod.i32.eqz(mod.local.get(lineLen, i32))),
                        mod.local.set(lineMem3, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(lineLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_3", [mod.local.get(lineMem3, i32), mod.local.get(lineMem0, i32), mod.i32.add(mod.local.get(lineLen, i32), mod.i32.const(4))], none),
                        mod.call("__core_set_heap_ptr", [mod.local.get(compBase, i32)], none),
                        mod.local.set(respMem3, mod.call("__cli_handle_mcp_line", [mod.local.get(lineMem3, i32)], i32)),
                        mod.local.set(respLen, mod.call("__mem3_load_i32", [mod.local.get(respMem3, i32)], i32)),
                        mod.if(
                            mod.i32.gt_u(mod.local.get(respLen, i32), mod.i32.const(0)),
                            mod.call("__wasi_write_mem3_str_nl", [mod.i32.const(1), mod.local.get(respMem3, i32)], none),
                        ),
                        mod.br("__srv_loop"),
                    ], none)),
                ], none),
                mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
            ], none),
        );
    }

    // =========================================================================
    // WASI Preview 1 Entrypoint: `_start()`
    // =========================================================================
    {
        const sc = 0, cmd = 1, rc = 2, inMem0 = 3, inLen = 4;
        const pAux = 5, outPtr = 6, outLen = 7, flat = 8, wMem1 = 9;
        const okJson = "{\"ok\":true}\n";
        const jsonPrefix = "{\"ok\":true,\"wasm\":\"";
        const jsonSuffix = "\"}\n";
        const unknownErr = "{\"error\":\"unknown_command\",\"supported\":[\"version\",\"check\",\"compile\",\"lint\",\"patch\",\"compose\",\"bridge\",\"mcp\"]}\n";

        exportFn(
            "_start",
            none,
            none,
            [i32, i32, i32, i32, i32, i32, i32, i32, i32, i32],
            mod.block(null, [
                mod.local.set(sc, mod.call("__rt_ensure_scratch", [], i32)),
                mod.drop(mod.call("__rt_get_empty_str", [], i32)),
                mod.global.set("__rt_wat_base", mod.call("__wat_get_heap_ptr", [], i32)),
                mod.global.set("__rt_tools_base", mod.call("__tools_get_heap_ptr", [], i32)),
                mod.global.set("__rt_bridge_base", mod.call("__bridge_get_heap_ptr", [], i32)),
                mod.call("__wasi_parse_cli_args", [], none),
                mod.local.set(cmd, mod.global.get("__rt_cmd", i32)),

                // ── 1. `version` ──────────────────────────────────────────
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_VERSION)),
                    mod.block(null, [
                        mod.local.set(outPtr, mod.call("__cli_version_json", [], i32)),
                        mod.call("__wasi_write_mem3_str_nl", [mod.i32.const(1), mod.local.get(outPtr, i32)], none),
                        mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
                    ], none),
                ),

                // ── 2. `mcp` ──────────────────────────────────────────────
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_MCP)),
                    mod.call("__run_mcp_server", [], none),
                ),

                // ── 3. `check` ────────────────────────────────────────────
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_CHECK)),
                    mod.block(null, [
                        mod.global.set("__rt_raw_mode", mod.i32.const(1)),
                        mod.global.set("__rt_stdin_str", mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(65536)], i32)),
                        mod.local.set(rc, mod.call("__core_main", [], i32)),
                        mod.if(
                            mod.i32.eqz(mod.local.get(rc, i32)),
                            mod.block(null, [
                                ...emitStoreAscii(mod, () => mod.local.get(sc, i32), OFF_TEXT, okJson),
                                mod.drop(mod.call("__wasi_write_all", [mod.i32.const(1), mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_TEXT)), mod.i32.const(okJson.length)], i32)),
                                mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
                            ], none),
                            mod.block(null, [
                                mod.local.set(outPtr, mod.global.get("__rt_last_print_str", i32)),
                                mod.if(
                                    mod.i32.ne(mod.local.get(outPtr, i32), mod.i32.const(0)),
                                    mod.drop(mod.call("__wasi_write_all", [mod.i32.const(2), mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.i32.load(0, 0, mod.local.get(outPtr, i32))], i32)),
                                ),
                                mod.call("__wasi_proc_exit", [mod.i32.const(1)], none),
                            ], none),
                        ),
                    ], none),
                ),

                // ── 4. `compile [--checked] [--raw-wasm] [--wat]` ─────────
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_COMPILE)),
                    mod.block(null, [
                        mod.global.set("__rt_stdin_str", mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(65536)], i32)),
                        mod.local.set(
                            rc,
                            mod.if(
                                mod.i32.ne(mod.global.get("__rt_checked_mode", i32), mod.i32.const(0)),
                                mod.call("__core_compile_checked", [], i32),
                                mod.call("__core_main", [], i32),
                            ),
                        ),
                        mod.if(
                            mod.i32.eqz(mod.local.get(rc, i32)),
                            mod.if(
                                mod.i32.ne(mod.global.get("__rt_raw_mode", i32), mod.i32.const(0)),
                                // --raw-wasm: write exact raw binary WASM bytes to stdout
                                mod.block(null, [
                                    mod.local.set(flat, mod.call("__bytes_flatten", [mod.global.get("__rt_last_wasm_handle", i32)], i32)),
                                    mod.drop(mod.call("__wasi_write_all", [mod.i32.const(1), mod.i32.add(mod.local.get(flat, i32), mod.i32.const(4)), mod.i32.load(0, 0, mod.local.get(flat, i32))], i32)),
                                    mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
                                ], none),
                                mod.if(
                                    mod.i32.ne(mod.global.get("__rt_wat_mode", i32), mod.i32.const(0)),
                                    // --wat: copy b64 -> mem3, raw wasm -> mem1, emit `{ ok: true, wasm, sizeBytes, wat }`
                                    mod.block(null, [
                                        mod.local.set(outPtr, mod.global.get("__rt_last_print_str", i32)),
                                        mod.local.set(outLen, mod.if(mod.i32.ne(mod.local.get(outPtr, i32), mod.i32.const(0)), mod.i32.load(0, 0, mod.local.get(outPtr, i32)), mod.i32.const(0))),
                                        mod.local.set(pAux, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                                        mod.if(
                                            mod.i32.ne(mod.local.get(outPtr, i32), mod.i32.const(0)),
                                            mod.call("__mem_copy_0_to_3", [mod.local.get(pAux, i32), mod.local.get(outPtr, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                                            mod.call("__mem3_store_i32", [mod.local.get(pAux, i32), mod.i32.const(0)], none),
                                        ),
                                        mod.global.set("__rt_last_out_mem3", mod.local.get(pAux, i32)),
                                        mod.local.set(flat, mod.global.get("__rt_last_wasm_flat", i32)),
                                        mod.if(
                                            mod.i32.ne(mod.local.get(flat, i32), mod.i32.const(0)),
                                            mod.block(null, [
                                                mod.local.set(inLen, mod.i32.load(0, 0, mod.local.get(flat, i32))),
                                                mod.local.set(wMem1, mod.call("__wat_alloc", [mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], i32)),
                                                mod.call("__mem_copy_0_to_1", [mod.local.get(wMem1, i32), mod.local.get(flat, i32), mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], none),
                                                mod.global.set("__rt_last_wasm_mem1", mod.local.get(wMem1, i32)),
                                            ], none),
                                        ),
                                        mod.local.set(outPtr, mod.call("__cli_format_compile_wat", [], i32)),
                                        mod.call("__wasi_write_mem3_str_nl", [mod.i32.const(1), mod.local.get(outPtr, i32)], none),
                                        mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
                                    ], none),
                                    // default JSON `{ "ok": true, "wasm": "<b64>" }`
                                    mod.block(null, [
                                        ...emitStoreAscii(mod, () => mod.local.get(sc, i32), OFF_TEXT, jsonPrefix),
                                        mod.drop(mod.call("__wasi_write_all", [mod.i32.const(1), mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_TEXT)), mod.i32.const(jsonPrefix.length)], i32)),
                                        mod.local.set(outPtr, mod.global.get("__rt_last_print_str", i32)),
                                        mod.if(
                                            mod.i32.ne(mod.local.get(outPtr, i32), mod.i32.const(0)),
                                            mod.drop(mod.call("__wasi_write_all", [mod.i32.const(1), mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.i32.load(0, 0, mod.local.get(outPtr, i32))], i32)),
                                        ),
                                        ...emitStoreAscii(mod, () => mod.local.get(sc, i32), OFF_TEXT, jsonSuffix),
                                        mod.drop(mod.call("__wasi_write_all", [mod.i32.const(1), mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_TEXT)), mod.i32.const(jsonSuffix.length)], i32)),
                                        mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
                                    ], none),
                                ),
                            ),
                            mod.block(null, [
                                mod.local.set(outPtr, mod.global.get("__rt_last_print_str", i32)),
                                mod.if(
                                    mod.i32.ne(mod.local.get(outPtr, i32), mod.i32.const(0)),
                                    mod.drop(mod.call("__wasi_write_all", [mod.i32.const(2), mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.i32.load(0, 0, mod.local.get(outPtr, i32))], i32)),
                                ),
                                mod.call("__wasi_proc_exit", [mod.i32.const(1)], none),
                            ], none),
                        ),
                    ], none),
                ),

                // ── 5. `lint` (direct memory 0 -> memory 2 fast path) ─────
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_LINT)),
                    mod.block(null, [
                        mod.local.set(inMem0, mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(16384)], i32)),
                        mod.local.set(inLen, mod.i32.load(0, 0, mod.local.get(inMem0, i32))),
                        mod.local.set(pAux, mod.call("__tools_alloc", [mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_2", [mod.local.get(pAux, i32), mod.local.get(inMem0, i32), mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], none),
                        mod.local.set(outPtr, mod.call("__tools_edict_lint", [mod.local.get(pAux, i32)], i32)),
                        mod.call("__wasi_write_mem2_str_nl", [mod.i32.const(1), mod.local.get(outPtr, i32)], none),
                        mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
                    ], none),
                ),

                // ── 6. `patch` (stdin -> mem3 envelope -> mem2 edict_patch) ─
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_PATCH)),
                    mod.block(null, [
                        mod.local.set(inMem0, mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(16384)], i32)),
                        mod.local.set(inLen, mod.i32.load(0, 0, mod.local.get(inMem0, i32))),
                        mod.local.set(pAux, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_3", [mod.local.get(pAux, i32), mod.local.get(inMem0, i32), mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], none),
                        mod.local.set(outPtr, mod.call("__cli_handle_patch", [mod.local.get(pAux, i32)], i32)),
                        mod.call("__wasi_write_mem3_str_nl", [mod.i32.const(1), mod.local.get(outPtr, i32)], none),
                        mod.call("__wasi_proc_exit", [mod.global.get("__rt_exit_code", i32)], none),
                    ], none),
                ),

                // ── 7. `compose` (stdin -> mem2 edict_compose) ────────────
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_COMPOSE)),
                    mod.block(null, [
                        mod.local.set(inMem0, mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(16384)], i32)),
                        mod.local.set(inLen, mod.i32.load(0, 0, mod.local.get(inMem0, i32))),
                        mod.local.set(pAux, mod.call("__tools_alloc", [mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_2", [mod.local.get(pAux, i32), mod.local.get(inMem0, i32), mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], none),
                        mod.local.set(outPtr, mod.call("__tools_edict_compose", [mod.local.get(pAux, i32)], i32)),
                        mod.call("__wasi_write_mem2_str_nl", [mod.i32.const(1), mod.local.get(outPtr, i32)], none),
                        // Check ok status in mem3 for accurate exit code
                        mod.local.set(outLen, mod.call("__mem2_load_i32", [mod.local.get(outPtr, i32)], i32)),
                        mod.local.set(wMem1, mod.call("__cli_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_2_to_3", [mod.local.get(wMem1, i32), mod.local.get(outPtr, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                        mod.call(
                            "__wasi_proc_exit",
                            [mod.if(mod.call("__cli_is_json_ok", [mod.local.get(wMem1, i32)], i32), mod.i32.const(0), mod.i32.const(1))],
                            none,
                        ),
                    ], none),
                ),

                // ── 8. `bridge [--target default|workers]` (stdin -> mem4 emit_bridge) ──
                mod.if(
                    mod.i32.eq(mod.local.get(cmd, i32), mod.i32.const(CMD_BRIDGE)),
                    mod.block(null, [
                        mod.local.set(inMem0, mod.call("__wasi_read_fd_all", [mod.i32.const(0), mod.i32.const(65536)], i32)),
                        mod.local.set(inLen, mod.i32.load(0, 0, mod.local.get(inMem0, i32))),
                        mod.local.set(pAux, mod.call("__bridge_alloc", [mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_4", [mod.local.get(pAux, i32), mod.local.get(inMem0, i32), mod.i32.add(mod.local.get(inLen, i32), mod.i32.const(4))], none),
                        mod.local.set(
                            flat,
                            mod.if(
                                mod.i32.ne(mod.global.get("__rt_target_str", i32), mod.i32.const(0)),
                                mod.global.get("__rt_target_str", i32),
                                mod.call("__rt_get_empty_str", [], i32),
                            ),
                        ),
                        mod.local.set(outLen, mod.i32.load(0, 0, mod.local.get(flat, i32))),
                        mod.local.set(wMem1, mod.call("__bridge_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], i32)),
                        mod.call("__mem_copy_0_to_4", [mod.local.get(wMem1, i32), mod.local.get(flat, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(4))], none),
                        mod.local.set(outPtr, mod.call("__bridge_emit_bridge", [mod.local.get(pAux, i32), mod.local.get(wMem1, i32)], i32)),
                        mod.local.set(outLen, mod.call("__mem4_load_i32", [mod.local.get(outPtr, i32)], i32)),
                        mod.local.set(flat, mod.call("__core_alloc", [mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))], i32)),
                        mod.if(
                            mod.i32.gt_u(mod.local.get(outLen, i32), mod.i32.const(0)),
                            mod.call("__mem_copy_4_to_0", [mod.local.get(flat, i32), mod.i32.add(mod.local.get(outPtr, i32), mod.i32.const(4)), mod.local.get(outLen, i32)], none),
                        ),
                        mod.i32.store8(0, 0, mod.i32.add(mod.local.get(flat, i32), mod.local.get(outLen, i32)), mod.i32.const(10)),
                        mod.if(
                            mod.i32.and(
                                mod.i32.gt_u(mod.local.get(outLen, i32), mod.i32.const(0)),
                                mod.i32.eq(mod.i32.load8_u(0, 0, mod.local.get(flat, i32)), mod.i32.const(0x7B)),
                            ),
                            mod.block(null, [
                                mod.drop(mod.call("__wasi_write_all", [mod.i32.const(2), mod.local.get(flat, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))], i32)),
                                mod.call("__wasi_proc_exit", [mod.i32.const(1)], none),
                            ], none),
                            mod.block(null, [
                                mod.drop(mod.call("__wasi_write_all", [mod.i32.const(1), mod.local.get(flat, i32), mod.i32.add(mod.local.get(outLen, i32), mod.i32.const(1))], i32)),
                                mod.call("__wasi_proc_exit", [mod.i32.const(0)], none),
                            ], none),
                        ),
                    ], none),
                ),

                // ── Unknown / missing subcommand -> structured error on stderr, exit 1 ──
                ...emitStoreAscii(mod, () => mod.local.get(sc, i32), OFF_TEXT, unknownErr),
                mod.drop(mod.call("__wasi_write_all", [mod.i32.const(2), mod.i32.add(mod.local.get(sc, i32), mod.i32.const(OFF_TEXT)), mod.i32.const(unknownErr.length)], i32)),
                mod.call("__wasi_proc_exit", [mod.i32.const(1)], none),
            ], none),
        );
    }

    return mod.emitBinary();
}

// =============================================================================
// 3. Static Multi-Memory WASM Linker (4 Pure-Edict Modules + WASI Runtime)
// =============================================================================

interface WasmImportEntry {
    module: string;
    name: string;
    kind: number;
    typeIdx: number;
}

interface WasmExportEntry {
    name: string;
    kind: number;
    idx: number;
}

interface ParsedWasm {
    types: Uint8Array[];
    imports: WasmImportEntry[];
    funcTypeIndices: number[];
    tables: Uint8Array[];
    memories: Uint8Array[];
    globals: Uint8Array[];
    exports: WasmExportEntry[];
    elementSegments: Uint8Array[];
    codeBodies: Uint8Array[];
    dataSegments: Uint8Array[];
}

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();

function readU32(bytes: Uint8Array, pos: number): [number, number] {
    let result = 0;
    let shift = 0;
    while (true) {
        const b = bytes[pos++]!;
        result |= (b & 0x7F) << shift;
        if ((b & 0x80) === 0) return [result >>> 0, pos];
        shift += 7;
    }
}

function readS32(bytes: Uint8Array, pos: number): [number, number] {
    let result = 0;
    let shift = 0;
    let b = 0;
    while (true) {
        b = bytes[pos++]!;
        result |= (b & 0x7F) << shift;
        shift += 7;
        if ((b & 0x80) === 0) break;
    }
    if (shift < 32 && (b & 0x40) !== 0) {
        result |= ~0 << shift;
    }
    return [result | 0, pos];
}

function skipLeb(bytes: Uint8Array, pos: number): number {
    while ((bytes[pos++]! & 0x80) !== 0) {
        // advance
    }
    return pos;
}

function skipInitExpr(bytes: Uint8Array, pos: number): number {
    while (pos < bytes.length) {
        const op = bytes[pos++]!;
        if (op === 0x0B) return pos;
        if (op === 0x41 || op === 0x42 || op === 0x23) {
            pos = skipLeb(bytes, pos);
        } else if (op === 0x43) {
            pos += 4;
        } else if (op === 0x44) {
            pos += 8;
        } else {
            throw new Error(`Unsupported init expr opcode 0x${op.toString(16)}`);
        }
    }
    throw new Error("Unterminated init expr");
}

function encodeU32(value: number): number[] {
    const out: number[] = [];
    let v = value >>> 0;
    do {
        let b = v & 0x7F;
        v >>>= 7;
        if (v !== 0) b |= 0x80;
        out.push(b);
    } while (v !== 0);
    return out;
}

function encodeS32(value: number): number[] {
    let v = value | 0;
    const out: number[] = [];
    while (true) {
        const b = v & 0x7F;
        v >>= 7;
        if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
    return out;
}

function encodeString(s: string): number[] {
    const b = ENCODER.encode(s);
    const out = encodeU32(b.length);
    for (let i = 0; i < b.length; i++) out.push(b[i]!);
    return out;
}

function appendBytes(dst: number[], src: ArrayLike<number>): void {
    for (let i = 0; i < src.length; i++) dst.push(src[i]!);
}

function appendSection(dst: number[], id: number, payload: number[] | Uint8Array): void {
    dst.push(id);
    appendBytes(dst, encodeU32(payload.length));
    appendBytes(dst, payload);
}

function parseWasmModule(bytes: Uint8Array): ParsedWasm {
    if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6D) {
        throw new Error("Invalid WASM binary header");
    }
    const parsed: ParsedWasm = {
        types: [],
        imports: [],
        funcTypeIndices: [],
        tables: [],
        memories: [],
        globals: [],
        exports: [],
        elementSegments: [],
        codeBodies: [],
        dataSegments: [],
    };
    let pos = 8;
    while (pos < bytes.length) {
        const secId = bytes[pos++]!;
        const [secLen, secStart] = readU32(bytes, pos);
        const secEnd = secStart + secLen;
        let p = secStart;

        if (secId === 1) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const form = bytes[p++]!;
                if (form !== 0x60) throw new Error(`Unsupported type form 0x${form.toString(16)}`);
                const [pcnt, p2] = readU32(bytes, p);
                p = p2 + pcnt;
                const [rcnt, p3] = readU32(bytes, p);
                p = p3 + rcnt;
                parsed.types.push(bytes.subarray(start, p));
            }
        } else if (secId === 2) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [mlen, p2] = readU32(bytes, p);
                const modName = DECODER.decode(bytes.subarray(p2, p2 + mlen));
                p = p2 + mlen;
                const [nlen, p3] = readU32(bytes, p);
                const name = DECODER.decode(bytes.subarray(p3, p3 + nlen));
                p = p3 + nlen;
                const kind = bytes[p++]!;
                if (kind !== 0x00) {
                    throw new Error(`Unsupported non-function import ${modName}.${name} (kind=${kind})`);
                }
                const [typeIdx, p4] = readU32(bytes, p);
                p = p4;
                parsed.imports.push({ module: modName, name, kind, typeIdx });
            }
        } else if (secId === 3) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [tidx, p2] = readU32(bytes, p);
                parsed.funcTypeIndices.push(tidx);
                p = p2;
            }
        } else if (secId === 4) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                p += 1; // reftype
                const flags = bytes[p++]!;
                p = skipLeb(bytes, p);
                if ((flags & 0x01) !== 0) p = skipLeb(bytes, p);
                parsed.tables.push(bytes.subarray(start, p));
            }
        } else if (secId === 5) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const flags = bytes[p++]!;
                p = skipLeb(bytes, p);
                if ((flags & 0x01) !== 0) p = skipLeb(bytes, p);
                parsed.memories.push(bytes.subarray(start, p));
            }
        } else if (secId === 6) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                p += 2;
                p = skipInitExpr(bytes, p);
                parsed.globals.push(bytes.subarray(start, p));
            }
        } else if (secId === 7) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [nlen, p2] = readU32(bytes, p);
                const name = DECODER.decode(bytes.subarray(p2, p2 + nlen));
                p = p2 + nlen;
                const kind = bytes[p++]!;
                const [idx, p3] = readU32(bytes, p);
                p = p3;
                parsed.exports.push({ name, kind, idx });
            }
        } else if (secId === 9) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const [flags, p2] = readU32(bytes, p);
                if (flags !== 0) throw new Error(`Unsupported element segment flags=${flags}`);
                p = skipInitExpr(bytes, p2);
                const [fnCnt, p3] = readU32(bytes, p);
                p = p3;
                for (let j = 0; j < fnCnt; j++) p = skipLeb(bytes, p);
                parsed.elementSegments.push(bytes.subarray(start, p));
            }
        } else if (secId === 10) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const [bodyLen, p2] = readU32(bytes, p);
                parsed.codeBodies.push(bytes.subarray(p2, p2 + bodyLen));
                p = p2 + bodyLen;
            }
        } else if (secId === 11) {
            const [cnt, p1] = readU32(bytes, p);
            p = p1;
            for (let i = 0; i < cnt; i++) {
                const start = p;
                const [flags, p2] = readU32(bytes, p);
                if (flags === 0) {
                    p = skipInitExpr(bytes, p2);
                } else if (flags === 2) {
                    const [, pMem] = readU32(bytes, p2);
                    p = skipInitExpr(bytes, pMem);
                } else {
                    throw new Error(`Unsupported data segment flags=${flags}`);
                }
                const [dlen, p3] = readU32(bytes, p);
                p = p3 + dlen;
                parsed.dataSegments.push(bytes.subarray(start, p));
            }
        }

        pos = secEnd;
    }
    return parsed;
}

function rewriteCodeBody(
    body: Uint8Array,
    remapFunc: (idx: number) => number,
    remapType: (idx: number) => number,
    remapGlobal: (idx: number) => number,
    targetMem = 0,
    targetTable = 0,
): number[] {
    const out: number[] = [];
    let pos = 0;

    const [localGroups, p1] = readU32(body, pos);
    pos = p1;
    for (let i = 0; i < localGroups; i++) {
        const [, p2] = readU32(body, pos);
        pos = p2 + 1;
    }
    appendBytes(out, body.subarray(0, pos));

    while (pos < body.length) {
        const op = body[pos++]!;
        out.push(op);

        if (op === 0x02 || op === 0x03 || op === 0x04) {
            const bt = body[pos]!;
            if (bt === 0x40 || bt === 0x7F || bt === 0x7E || bt === 0x7D || bt === 0x7C || bt === 0x70 || bt === 0x6F) {
                out.push(bt);
                pos += 1;
            } else {
                const [tidx, nextPos] = readS32(body, pos);
                pos = nextPos;
                appendBytes(out, encodeS32(remapType(tidx)));
            }
        } else if (op === 0x0C || op === 0x0D || op === 0x20 || op === 0x21 || op === 0x22) {
            const nextPos = skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x0E) {
            const start = pos;
            const [cnt, p2] = readU32(body, pos);
            pos = p2;
            for (let i = 0; i <= cnt; i++) pos = skipLeb(body, pos);
            appendBytes(out, body.subarray(start, pos));
        } else if (op === 0x10 || op === 0xD2) {
            const [fidx, nextPos] = readU32(body, pos);
            pos = nextPos;
            appendBytes(out, encodeU32(remapFunc(fidx)));
        } else if (op === 0x11) {
            const [tidx, p2] = readU32(body, pos);
            const [tblIdx, p3] = readU32(body, p2);
            pos = p3;
            appendBytes(out, encodeU32(remapType(tidx)));
            appendBytes(out, encodeU32(targetTable > 0 && tblIdx === 0 ? targetTable : tblIdx));
        } else if (op === 0x23 || op === 0x24) {
            const [gidx, nextPos] = readU32(body, pos);
            pos = nextPos;
            appendBytes(out, encodeU32(remapGlobal(gidx)));
        } else if (op >= 0x28 && op <= 0x3E) {
            const [rawAlign, p2] = readU32(body, pos);
            let memIdx = 0;
            let pAfterMem = p2;
            if ((rawAlign & 0x40) !== 0) {
                const [m, pM] = readU32(body, p2);
                memIdx = m;
                pAfterMem = pM;
            }
            const [offset, p3] = readU32(body, pAfterMem);
            pos = p3;
            const finalMem = targetMem > 0 && memIdx === 0 ? targetMem : memIdx;
            const baseAlign = rawAlign & 0x3F;
            if (finalMem === 0) {
                appendBytes(out, encodeU32(baseAlign));
            } else {
                appendBytes(out, encodeU32(baseAlign | 0x40));
                appendBytes(out, encodeU32(finalMem));
            }
            appendBytes(out, encodeU32(offset));
        } else if (op === 0x3F || op === 0x40) {
            const [memIdx, p2] = readU32(body, pos);
            pos = p2;
            appendBytes(out, encodeU32(targetMem > 0 && memIdx === 0 ? targetMem : memIdx));
        } else if (op === 0xD0) {
            out.push(body[pos++]!);
        } else if (op === 0x41 || op === 0x42) {
            const nextPos = skipLeb(body, pos);
            appendBytes(out, body.subarray(pos, nextPos));
            pos = nextPos;
        } else if (op === 0x43) {
            appendBytes(out, body.subarray(pos, pos + 4));
            pos += 4;
        } else if (op === 0x44) {
            appendBytes(out, body.subarray(pos, pos + 8));
            pos += 8;
        } else if (op === 0xFC) {
            const [subOp, p2] = readU32(body, pos);
            appendBytes(out, encodeU32(subOp));
            pos = p2;
            if (subOp === 10) {
                const [dstMem, p3] = readU32(body, pos);
                const [srcMem, p4] = readU32(body, p3);
                pos = p4;
                appendBytes(out, encodeU32(targetMem > 0 && dstMem === 0 ? targetMem : dstMem));
                appendBytes(out, encodeU32(targetMem > 0 && srcMem === 0 ? targetMem : srcMem));
            } else if (subOp === 11) {
                const [dstMem, p3] = readU32(body, pos);
                pos = p3;
                appendBytes(out, encodeU32(targetMem > 0 && dstMem === 0 ? targetMem : dstMem));
            } else if (subOp === 8 || subOp === 12 || subOp === 14) {
                const start = pos;
                pos = skipLeb(body, pos);
                pos = skipLeb(body, pos);
                appendBytes(out, body.subarray(start, pos));
            } else if (subOp === 9 || subOp === 13 || subOp === 15 || subOp === 16 || subOp === 17) {
                const start = pos;
                pos = skipLeb(body, pos);
                appendBytes(out, body.subarray(start, pos));
            }
        } else if (op === 0xFD) {
            const [subOp, p2] = readU32(body, pos);
            appendBytes(out, encodeU32(subOp));
            pos = p2;
            const hasMemArg = (subOp <= 11) || (subOp >= 84 && subOp <= 93);
            if (hasMemArg) {
                const [rawAlign, pA] = readU32(body, pos);
                let memIdx = 0;
                let pAfterMem = pA;
                if ((rawAlign & 0x40) !== 0) {
                    const [m, pM] = readU32(body, pA);
                    memIdx = m;
                    pAfterMem = pM;
                }
                const [offset, pO] = readU32(body, pAfterMem);
                pos = pO;
                const finalMem = targetMem > 0 && memIdx === 0 ? targetMem : memIdx;
                const baseAlign = rawAlign & 0x3F;
                if (finalMem === 0) {
                    appendBytes(out, encodeU32(baseAlign));
                } else {
                    appendBytes(out, encodeU32(baseAlign | 0x40));
                    appendBytes(out, encodeU32(finalMem));
                }
                appendBytes(out, encodeU32(offset));
                if (subOp >= 84 && subOp <= 91) {
                    out.push(body[pos++]!);
                }
            } else if (subOp === 12 || subOp === 13) {
                appendBytes(out, body.subarray(pos, pos + 16));
                pos += 16;
            } else if (subOp >= 21 && subOp <= 34) {
                out.push(body[pos++]!);
            }
        }
    }

    return out;
}

function rewriteElementSegment(
    seg: Uint8Array,
    remapFunc: (idx: number) => number,
    targetTable: number,
): number[] {
    const out: number[] = [];
    let pos = 0;
    const [flags, p1] = readU32(seg, pos);
    if (flags !== 0) throw new Error(`Unsupported element segment flags=${flags}`);
    pos = p1;

    const exprStart = pos;
    pos = skipInitExpr(seg, pos);
    const exprBytes = seg.subarray(exprStart, pos);

    const [fnCount, p2] = readU32(seg, pos);
    pos = p2;
    const remappedFns: number[] = [];
    for (let i = 0; i < fnCount; i++) {
        const [fidx, p3] = readU32(seg, pos);
        remappedFns.push(remapFunc(fidx));
        pos = p3;
    }

    if (targetTable === 0) {
        appendBytes(out, encodeU32(0));
        appendBytes(out, exprBytes);
    } else {
        appendBytes(out, encodeU32(2));
        appendBytes(out, encodeU32(targetTable));
        appendBytes(out, exprBytes);
        out.push(0x00);
    }
    appendBytes(out, encodeU32(remappedFns.length));
    for (const f of remappedFns) appendBytes(out, encodeU32(f));
    return out;
}

function rewriteDataSegment(seg: Uint8Array, targetMem: number): number[] {
    if (targetMem === 0) return Array.from(seg);
    let pos = 0;
    const [flags, p1] = readU32(seg, pos);
    if (flags !== 0) throw new Error(`Unsupported data segment flags=${flags} for relocation`);
    pos = p1;
    const exprStart = pos;
    pos = skipInitExpr(seg, pos);
    const exprBytes = seg.subarray(exprStart, pos);
    const rest = seg.subarray(pos);

    const out: number[] = [];
    appendBytes(out, encodeU32(2));
    appendBytes(out, encodeU32(targetMem));
    appendBytes(out, exprBytes);
    appendBytes(out, rest);
    return out;
}

function makeMemCopyBody(dstMem: number, srcMem: number): Uint8Array {
    return new Uint8Array([0x00, 0x20, 0x00, 0x20, 0x01, 0x20, 0x02, 0xFC, 0x0A, dstMem, srcMem, 0x0B]);
}

function makeMemLoadI32Body(memIdx: number): Uint8Array {
    return new Uint8Array([0x00, 0x20, 0x00, 0x28, 0x42, memIdx, 0x00, 0x0B]);
}

function makeMemStoreI32Body(memIdx: number): Uint8Array {
    return new Uint8Array([0x00, 0x20, 0x00, 0x20, 0x01, 0x36, 0x42, memIdx, 0x00, 0x0B]);
}

/**
 * Statically link Stage 2 `compiler.wasm` (memory 0), `wat-disassembler.wasm`
 * (memory 1), `edict-tools.wasm` (memory 2), `cli-mcp-handler.wasm` (memory 3),
 * `edict-bridge-gen.wasm` (memory 4), and the pure-WASM WASI runtime into a
 * single standalone WASI Preview 1 binary with ZERO JS/host imports.
 */
export function linkUnifiedEdictModules(
    compilerWasm: Uint8Array,
    watDisassemblerWasm: Uint8Array,
    edictToolsWasm: Uint8Array,
    cliMcpWasm: Uint8Array,
    bridgeGenWasm: Uint8Array,
    runtimeWasm: Uint8Array,
): Uint8Array {
    const mods = [
        { key: "__core", parsed: parseWasmModule(compilerWasm), memIdx: 0 },
        { key: "__wat", parsed: parseWasmModule(watDisassemblerWasm), memIdx: 1 },
        { key: "__tools", parsed: parseWasmModule(edictToolsWasm), memIdx: 2 },
        { key: "__cli", parsed: parseWasmModule(cliMcpWasm), memIdx: 3 },
        { key: "__bridge", parsed: parseWasmModule(bridgeGenWasm), memIdx: 4 },
    ];
    const rt = parseWasmModule(runtimeWasm);

    // Partition runtime imports
    const wasiImports: Array<{ oldRtIdx: number; entry: WasmImportEntry }> = [];
    const internalRtImports: Array<{ oldRtIdx: number; module: string; name: string }> = [];
    for (let i = 0; i < rt.imports.length; i++) {
        const imp = rt.imports[i]!;
        if (imp.module === "wasi_snapshot_preview1") {
            wasiImports.push({ oldRtIdx: i, entry: imp });
        } else if (
            imp.module === "__core"
            || imp.module === "__wat"
            || imp.module === "__tools"
            || imp.module === "__cli"
            || imp.module === "__bridge"
            || imp.module === "__mem"
        ) {
            internalRtImports.push({ oldRtIdx: i, module: imp.module, name: imp.name });
        } else {
            throw new Error(`Unexpected runtime import ${imp.module}.${imp.name}`);
        }
    }

    // Multi-memory primitive helper definitions
    const memHelperTypes: Uint8Array[] = [
        new Uint8Array([0x60, 0x03, 0x7F, 0x7F, 0x7F, 0x00]), // (i32, i32, i32) -> ()
        new Uint8Array([0x60, 0x01, 0x7F, 0x01, 0x7F]),       // (i32) -> i32
        new Uint8Array([0x60, 0x02, 0x7F, 0x7F, 0x00]),       // (i32, i32) -> ()
    ];
    const memHelpers: Array<{ name: string; localTypeIdx: number; body: Uint8Array }> = [
        { name: "__mem_copy_0_to_1", localTypeIdx: 0, body: makeMemCopyBody(1, 0) },
        { name: "__mem_copy_0_to_2", localTypeIdx: 0, body: makeMemCopyBody(2, 0) },
        { name: "__mem_copy_2_to_0", localTypeIdx: 0, body: makeMemCopyBody(0, 2) },
        { name: "__mem_copy_0_to_3", localTypeIdx: 0, body: makeMemCopyBody(3, 0) },
        { name: "__mem_copy_3_to_0", localTypeIdx: 0, body: makeMemCopyBody(0, 3) },
        { name: "__mem_copy_1_to_3", localTypeIdx: 0, body: makeMemCopyBody(3, 1) },
        { name: "__mem_copy_2_to_3", localTypeIdx: 0, body: makeMemCopyBody(3, 2) },
        { name: "__mem_copy_3_to_2", localTypeIdx: 0, body: makeMemCopyBody(2, 3) },
        { name: "__mem_copy_0_to_4", localTypeIdx: 0, body: makeMemCopyBody(4, 0) },
        { name: "__mem_copy_4_to_0", localTypeIdx: 0, body: makeMemCopyBody(0, 4) },
        { name: "__mem_copy_3_to_4", localTypeIdx: 0, body: makeMemCopyBody(4, 3) },
        { name: "__mem_copy_4_to_3", localTypeIdx: 0, body: makeMemCopyBody(3, 4) },
        { name: "__mem1_load_i32", localTypeIdx: 1, body: makeMemLoadI32Body(1) },
        { name: "__mem2_load_i32", localTypeIdx: 1, body: makeMemLoadI32Body(2) },
        { name: "__mem3_load_i32", localTypeIdx: 1, body: makeMemLoadI32Body(3) },
        { name: "__mem3_store_i32", localTypeIdx: 2, body: makeMemStoreI32Body(3) },
        { name: "__mem4_load_i32", localTypeIdx: 1, body: makeMemLoadI32Body(4) },
    ];

    // Compute per-module offsets across types, globals, tables, and function indices
    const numWasi = wasiImports.length;
    let typeCursor = 0;
    let globalCursor = 0;
    let tableCursor = 0;
    let funcCursor = numWasi;

    const layout = mods.map((m) => {
        const typeOffset = typeCursor;
        const globalOffset = globalCursor;
        const tableOffset = tableCursor;
        const funcBase = funcCursor;
        const numImports = m.parsed.imports.length;
        const numDefined = m.parsed.funcTypeIndices.length;

        typeCursor += m.parsed.types.length;
        globalCursor += m.parsed.globals.length;
        tableCursor += m.parsed.tables.length;
        funcCursor += numDefined;

        const exportsMap = new Map<string, number>();
        for (const exp of m.parsed.exports) {
            if (exp.kind === 0x00 && exp.idx >= numImports) {
                exportsMap.set(exp.name, funcBase + (exp.idx - numImports));
            }
        }

        return {
            ...m,
            typeOffset,
            globalOffset,
            tableOffset,
            funcBase,
            numImports,
            numDefined,
            exportsMap,
        };
    });

    const memHelperTypeOffset = typeCursor;
    typeCursor += memHelperTypes.length;
    const rtTypeOffset = typeCursor;

    const rtGlobalOffset = globalCursor;

    const memHelperBase = funcCursor;
    funcCursor += memHelpers.length;
    const rtBase = funcCursor;
    const numRtImports = rt.imports.length;

    const memHelperMap = new Map<string, number>();
    for (let i = 0; i < memHelpers.length; i++) {
        memHelperMap.set(memHelpers[i]!.name, memHelperBase + i);
    }

    const rtExports = new Map<string, number>();
    for (const exp of rt.exports) {
        if (exp.kind === 0x00 && exp.idx >= numRtImports) {
            rtExports.set(exp.name, rtBase + (exp.idx - numRtImports));
        }
    }

    // Resolve each linked module's imports -> runtime exports
    const modImportTargets = layout.map((m) => {
        const map = new Map<number, number>();
        for (let i = 0; i < m.numImports; i++) {
            const imp = m.parsed.imports[i]!;
            const target = rtExports.get(imp.name);
            if (target === undefined) {
                throw new Error(`Missing runtime implementation for ${m.key} import "${imp.module}.${imp.name}"`);
            }
            map.set(i, target);
        }
        return map;
    });

    // Resolve runtime imports
    const modByKey = new Map(layout.map(m => [m.key, m]));
    const rtImportTarget = new Map<number, number>();
    for (let w = 0; w < wasiImports.length; w++) {
        rtImportTarget.set(wasiImports[w]!.oldRtIdx, w);
    }
    for (const ri of internalRtImports) {
        if (ri.module === "__mem") {
            const target = memHelperMap.get(ri.name);
            if (target === undefined) throw new Error(`Missing multi-memory helper "${ri.name}"`);
            rtImportTarget.set(ri.oldRtIdx, target);
        } else {
            const modEntry = modByKey.get(ri.module);
            const target = modEntry?.exportsMap.get(ri.name);
            if (target === undefined) throw new Error(`Missing ${ri.module} export "${ri.name}"`);
            rtImportTarget.set(ri.oldRtIdx, target);
        }
    }

    const remapRtFunc = (oldIdx: number): number =>
        oldIdx < numRtImports ? rtImportTarget.get(oldIdx)! : rtBase + (oldIdx - numRtImports);

    // ── Emit unified WASM binary ─────────────────────────────────────────
    const out: number[] = [0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];

    // Section 1: Type
    {
        const totalTypes = layout.reduce((s, m) => s + m.parsed.types.length, 0) + memHelperTypes.length + rt.types.length;
        const sec: number[] = encodeU32(totalTypes);
        for (const m of layout) {
            for (const t of m.parsed.types) appendBytes(sec, t);
        }
        for (const t of memHelperTypes) appendBytes(sec, t);
        for (const t of rt.types) appendBytes(sec, t);
        appendSection(out, 1, sec);
    }

    // Section 2: Import (ONLY wasi_snapshot_preview1!)
    {
        const sec: number[] = encodeU32(wasiImports.length);
        for (const w of wasiImports) {
            appendBytes(sec, encodeString(w.entry.module));
            appendBytes(sec, encodeString(w.entry.name));
            sec.push(0x00);
            appendBytes(sec, encodeU32(w.entry.typeIdx + rtTypeOffset));
        }
        appendSection(out, 2, sec);
    }

    // Section 3: Function
    {
        const totalFuncs = layout.reduce((s, m) => s + m.numDefined, 0) + memHelpers.length + rt.funcTypeIndices.length;
        const sec: number[] = encodeU32(totalFuncs);
        for (const m of layout) {
            for (const t of m.parsed.funcTypeIndices) appendBytes(sec, encodeU32(t + m.typeOffset));
        }
        for (const h of memHelpers) appendBytes(sec, encodeU32(h.localTypeIdx + memHelperTypeOffset));
        for (const t of rt.funcTypeIndices) appendBytes(sec, encodeU32(t + rtTypeOffset));
        appendSection(out, 3, sec);
    }

    // Section 4: Table
    {
        const totalTables = layout.reduce((s, m) => s + m.parsed.tables.length, 0);
        if (totalTables > 0) {
            const sec: number[] = encodeU32(totalTables);
            for (const m of layout) {
                for (const tbl of m.parsed.tables) appendBytes(sec, tbl);
            }
            appendSection(out, 4, sec);
        }
    }

    // Section 5: Memory (memories 0, 1, 2, 3)
    {
        const totalMems = layout.reduce((s, m) => s + m.parsed.memories.length, 0);
        const sec: number[] = encodeU32(totalMems);
        for (const m of layout) {
            for (const mem of m.parsed.memories) appendBytes(sec, mem);
        }
        appendSection(out, 5, sec);
    }

    // Section 6: Global
    {
        const totalGlobals = layout.reduce((s, m) => s + m.parsed.globals.length, 0) + rt.globals.length;
        const sec: number[] = encodeU32(totalGlobals);
        for (const m of layout) {
            for (const g of m.parsed.globals) appendBytes(sec, g);
        }
        for (const g of rt.globals) appendBytes(sec, g);
        appendSection(out, 6, sec);
    }

    // Section 7: Export (WASI command exports `memory` and `_start`)
    {
        const startIdx = rtExports.get("_start");
        if (startIdx === undefined) throw new Error("Unified WASI runtime did not export _start");
        const exportsOut: WasmExportEntry[] = [
            { name: "memory", kind: 0x02, idx: 0 },
            { name: "_start", kind: 0x00, idx: startIdx },
        ];
        const sec: number[] = encodeU32(exportsOut.length);
        for (const exp of exportsOut) {
            appendBytes(sec, encodeString(exp.name));
            sec.push(exp.kind);
            appendBytes(sec, encodeU32(exp.idx));
        }
        appendSection(out, 7, sec);
    }

    // Section 9: Element
    {
        const totalElems = layout.reduce((s, m) => s + m.parsed.elementSegments.length, 0);
        if (totalElems > 0) {
            const sec: number[] = encodeU32(totalElems);
            for (let mi = 0; mi < layout.length; mi++) {
                const m = layout[mi]!;
                const impMap = modImportTargets[mi]!;
                const remapFunc = (oldIdx: number): number =>
                    oldIdx < m.numImports ? impMap.get(oldIdx)! : m.funcBase + (oldIdx - m.numImports);
                for (const seg of m.parsed.elementSegments) {
                    appendBytes(sec, rewriteElementSegment(seg, remapFunc, m.tableOffset));
                }
            }
            appendSection(out, 9, sec);
        }
    }

    // Section 10: Code
    {
        const totalBodies = layout.reduce((s, m) => s + m.parsed.codeBodies.length, 0) + memHelpers.length + rt.codeBodies.length;
        const sec: number[] = encodeU32(totalBodies);
        for (let mi = 0; mi < layout.length; mi++) {
            const m = layout[mi]!;
            const impMap = modImportTargets[mi]!;
            const remapFunc = (oldIdx: number): number =>
                oldIdx < m.numImports ? impMap.get(oldIdx)! : m.funcBase + (oldIdx - m.numImports);
            const targetTable = m.parsed.tables.length > 0 ? m.tableOffset : 0;
            for (const body of m.parsed.codeBodies) {
                const rewritten = rewriteCodeBody(
                    body,
                    remapFunc,
                    t => t + m.typeOffset,
                    g => g + m.globalOffset,
                    m.memIdx,
                    targetTable,
                );
                appendBytes(sec, encodeU32(rewritten.length));
                appendBytes(sec, rewritten);
            }
        }
        for (const h of memHelpers) {
            appendBytes(sec, encodeU32(h.body.length));
            appendBytes(sec, h.body);
        }
        for (const body of rt.codeBodies) {
            const rewritten = rewriteCodeBody(
                body,
                remapRtFunc,
                t => t + rtTypeOffset,
                g => g + rtGlobalOffset,
                0,
                0,
            );
            appendBytes(sec, encodeU32(rewritten.length));
            appendBytes(sec, rewritten);
        }
        appendSection(out, 10, sec);
    }

    // Section 11: Data
    {
        const totalData = layout.reduce((s, m) => s + m.parsed.dataSegments.length, 0);
        if (totalData > 0) {
            const sec: number[] = encodeU32(totalData);
            for (const m of layout) {
                for (const seg of m.parsed.dataSegments) {
                    appendBytes(sec, rewriteDataSegment(seg, m.memIdx));
                }
            }
            appendSection(out, 11, sec);
        }
    }

    return new Uint8Array(out);
}

// =============================================================================
// 4. Public Build API + CLI Entrypoint
// =============================================================================

/**
 * Produce the unified standalone zero-Node WASI Edict CLI + MCP binary bytes
 * from Stage 2 `compiler.wasm`, `bootstrap/wat-disassembler.edict.json`,
 * `bootstrap/edict-tools.edict.json`, and `bootstrap/edict-bridge-gen.edict.json`,
 * verifying ZERO non-WASI imports.
 */
export function buildEdictCliWasm(
    compilerWasm: Uint8Array,
    watDisassemblerAst: EdictModule,
    edictToolsAst: EdictModule,
    bridgeGenAst: EdictModule,
    version: string,
): {
    wasm: Uint8Array;
    watDisassemblerWasmBytes: Uint8Array;
    edictToolsWasmBytes: Uint8Array;
    bridgeGenWasmBytes: Uint8Array;
    cliMcpWasmBytes: Uint8Array;
    wasiImports: string[];
} {
    const watDisassemblerWasmBytes = compileModuleWithStage2(
        compilerWasm,
        watDisassemblerAst,
        "wat-disassembler",
    );
    const edictToolsWasmBytes = compileModuleWithStage2(
        compilerWasm,
        edictToolsAst,
        "edict-tools",
    );
    const bridgeGenWasmBytes = compileModuleWithStage2(
        compilerWasm,
        bridgeGenAst,
        "edict-bridge-gen",
    );
    const cliMcpAst = buildCliMcpHandlerAst(version);
    const cliMcpWasmBytes = compileModuleWithStage2(
        compilerWasm,
        cliMcpAst,
        "edict-cli-mcp-handler",
        "__edict_bridge",
    );

    const rtWasm = buildUnifiedWasiRuntimeWasm();
    const linked = linkUnifiedEdictModules(
        compilerWasm,
        watDisassemblerWasmBytes,
        edictToolsWasmBytes,
        cliMcpWasmBytes,
        bridgeGenWasmBytes,
        rtWasm,
    );

    const mod = new WebAssembly.Module(linked as BufferSource);
    const imports = WebAssembly.Module.imports(mod);
    const nonWasi = imports.filter(i => i.module !== "wasi_snapshot_preview1");
    if (nonWasi.length > 0) {
        throw new Error(
            `Unified standalone WASI binary contains disallowed non-WASI imports: ${nonWasi.map(i => `${i.module}.${i.name}`).join(", ")}`,
        );
    }
    const wasiImports = imports.map(i => i.name).sort();
    return {
        wasm: linked,
        watDisassemblerWasmBytes,
        edictToolsWasmBytes,
        bridgeGenWasmBytes,
        cliMcpWasmBytes,
        wasiImports,
    };
}

/** Options for building the unified standalone `edict.wasm` + `edict.cwasm` artifacts. */
export interface BuildEdictCliOptions {
    outDir?: string;
    compilerWasmPath?: string;
    watDisassemblerAstPath?: string;
    edictToolsAstPath?: string;
    bridgeGenAstPath?: string;
    packageJsonPath?: string;
    wasmOutPath?: string;
    cwasmOutPath?: string;
    optLevel?: "0" | "1" | "2" | "s";
}

/** Result of building the unified standalone `edict.wasm` + `edict.cwasm` artifacts. */
export interface BuildEdictCliResult {
    wasmPath: string;
    cwasmPath: string;
    wasmBytes: Uint8Array;
    cwasmBytes: Uint8Array;
    watDisassemblerWasmBytes: Uint8Array;
    edictToolsWasmBytes: Uint8Array;
    bridgeGenWasmBytes: Uint8Array;
    cliMcpWasmBytes: Uint8Array;
    wasiImports: string[];
    version: string;
    aotCompileMs: number;
}

/**
 * Build `edict.wasm` and Cranelift AOT `edict.cwasm` in `outDir` (default `dist/`),
 * validating with `wasm-tools validate` and compiling via `wasmtime compile -O opt-level=2`.
 */
export function buildEdictCliArtifacts(
    outDirOrOptions?: string | BuildEdictCliOptions,
): BuildEdictCliResult {
    const opts: BuildEdictCliOptions = typeof outDirOrOptions === "string"
        ? { outDir: outDirOrOptions }
        : (outDirOrOptions ?? {});
    const outDir = resolve(opts.outDir ?? "dist");
    const compilerWasmPath = resolve(opts.compilerWasmPath ?? "dist/compiler.wasm");
    const watDisassemblerAstPath = resolve(opts.watDisassemblerAstPath ?? "bootstrap/wat-disassembler.edict.json");
    const edictToolsAstPath = resolve(opts.edictToolsAstPath ?? "bootstrap/edict-tools.edict.json");
    const bridgeGenAstPath = resolve(opts.bridgeGenAstPath ?? "bootstrap/edict-bridge-gen.edict.json");
    const packageJsonPath = resolve(opts.packageJsonPath ?? "package.json");
    const wasmPath = resolve(opts.wasmOutPath ?? join(outDir, "edict.wasm"));
    const cwasmPath = resolve(opts.cwasmOutPath ?? join(outDir, "edict.cwasm"));
    const optLevel = opts.optLevel ?? "2";

    if (!existsSync(compilerWasmPath)) {
        throw new Error(`Stage 2 compiler binary not found at ${compilerWasmPath}. Run "npm run build:compiler" first.`);
    }
    if (!existsSync(watDisassemblerAstPath)) {
        throw new Error(`Pure-Edict WAT disassembler AST not found at ${watDisassemblerAstPath}.`);
    }
    if (!existsSync(edictToolsAstPath)) {
        throw new Error(`Pure-Edict tooling AST not found at ${edictToolsAstPath}.`);
    }
    if (!existsSync(bridgeGenAstPath)) {
        throw new Error(`Pure-Edict bridge generator AST not found at ${bridgeGenAstPath}.`);
    }

    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as { version: string };
    const compilerWasm = new Uint8Array(readFileSync(compilerWasmPath));
    const watDisassemblerAst = JSON.parse(readFileSync(watDisassemblerAstPath, "utf-8")) as EdictModule;
    const edictToolsAst = JSON.parse(readFileSync(edictToolsAstPath, "utf-8")) as EdictModule;
    const bridgeGenAst = JSON.parse(readFileSync(bridgeGenAstPath, "utf-8")) as EdictModule;

    const {
        wasm: wasmBytes,
        watDisassemblerWasmBytes,
        edictToolsWasmBytes,
        bridgeGenWasmBytes,
        cliMcpWasmBytes,
        wasiImports,
    } = buildEdictCliWasm(compilerWasm, watDisassemblerAst, edictToolsAst, bridgeGenAst, pkg.version);

    mkdirSync(dirname(wasmPath), { recursive: true });
    writeFileSync(wasmPath, wasmBytes);

    // Validate linked multi-memory WASM module with wasm-tools validate
    execFileSync("wasm-tools", ["validate", wasmPath], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
    });

    // Precompile to Cranelift native AOT machine code
    mkdirSync(dirname(cwasmPath), { recursive: true });
    const t0 = performance.now();
    execFileSync("wasmtime", ["compile", "-O", `opt-level=${optLevel}`, "-o", cwasmPath, wasmPath], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
    });
    const aotCompileMs = performance.now() - t0;
    const cwasmBytes = new Uint8Array(readFileSync(cwasmPath));

    return {
        wasmPath,
        cwasmPath,
        wasmBytes,
        cwasmBytes,
        watDisassemblerWasmBytes,
        edictToolsWasmBytes,
        bridgeGenWasmBytes,
        cliMcpWasmBytes,
        wasiImports,
        version: pkg.version,
        aotCompileMs,
    };
}

// =============================================================================
// CLI Entrypoint
// =============================================================================

const isMain =
    typeof process !== "undefined"
    && process.argv[1] !== undefined
    && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    const res = buildEdictCliArtifacts();
    console.log(
        `✓ ${res.wasmPath}: ${res.wasmBytes.length} bytes `
        + `(wat=${res.watDisassemblerWasmBytes.length}B, tools=${res.edictToolsWasmBytes.length}B, `
        + `bridge=${res.bridgeGenWasmBytes.length}B, cli+mcp=${res.cliMcpWasmBytes.length}B; `
        + `0 JS/host imports; WASI imports: ${res.wasiImports.join(", ")})`,
    );
    console.log(`✓ wasm-tools validate passed`);
    console.log(
        `✓ ${res.cwasmPath}: ${res.cwasmBytes.length} bytes (Cranelift AOT opt-level=2 in ${res.aotCompileMs.toFixed(1)}ms)`,
    );
}

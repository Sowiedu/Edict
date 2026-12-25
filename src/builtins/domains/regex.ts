// =============================================================================
// Regex domain - 100% WASM-native PikeVM/Thompson NFA regex builtins
// =============================================================================

import type { BuiltinDef } from "../builtin-types.js";
import { STRING_TYPE, BOOL_TYPE, ARRAY_STRING_TYPE } from "../../ast/type-constants.js";
import {
    generateRegexTest,
    generateRegexMatch,
    generateRegexCaptures,
    generateRegexReplace,
} from "../../codegen/wasm-regex-builtins.js";

export const REGEX_BUILTINS: BuiltinDef[] = [
    {
        name: "regexTest",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: BOOL_TYPE },
        impl: { kind: "wasm", generator: generateRegexTest },
    },
    {
        name: "regexMatch",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: STRING_TYPE },
        impl: { kind: "wasm", generator: generateRegexMatch },
    },
    {
        name: "regexCaptures",
        type: { kind: "fn_type", params: [STRING_TYPE, STRING_TYPE], effects: ["pure"], returnType: ARRAY_STRING_TYPE },
        impl: { kind: "wasm", generator: generateRegexCaptures },
    },
    {
        name: "regexReplace",
        type: {
            kind: "fn_type",
            params: [STRING_TYPE, STRING_TYPE, STRING_TYPE],
            effects: ["pure"],
            returnType: STRING_TYPE,
        },
        impl: { kind: "wasm", generator: generateRegexReplace },
    },
];

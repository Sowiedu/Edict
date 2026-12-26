// =============================================================================
// WASM Code Generator — compile(module) → CompileResult
// =============================================================================
// Transforms a validated Edict module AST into WASM bytecode via a pure-JS WASM encoder.
// Uses the IR pipeline: AST → lower → optimize → codegen.
//
// The IR carries pre-resolved types on every expression node, eliminating
// heuristic type inference (inferExprWasmType, isStringExpr, edictTypeName).

import * as binaryen from "./wasm-encoder.js";
import type { EdictModule } from "../ast/nodes.js";
import type { TypeExpr } from "../ast/types.js";

import { StringTable } from "./string-table.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtins.js";
import { type StructuredError, wasmValidationError } from "../errors/structured-errors.js";
import { collectStrings } from "./collect-strings.js";
import { generateWasmBuiltins } from "../builtins/registry.js";
import {
    type CompilationContext,
    type CompileResult,
    type CompileSuccess,
    type CompileFailure,
    type CompileOptions,
    type FunctionSig,
    type TcoContext,
    type EnumLayout,
    type RecordLayout,
    FunctionContext,
    edictTypeToWasm,
    isVoidWasmExpr,
} from "./types.js";
import { inferImportSignatures } from "./imports.js";
import { compileIRExpr } from "./compile-ir-expr.js";
import { registerTcoCowState } from "./compile-ir-calls.js";
import { analyzeUniqueTcoParams, type CowLetBindingPlan } from "./ownership.js";
import { wrapWithAcquire } from "./loop-inlining.js";
import {
    i64Load,
    generateWasmArray64Builtins,
    resolveArrayBuiltinCall,
} from "./wasm-array64-builtins.js";
import { generateBytesLength, generateStringCmp } from "./wasm-runtime-builtins.js";
import {
    REGEX_STATIC_NFA_MAP,
    WASM_NATIVE_REGEX_NFA_GENERATORS,
    generateRegexExecCompiled,
    generateRegexExecCompiledCls,
    generateRegexExecCompiledLean,
    generateRegexExecCompiledNoLazy,
    nfaBlobFeatureMask,
    precompileRegexNfaBytes,
    selectRegexExecTier,
} from "./wasm-regex-builtins.js";
import { compileWithSelfHosted, normalizeMaxMemoryPages } from "./self-hosted-compiler.js";
import { buildAbiManifest } from "./ts-bridge.js";
import { typeCheck } from "../checker/check.js";
import { lowerModule } from "../ir/lower.js";
import { optimize } from "../ir/optimize.js";
import type { IRCall, IRExpr, IRFunction, IRLet, IRModule as IRModuleType } from "../ir/types.js";

// Re-export types for backwards compatibility
export type { CompileResult, CompileSuccess, CompileFailure, CompileOptions };





// =============================================================================
// Compiler
// =============================================================================

/**
 * Compile a validated Edict module AST into WASM bytecode.
 *
 * Handles: Int/Float/Bool/String literals, binary/unary ops, function calls,
 * if/else, let bindings, blocks, match expressions, records, enums, lambdas,
 * closures, and all builtin functions.
 *
 * @param module - A fully checked Edict module AST
 * @param options - Optional compilation settings (typeInfo, debugMode, maxMemoryPages, emitWat)
 * @returns `{ ok: true, wasm }` on success, or `{ ok: false, errors }` on failure
 */
export function compile(module: EdictModule, options?: CompileOptions): CompileResult {
    // Default to the self-hosted Stage 2 WASM compiler unless TypeScript-specific
    // debug instrumentation (`debugMode`) or `backend: "typescript"` are requested.
    // `emitWat: true` stays on Stage 2 and disassembles the emitted WASM bytes
    // without changing the backend or altering a single output byte.
    const envBackend = typeof process !== "undefined" ? process.env?.EDICT_COMPILER : undefined;
    const useSelfHosted =
        options?.backend !== "typescript"
        && envBackend !== "typescript"
        && !options?.debugMode;

    const abiManifest = buildAbiManifest(module);

    if (useSelfHosted) {
        const shOpts =
            options?.provenSafeNodes?.size || options?.maxMemoryPages !== undefined || options?.emitWat
                ? {
                    ...(options?.provenSafeNodes?.size ? { provenSafeNodes: options.provenSafeNodes } : {}),
                    ...(options?.maxMemoryPages !== undefined ? { maxMemoryPages: options.maxMemoryPages } : {}),
                    ...(options?.emitWat ? { emitWat: true } : {}),
                }
                : undefined;
        const sh = compileWithSelfHosted(module, shOpts);
        if (sh) {
            return sh.ok ? { ...sh, abiManifest } : sh;
        }
    }

    const mod = new binaryen.Module();
    const strings = new StringTable();
    const errors: StructuredError[] = [];
    const requestedMaxPages = normalizeMaxMemoryPages(options?.maxMemoryPages);

    try {
        // ─── IR Pipeline: lower AST → optimize → codegen ──────────────
        // If the caller did not supply typeInfo from check(), run the lightweight
        // synchronous type checker (Phase 2b only, <1 ms, zero Z3) so inferred
        // let types and coerced Float literals lower with valid WASM types.
        let typeInfo = options?.typeInfo;
        if (!typeInfo) {
            try {
                typeInfo = typeCheck(module).typeInfo;
            } catch {
                typeInfo = {
                    inferredReturnTypes: new Map(),
                    inferredLetTypes: new Map(),
                    inferredLambdaParamTypes: new Map(),
                    callArgCoercions: new Map(),
                    stringInterpCoercions: new Map(),
                    resolvedCallSiteEffects: new Map(),
                    inferredLiteralTypes: new Map(),
                };
            }
        }
        const irModule = optimize(lowerModule(module, typeInfo), {
            disableInlining: Boolean(options?.debugMode),
        });

        // Pre-scan: intern all string literals (still walks AST — IR doesn't
        // change string locations and the AST is readily available)
        for (const def of module.definitions) {
            if (def.kind === "fn") {
                collectStrings(def.body, strings);
            }
            if (def.kind === "const") {
                collectStrings([def.value], strings);
            }
        }

        // Also collect strings from the optimized IR — constant folding can create
        // new string values (e.g. "hello " + "world" → "hello world") not in the AST
        const staticNfaFeatureMask = collectIRStrings(irModule, strings);

        // Debug metadata: map function names → AST nodeIds (always built, zero-cost side-table)
        const fnMap: Record<string, string> = {};
        const debugFnNamePtrs = new Map<string, number>();
        for (const def of module.definitions) {
            if (def.kind === "fn") {
                fnMap[def.name] = def.id;
            }
        }

        // Debug mode: intern function names BEFORE toMemorySegments so they're in the data section
        if (options?.debugMode) {
            for (const name of Object.keys(fnMap)) {
                const interned = strings.intern(name);
                debugFnNamePtrs.set(name, interned.offset);
            }
        }

        // Collect all referenced builtins (both host imports and WASM-native helpers)
        // early so we know whether the module uses `Bytes` before laying out linear memory.
        const usedBuiltins = collectUsedWasmBuiltins(irModule, options?.provenSafeNodes);
        const usesBytes = moduleUsesBytes(module, irModule, usedBuiltins);

        // Reserve 256-byte (64 * i32) static length sidecar table before __heap_start
        // for zero-copy negative-handle Bytes whenever the module uses Bytes anywhere.
        // Non-Bytes modules reserve 0 bytes and omit __get_ext_lens_ptr.
        const baseHeapStart = Math.max(8, Math.ceil(strings.totalBytes / 8) * 8);
        const extLensPtr = usesBytes ? baseHeapStart : -1;
        const heapStart = usesBytes ? baseHeapStart + 256 : baseHeapStart;

        // Setup memory with string data segments
        const segments = strings.toMemorySegments(mod);
        const minMemBytes = usesBytes ? heapStart : strings.totalBytes;
        const pages = Math.max(1, Math.ceil(minMemBytes / 65536));
        const maxPages = Math.max(pages, requestedMaxPages);
        mod.setMemory(pages, maxPages, "memory", segments);

        // Build RecordLayout / EnumLayout registries from IR definitions
        const recordLayouts = new Map<string, RecordLayout>();
        const enumLayouts = new Map<string, EnumLayout>();
        for (const rec of irModule.records) {
            const fields = rec.fields.map((f, i) => ({
                name: f.name,
                offset: i * 8,
                wasmType: edictTypeToWasm(f.resolvedType),
            }));
            recordLayouts.set(rec.name, { fields, totalSize: rec.fields.length * 8 });
        }
        for (const en of irModule.enums) {
            const variants = en.variants.map(v => {
                const fields = v.fields.map((f, i) => ({
                    name: f.name,
                    offset: 8 + i * 8,
                    wasmType: edictTypeToWasm(f.resolvedType),
                }));
                return {
                    name: v.name,
                    tag: v.tag,
                    fields,
                    totalSize: 8 + v.fields.length * 8,
                };
            });
            enumLayouts.set(en.name, { variants });
        }

        // Register built-in Option enum layout: None (tag 0), Some(value) (tag 1)
        if (!enumLayouts.has("Option")) {
            enumLayouts.set("Option", {
                variants: [
                    { name: "None", tag: 0, fields: [], totalSize: 8 },
                    { name: "Some", tag: 1, fields: [{ name: "value", offset: 8, wasmType: binaryen.i32 }], totalSize: 16 },
                ],
            });
        }

        // Register built-in Result enum layout: Ok (tag 0), Err (tag 1)
        if (!enumLayouts.has("Result")) {
            enumLayouts.set("Result", {
                variants: [
                    { name: "Ok", tag: 0, fields: [{ name: "value", offset: 8, wasmType: binaryen.i32 }], totalSize: 16 },
                    { name: "Err", tag: 1, fields: [{ name: "error", offset: 8, wasmType: binaryen.i32 }], totalSize: 16 },
                ],
            });
        }

        // Initialize bump allocator heap pointer (strictly after extLensPtr + 256 if Bytes used)
        mod.addGlobal("__heap_start", binaryen.i32, false, mod.i32.const(heapStart));
        mod.addGlobal("__heap_ptr", binaryen.i32, true, mod.i32.const(heapStart));

        // Build function signature registry from IR functions
        const fnSigs = new Map<string, FunctionSig>();

        // Register builtins in fnSigs
        for (const [name, builtin] of BUILTIN_FUNCTIONS) {
            fnSigs.set(name, {
                returnType: edictTypeToWasm(builtin.type.returnType),
                paramTypes: builtin.type.params.map(p => edictTypeToWasm(p)),
            });
        }

        // Register user function sigs from IR (pre-resolved types — no heuristic fallback)
        for (const irFn of irModule.functions) {
            const wasmParamTypes: binaryen.Type[] = [binaryen.i32]; // __env
            for (const p of irFn.params) {
                wasmParamTypes.push(edictTypeToWasm(p.resolvedType));
            }
            // Empty-body functions → none return type (matches compileFunctionFromIR override)
            const returnType = irFn.body.length === 0
                ? binaryen.none
                : edictTypeToWasm(irFn.resolvedReturnType);
            fnSigs.set(irFn.name, {
                returnType,
                paramTypes: wasmParamTypes,
            });
        }

        // Function table for indirect calls (call_indirect)
        // Assign collision-free internal WASM names when a user function shadows
        // a builtin name, so both the user function and internal builtin calls
        // (e.g. String '+' -> string_concat) coexist cleanly in the same module.
        const userFnNames = new Set(irModule.functions.map(f => f.name));
        const wasmFnNames = new Map<string, string>();
        const tableFunctions: string[] = [];
        const fnTableIndices = new Map<string, number>();
        for (const irFn of irModule.functions) {
            let wasmName = irFn.name;
            if (BUILTIN_FUNCTIONS.has(wasmName)) {
                wasmName = `__user_${irFn.name}`;
                while (userFnNames.has(wasmName) || BUILTIN_FUNCTIONS.has(wasmName)) {
                    wasmName = `_${wasmName}`;
                }
            }
            wasmFnNames.set(irFn.name, wasmName);
            fnTableIndices.set(irFn.name, tableFunctions.length);
            tableFunctions.push(wasmName);
        }

        // Import referenced host builtins only (usedBuiltins computed before memory setup)
        for (const [name, builtin] of BUILTIN_FUNCTIONS) {
            const [importModule, importBase] = builtin.wasmImport;
            if (importModule === "__wasm") continue;
            if (!usedBuiltins.has(name)) continue;
            const wasmParams: binaryen.Type[] = builtin.type.params.map(p => edictTypeToWasm(p));
            mod.addFunctionImport(
                name,
                importModule,
                importBase,
                wasmParams.length > 0
                    ? binaryen.createType(wasmParams)
                    : binaryen.none,
                edictTypeToWasm(builtin.type.returnType),
            );
        }

        // Import module-level imports as WASM host imports
        const importedNames = new Set<string>();
        for (const imp of module.imports) {
            for (const name of imp.names) {
                if (!BUILTIN_FUNCTIONS.has(name)) {
                    const declaredType = imp.types?.[name];
                    if (declaredType && declaredType.kind === "fn_type") {
                        const wasmParams: binaryen.Type[] = declaredType.params.map(p => edictTypeToWasm(p));
                        const wasmReturnType = edictTypeToWasm(declaredType.returnType);
                        mod.addFunctionImport(
                            name,
                            imp.module,
                            name,
                            wasmParams.length > 0
                                ? binaryen.createType(wasmParams)
                                : binaryen.none,
                            wasmReturnType,
                        );
                        fnSigs.set(name, { returnType: wasmReturnType, paramTypes: wasmParams });
                    } else {
                        importedNames.add(name);
                    }
                }
            }
        }

        if (importedNames.size > 0) {
            const importSigs = inferImportSignatures(module, importedNames);
            for (const [name, sig] of importSigs) {
                const imp = module.imports.find(i => i.names.includes(name));
                const importModule = imp ? imp.module : "host";
                mod.addFunctionImport(
                    name,
                    importModule,
                    name,
                    sig.paramTypes.length > 0
                        ? binaryen.createType(sig.paramTypes)
                        : binaryen.none,
                    sig.returnType,
                );
                fnSigs.set(name, { returnType: sig.returnType, paramTypes: sig.paramTypes });
            }
        }

        // Compile const definitions from IR
        const constGlobals = new Map<string, binaryen.Type>();

        const cc: CompilationContext = {
            mod, strings, fnSigs, errors,
            constGlobals, recordLayouts, enumLayouts, fnTableIndices, tableFunctions,
            provenSafeNodes: options?.provenSafeNodes,
        };

        for (const irConst of irModule.constants) {
            const wasmType = edictTypeToWasm(irConst.resolvedType);
            const tmpCtx = new FunctionContext([]);
            const initExpr = compileIRExpr(irConst.value, cc, tmpCtx);
            mod.addGlobal(irConst.name, wasmType, false, initExpr);
            constGlobals.set(irConst.name, wasmType);
        }

        // Debug mode: import trace host functions
        if (options?.debugMode) {
            mod.addFunctionImport(
                "__trace_enter", "debug", "__trace_enter",
                binaryen.createType([binaryen.i32]), binaryen.none,
            );
            mod.addFunctionImport(
                "__trace_exit", "debug", "__trace_exit",
                binaryen.createType([binaryen.i32]), binaryen.none,
            );
        }

        // Compile each IR function
        for (const irFn of irModule.functions) {
            compileFunctionFromIR(
                irFn,
                irModule.functions,
                wasmFnNames.get(irFn.name)!,
                cc,
                options?.debugMode ? debugFnNamePtrs : undefined,
            );
        }

        // Generate internal WASM runtime helpers (__alloc with memory.grow, __string_eq, optional __string_cmp)
        generateAllocHelper(mod);
        generateStringEqHelper(mod);
        if (usedBuiltins.has("__string_cmp")) {
            generateStringCmp(mod);
        }

        // Generate referenced WASM-native builtins (arrays, strings, HOFs, COW helpers).
        // When `bytes_length` is emitted for a Bytes-using module, bind `extLensPtr` so
        // negative zero-copy Bytes handles resolve their byte length from the sidecar table.
        if (usedBuiltins.has("bytes_length") && extLensPtr >= 0) {
            const builtinsWithoutBytesLen = new Set(usedBuiltins);
            builtinsWithoutBytesLen.delete("bytes_length");
            generateWasmBuiltins(mod, builtinsWithoutBytesLen);
            generateBytesLength(mod, extLensPtr);
        } else {
            generateWasmBuiltins(mod, usedBuiltins);
        }
        // Generate referenced 64-bit scalar array WASM-native builtins (Float / Int64)
        generateWasmArray64Builtins(mod, usedBuiltins);
        // For static-NFA-only regex modules (zero dynamic __regex_compile), emit the
        // minimal 4-tier __regex_exec_compiled specialization required by static NFAs.
        const hasDynamicRegex = Object.keys(REGEX_STATIC_NFA_MAP).some(name => usedBuiltins.has(name));
        const hasStaticRegexNfa = Array.from(WASM_NATIVE_REGEX_NFA_GENERATORS.keys()).some(name => usedBuiltins.has(name));
        if (hasStaticRegexNfa && !hasDynamicRegex) {
            const tier = selectRegexExecTier(staticNfaFeatureMask, false);
            if (tier === 0) generateRegexExecCompiledLean(mod);
            else if (tier === 1) generateRegexExecCompiledCls(mod);
            else if (tier === 2) generateRegexExecCompiledNoLazy(mod);
            else generateRegexExecCompiled(mod);
        }
        // Generate referenced static-NFA regex wrappers (skips __regex_compile when all patterns are literals)
        for (const [nfaName, genFn] of WASM_NATIVE_REGEX_NFA_GENERATORS) {
            if (usedBuiltins.has(nfaName)) {
                genFn(mod);
            }
        }

        // Build function table for indirect calls (call_indirect)
        mod.addTable("__fn_table", tableFunctions.length, tableFunctions.length);
        if (tableFunctions.length > 0) {
            mod.addActiveElementSegment(
                "__fn_table", "__fn_elems", tableFunctions, mod.i32.const(0),
            );
        }

        // Export "main" (if present) and any function marked with `export: true`
        // via thin __env-free trampoline wrappers so host callers never see the
        // internal closure environment pointer at param 0.
        const exportedNames = new Set<string>();
        for (const irFn of irModule.functions) {
            if (irFn.name !== "main" && irFn.export !== true) continue;
            if (exportedNames.has(irFn.name)) continue;
            exportedNames.add(irFn.name);

            const userParamTypes = irFn.params.map(p => edictTypeToWasm(p.resolvedType));
            const wrapperParamType = userParamTypes.length > 0
                ? binaryen.createType(userParamTypes)
                : binaryen.none;
            const returnType = irFn.body.length === 0
                ? binaryen.none
                : edictTypeToWasm(irFn.resolvedReturnType);
            const callArgs: binaryen.ExpressionRef[] = [
                mod.i32.const(0),
                ...userParamTypes.map((wt, i) => mod.local.get(i, wt)),
            ];
            const wrapperName = `__export_${irFn.name}`;
            const targetWasmName = wasmFnNames.get(irFn.name) ?? irFn.name;
            mod.addFunction(
                wrapperName,
                wrapperParamType,
                returnType,
                [],
                mod.call(targetWasmName, callArgs, returnType),
            );
            mod.addFunctionExport(wrapperName, irFn.name);
        }

        // Export bump allocator and heap management helpers for host callers
        mod.addFunctionExport("__alloc", "__alloc");

        // Export getter/setter functions for globals needed by host builtins
        mod.addFunction(
            "__get_heap_ptr", binaryen.none, binaryen.i32, [],
            mod.global.get("__heap_ptr", binaryen.i32),
        );
        mod.addFunctionExport("__get_heap_ptr", "__get_heap_ptr");

        mod.addFunction(
            "__set_heap_ptr", binaryen.createType([binaryen.i32]), binaryen.none, [],
            mod.global.set("__heap_ptr", mod.local.get(0, binaryen.i32)),
        );
        mod.addFunctionExport("__set_heap_ptr", "__set_heap_ptr");

        mod.addFunction(
            "__heap_reset", binaryen.none, binaryen.none, [],
            mod.global.set("__heap_ptr", mod.global.get("__heap_start", binaryen.i32)),
        );
        mod.addFunctionExport("__heap_reset", "__heap_reset");

        mod.addFunction(
            "__get_heap_start", binaryen.none, binaryen.i32, [],
            mod.global.get("__heap_start", binaryen.i32),
        );
        mod.addFunctionExport("__get_heap_start", "__get_heap_start");

        // Export deterministic ABI drift guard hash
        mod.addFunction(
            "__abi_hash", binaryen.none, binaryen.i32, [],
            mod.i32.const(abiManifest.abiHash),
        );
        mod.addFunctionExport("__abi_hash", "__abi_hash");

        // Export zero-copy Bytes length sidecar pointer (ONLY for modules that use Bytes)
        if (extLensPtr >= 0) {
            mod.addFunction(
                "__get_ext_lens_ptr", binaryen.none, binaryen.i32, [],
                mod.i32.const(extLensPtr),
            );
            mod.addFunctionExport("__get_ext_lens_ptr", "__get_ext_lens_ptr");
        }

        if (errors.length > 0) {
            return { ok: false, errors };
        }

        const wat = options?.emitWat ? mod.emitText() : undefined;
        const wasm = mod.emitBinary();

        const result: CompileSuccess = { ok: true, wasm, abiManifest, ...(wat ? { wat } : {}) };
        if (options?.debugMode) {
            result.debugMetadata = { fnMap };
        }
        return result;
    } catch (e) {
        errors.push(wasmValidationError(e instanceof Error ? e.message : String(e)));
        return { ok: false, errors };
    }
}

// =============================================================================
// IR Function compilation — replaces legacy compileFunction
// =============================================================================

/**
 * Compile an IR function to WASM.
 *
 * Reads pre-resolved types from the IR - no heuristic type inference:
 * - Return type: `irFn.resolvedReturnType`
 * - Param types: `irParam.resolvedType`
 * - Body compilation: `compileIRExpr`
 */
export function compileFunctionFromIR(
    irFn: IRFunction,
    allFns: readonly IRFunction[],
    wasmFnName: string,
    cc: CompilationContext,
    debugFnNamePtrs?: Map<string, number>,
): void {
    const { mod } = cc;

    // Build parameter list with pre-resolved types from IR
    const allParams: { name: string; wasmType: binaryen.Type; edictTypeName: string | undefined; edictType?: import("../ast/types.js").TypeExpr }[] = [
        { name: "__env", wasmType: binaryen.i32, edictTypeName: undefined },
    ];
    for (const p of irFn.params) {
        const wasmType = edictTypeToWasm(p.resolvedType);
        // Derive edictTypeName from resolvedType (replaces heuristic chain)
        let edictTypeName: string | undefined;
        if (p.resolvedType.kind === "named") edictTypeName = p.resolvedType.name;
        else if (p.resolvedType.kind === "option") edictTypeName = "Option";
        else if (p.resolvedType.kind === "result") edictTypeName = "Result";
        else if (p.resolvedType.kind === "basic" && p.resolvedType.name === "String") edictTypeName = "String";
        else if (p.resolvedType.kind === "tuple") edictTypeName = "__tuple";

        allParams.push({ name: p.name, wasmType, edictTypeName, edictType: p.resolvedType });
    }

    // Detect self-tail-call optimization eligibility (disabled in debugMode to preserve traces)
    const canTco = !debugFnNamePtrs
        && irFn.body.length > 0
        && hasSelfTailCall(irFn.body, irFn.name);

    const ctx = new FunctionContext(allParams, canTco);

    // Closure env unpacking: for lifted lambdas, load captured variables from __env
    const closureEnvLoads: binaryen.ExpressionRef[] = [];
    if (irFn.closureEnv.length > 0) {
        let offset = 0;
        for (const capture of irFn.closureEnv) {
            const wasmType = edictTypeToWasm(capture.resolvedType);
            const localIdx = ctx.addLocal(capture.name, wasmType);
            const envParam = ctx.getLocal("__env");
            if (envParam) {
                const load = wasmType === binaryen.f64
                    ? mod.f64.load(offset, 0, mod.local.get(envParam.index, binaryen.i32))
                    : wasmType === binaryen.i64
                        ? i64Load(mod, offset, 0, mod.local.get(envParam.index, binaryen.i32))
                        : mod.i32.load(offset, 0, mod.local.get(envParam.index, binaryen.i32));
                closureEnvLoads.push(mod.local.set(localIdx, load));
            }
            offset += 8;
        }
    }

    // Return type from IR — override to none for empty-body functions
    // (the lowering defaults to UNKNOWN_TYPE=Int for empty bodies, but they should be void)
    const returnType = irFn.body.length === 0
        ? binaryen.none
        : edictTypeToWasm(irFn.resolvedReturnType);

    const paramTypes = allParams.map(p => p.wasmType);
    const paramType = paramTypes.length > 0
        ? binaryen.createType(paramTypes)
        : binaryen.none;

    let tco: TcoContext | undefined;
    const tcoInitExprs: binaryen.ExpressionRef[] = [];
    let compiledBody: IRExpr[] = irFn.body;
    if (canTco) {
        const paramLocalIndices: number[] = [];
        const tempLocalIndices: number[] = [];
        const paramWasmTypes: binaryen.Type[] = [];
        for (let i = 0; i < irFn.params.length; i++) {
            const p = irFn.params[i]!;
            const wt = edictTypeToWasm(p.resolvedType);
            paramLocalIndices.push(i + 1); // +1 because local 0 is __env
            tempLocalIndices.push(ctx.addLocal(`__tco_arg_${i}`, wt));
            paramWasmTypes.push(wt);
        }
        const ownershipPlan = analyzeUniqueTcoParams(irFn, allFns);
        const ownedParams = new Map<number, { paramName: string; ownedLocalIdx: number }>();
        for (const slot of ownershipPlan.eligibleSlots) {
            const p = irFn.params[slot]!;
            const ownedLocalIdx = ctx.addLocal(`__tco_owned_${slot}`, binaryen.i32);
            ownedParams.set(slot, { paramName: p.name, ownedLocalIdx });
            tcoInitExprs.push(mod.local.set(ownedLocalIdx, mod.i32.const(0)));
        }
        if (ownedParams.size > 0) {
            const cowCallRewrites = new Map<
                IRCall,
                { readonly originalExpr: IRExpr; readonly paramSlot: number; readonly sourceVarName: string }
            >();
            if (ownershipPlan.cowLets.size > 0) {
                compiledBody = rewriteCowLetsInBody(irFn.body, ownershipPlan.cowLets, cowCallRewrites);
            }
            registerTcoCowState(ctx, {
                plan: ownershipPlan,
                ownedParams,
                cowCallRewrites,
            });
        }
        tco = {
            fnName: irFn.name,
            loopLabel: "__tco_loop",
            paramLocalIndices,
            tempLocalIndices,
            paramWasmTypes,
            returnType,
            ...(ownedParams.size > 0 ? { ownedParams } : {}),
            ...(ownedParams.size > 0 && returnType !== binaryen.none && irFn.effects.every(e => e === "pure")
                ? {
                    acquire: {
                        label: "__tco_acquire",
                        slotLocal: ctx.addLocal("__tco_acquire_slot", binaryen.i32),
                        helpers: new Map(),
                    },
                }
                : {}),
        };
    }

    // Compile body from IR expressions
    const bodyExprs = [
        ...closureEnvLoads,
        ...compiledBody.map((irExpr, i) => {
            const isLast = i === compiledBody.length - 1;
            const compiled = compileIRExpr(irExpr, cc, ctx, isLast ? tco : undefined);
            // Non-final expressions that produce values must be dropped (never drop void/none)
            if (!isLast && !isVoidWasmExpr(irExpr, cc)) {
                return mod.drop(compiled);
            }
            return compiled;
        }),
    ];

    // Fixup: if the last body expression is `ir_let` and the function returns a value,
    // append a local.get to re-read the just-bound variable
    if (returnType !== binaryen.none && compiledBody.length > 0) {
        const lastExpr = compiledBody[compiledBody.length - 1]!;
        if (lastExpr.kind === "ir_let") {
            const local = ctx.getLocal(lastExpr.name);
            if (local) bodyExprs.push(mod.local.get(local.index, local.type));
        }
    }

    // Debug mode: wrap body with __trace_enter and __trace_exit
    if (debugFnNamePtrs) {
        const namePtr = debugFnNamePtrs.get(irFn.name);
        if (namePtr !== undefined) {
            const enterCall = mod.call("__trace_enter", [mod.i32.const(namePtr)], binaryen.none);
            const exitCall = mod.call("__trace_exit", [mod.i32.const(namePtr)], binaryen.none);

            if (returnType === binaryen.none) {
                bodyExprs.unshift(enterCall);
                bodyExprs.push(exitCall);
            } else {
                const tmpIdx = ctx.addLocal("__debug_ret", returnType);
                bodyExprs.unshift(enterCall);
                const finalExpr = bodyExprs.pop()!;
                bodyExprs.push(mod.local.set(tmpIdx, finalExpr));
                bodyExprs.push(exitCall);
                bodyExprs.push(mod.local.get(tmpIdx, returnType));
            }
        }
    }

    let body: binaryen.ExpressionRef;
    if (bodyExprs.length === 0) {
        body = mod.nop();
    } else if (bodyExprs.length === 1) {
        body = bodyExprs[0]!;
    } else {
        body = mod.block(null, bodyExprs, returnType);
    }

    if (tco) {
        const loop = mod.loop(tco.loopLabel, body, returnType);
        const looped = tco.acquire && tco.acquire.helpers.size > 0
            ? wrapWithAcquire(mod, ctx, tco, tco.acquire, loop)
            : loop;
        body = tcoInitExprs.length > 0
            ? mod.block(null, [...tcoInitExprs, looped], returnType)
            : looped;
    }

    mod.addFunction(wasmFnName, paramType, returnType, ctx.varTypes, body);
}

/**
 * Shallow-rewrite proven-safe COW `ir_let` nodes along the tail spine so their
 * initializer delegates through `compileIRCall` to branch-aware COW emission,
 * while preserving exact object identity on all self-tail-call `IRCall` nodes.
 */
function rewriteCowLetsInBody(
    exprs: readonly IRExpr[],
    cowLets: ReadonlyMap<IRLet, CowLetBindingPlan>,
    cowCallRewrites: Map<
        IRCall,
        { readonly originalExpr: IRExpr; readonly paramSlot: number; readonly sourceVarName: string }
    >,
): IRExpr[] {
    let changed = false;
    const out = exprs.map(expr => {
        const rewritten = rewriteCowLetExpr(expr, cowLets, cowCallRewrites);
        if (rewritten !== expr) changed = true;
        return rewritten;
    });
    return changed ? out : (exprs as IRExpr[]);
}

function rewriteCowLetExpr(
    expr: IRExpr,
    cowLets: ReadonlyMap<IRLet, CowLetBindingPlan>,
    cowCallRewrites: Map<
        IRCall,
        { readonly originalExpr: IRExpr; readonly paramSlot: number; readonly sourceVarName: string }
    >,
): IRExpr {
    if (expr.kind === "ir_let") {
        const binding = cowLets.get(expr);
        if (!binding) return expr;
        const wrapperCall: IRCall = {
            kind: "ir_call",
            sourceId: expr.sourceId,
            resolvedType: expr.value.resolvedType,
            fn: {
                kind: "ir_ident",
                sourceId: expr.sourceId,
                resolvedType: expr.value.resolvedType,
                name: "__cow_let_eval",
                scope: "function",
            },
            args: [],
            callKind: "builtin",
            stringParamIndices: [],
            argCoercions: {},
        };
        cowCallRewrites.set(wrapperCall, {
            originalExpr: expr.value,
            paramSlot: binding.paramSlot,
            sourceVarName: binding.sourceVarName,
        });
        return { ...expr, value: wrapperCall };
    }
    if (expr.kind === "ir_if" && expr.else.length > 0) {
        const newThen = rewriteCowLetsInBody(expr.then, cowLets, cowCallRewrites);
        const newElse = rewriteCowLetsInBody(expr.else, cowLets, cowCallRewrites);
        if (newThen === expr.then && newElse === expr.else) return expr;
        return { ...expr, then: newThen, else: newElse };
    }
    if (expr.kind === "ir_block") {
        const newBody = rewriteCowLetsInBody(expr.body, cowLets, cowCallRewrites);
        if (newBody === expr.body) return expr;
        return { ...expr, body: newBody };
    }
    if (expr.kind === "ir_match") {
        let armsChanged = false;
        const newArms = expr.arms.map(arm => {
            const newBody = rewriteCowLetsInBody(arm.body, cowLets, cowCallRewrites);
            if (newBody !== arm.body) {
                armsChanged = true;
                return { ...arm, body: newBody };
            }
            return arm;
        });
        if (!armsChanged) return expr;
        return { ...expr, arms: newArms };
    }
    return expr;
}


// =============================================================================
// Self-Tail-Call Detection & Internal Runtime Helpers
// =============================================================================

function hasSelfTailCall(exprs: IRExpr[], fnName: string): boolean {
    if (exprs.length === 0) return false;
    const last = exprs[exprs.length - 1]!;
    switch (last.kind) {
        case "ir_call":
            return last.callKind === "direct"
                && last.fn.kind === "ir_ident"
                && last.fn.name === fnName;
        case "ir_if":
            return last.else.length > 0
                && (hasSelfTailCall(last.then, fnName) || hasSelfTailCall(last.else, fnName));
        case "ir_block":
            return hasSelfTailCall(last.body, fnName);
        case "ir_match":
            return last.arms.some(arm => hasSelfTailCall(arm.body, fnName));
        default:
            return false;
    }
}

/**
 * Emit internal `__alloc(size: i32) -> i32` helper.
 * Rejects negative sizes and 32-bit unsigned overflow, 8-byte aligns size,
 * grows WASM linear memory via memory.grow using unsigned comparisons if needed,
 * traps on OOM, and advances __heap_ptr.
 *
 * @param mod - WASM module receiving the `__alloc` function definition
 */
export function generateAllocHelper(mod: binaryen.Module): void {
    const size = 0, ptr = 1, newPtr = 2, curPages = 3, pagesNeeded = 4, growPages = 5, aligned = 6;
    const body = mod.block(null, [
        // Reject negative allocation sizes immediately
        mod.if(
            mod.i32.lt_s(mod.local.get(size, binaryen.i32), mod.i32.const(0)),
            mod.unreachable(),
        ),
        // aligned = (size + 7) & -8; trap on unsigned wraparound
        mod.local.set(
            aligned,
            mod.i32.and(
                mod.i32.add(mod.local.get(size, binaryen.i32), mod.i32.const(7)),
                mod.i32.const(-8),
            ),
        ),
        mod.if(
            mod.i32.lt_u(mod.local.get(aligned, binaryen.i32), mod.local.get(size, binaryen.i32)),
            mod.unreachable(),
        ),
        // ptr = __heap_ptr; newPtr = ptr + aligned; trap on unsigned 32-bit wraparound
        mod.local.set(ptr, mod.global.get("__heap_ptr", binaryen.i32)),
        mod.local.set(
            newPtr,
            mod.i32.add(mod.local.get(ptr, binaryen.i32), mod.local.get(aligned, binaryen.i32)),
        ),
        mod.if(
            mod.i32.lt_u(mod.local.get(newPtr, binaryen.i32), mod.local.get(ptr, binaryen.i32)),
            mod.unreachable(),
        ),
        mod.local.set(curPages, mod.mem.size()),
        // Grow when curPages <u 65536 AND newPtr >u (curPages << 16).
        // When curPages == 65536, linear memory is already 4 GiB and any non-wrapping newPtr fits.
        mod.if(
            mod.i32.and(
                mod.i32.lt_u(mod.local.get(curPages, binaryen.i32), mod.i32.const(65536)),
                mod.i32.gt_u(
                    mod.local.get(newPtr, binaryen.i32),
                    mod.i32.shl(mod.local.get(curPages, binaryen.i32), mod.i32.const(16)),
                ),
            ),
            mod.block(null, [
                // pagesNeeded = (((newPtr - (curPages << 16)) - 1) >>> 16) + 1 (overflow-free for diff in 1..0xFFFFFFFF)
                mod.local.set(
                    pagesNeeded,
                    mod.i32.add(
                        mod.i32.shr_u(
                            mod.i32.sub(
                                mod.i32.sub(
                                    mod.local.get(newPtr, binaryen.i32),
                                    mod.i32.shl(mod.local.get(curPages, binaryen.i32), mod.i32.const(16)),
                                ),
                                mod.i32.const(1),
                            ),
                            mod.i32.const(16),
                        ),
                        mod.i32.const(1),
                    ),
                ),
                // Geometric 2x growth: max_u(pagesNeeded, curPages), with fallback to exact pagesNeeded
                mod.local.set(
                    growPages,
                    mod.if(
                        mod.i32.gt_u(mod.local.get(pagesNeeded, binaryen.i32), mod.local.get(curPages, binaryen.i32)),
                        mod.local.get(pagesNeeded, binaryen.i32),
                        mod.local.get(curPages, binaryen.i32),
                    ),
                ),
                mod.if(
                    mod.i32.eq(mod.mem.grow(mod.local.get(growPages, binaryen.i32)), mod.i32.const(-1)),
                    mod.if(
                        mod.i32.eq(mod.mem.grow(mod.local.get(pagesNeeded, binaryen.i32)), mod.i32.const(-1)),
                        mod.unreachable(),
                    ),
                ),
            ], binaryen.none),
        ),
        mod.global.set("__heap_ptr", mod.local.get(newPtr, binaryen.i32)),
        mod.local.get(ptr, binaryen.i32),
    ], binaryen.i32);
    mod.addFunction(
        "__alloc",
        binaryen.createType([binaryen.i32]),
        binaryen.i32,
        [binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32],
        body,
    );
}

/**
 * Emit internal `__string_eq(a: i32, b: i32) -> i32` helper.
 * Compares length-prefixed UTF-8 strings by value ([len:i32][bytes...]).
 */
export function generateStringEqHelper(mod: binaryen.Module): void {
    const a = 0, b = 1, lenA = 2, i = 3, res = 4;
    const check = mod.block("__streq_done", [
        mod.if(
            mod.i32.eq(mod.local.get(a, binaryen.i32), mod.local.get(b, binaryen.i32)),
            mod.block(null, [
                mod.local.set(res, mod.i32.const(1)),
                mod.br("__streq_done"),
            ], binaryen.none),
        ),
        mod.local.set(lenA, mod.i32.load(0, 0, mod.local.get(a, binaryen.i32))),
        mod.if(
            mod.i32.ne(mod.local.get(lenA, binaryen.i32), mod.i32.load(0, 0, mod.local.get(b, binaryen.i32))),
            mod.block(null, [
                mod.local.set(res, mod.i32.const(0)),
                mod.br("__streq_done"),
            ], binaryen.none),
        ),
        mod.local.set(res, mod.i32.const(1)),
        mod.local.set(i, mod.i32.const(0)),
        mod.if(
            mod.i32.gt_s(mod.local.get(lenA, binaryen.i32), mod.i32.const(0)),
            mod.loop("__streq_loop", mod.block(null, [
                mod.if(
                    mod.i32.ne(
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(a, binaryen.i32), mod.local.get(i, binaryen.i32))),
                        mod.i32.load8_u(4, 0, mod.i32.add(mod.local.get(b, binaryen.i32), mod.local.get(i, binaryen.i32))),
                    ),
                    mod.block(null, [
                        mod.local.set(res, mod.i32.const(0)),
                        mod.br("__streq_done"),
                    ], binaryen.none),
                ),
                mod.local.set(i, mod.i32.add(mod.local.get(i, binaryen.i32), mod.i32.const(1))),
                mod.br("__streq_loop", mod.i32.lt_s(mod.local.get(i, binaryen.i32), mod.local.get(lenA, binaryen.i32))),
            ], binaryen.none)),
        ),
    ], binaryen.none);
    const body = mod.block(null, [check, mod.local.get(res, binaryen.i32)], binaryen.i32);
    mod.addFunction(
        "__string_eq",
        binaryen.createType([binaryen.i32, binaryen.i32]),
        binaryen.i32,
        [binaryen.i32, binaryen.i32, binaryen.i32],
        body,
    );
}


// =============================================================================
// IR String Collection — scan optimized IR for string literals
// =============================================================================
// Constant folding can produce new strings (e.g. "hello " + "world" → "hello world")
// that don't exist in the original AST. These must be interned before
// toMemorySegments() finalizes the string data section.

/**
 * Collect string literals and static regex NFA blobs from an optimized IR module.
 * Returns the combined static NFA feature bitmask.
 */
export function collectIRStrings(irModule: IRModuleType, strings: StringTable): number {
    const state = { staticNfaFeatureMask: 0 };
    for (const fn of irModule.functions) {
        for (const expr of fn.body) collectIRStringExpr(expr, strings, state);
    }
    for (const c of irModule.constants) {
        collectIRStringExpr(c.value, strings, state);
    }
    return state.staticNfaFeatureMask;
}

function collectIRStringExpr(
    expr: IRExpr,
    strings: StringTable,
    state: { staticNfaFeatureMask: number },
): void {
    switch (expr.kind) {
        case "ir_literal":
            if (typeof expr.value === "string") strings.intern(expr.value);
            break;
        case "ir_binop":
            collectIRStringExpr(expr.left, strings, state);
            collectIRStringExpr(expr.right, strings, state);
            break;
        case "ir_unop":
            collectIRStringExpr(expr.operand, strings, state);
            break;
        case "ir_call": {
            collectIRStringExpr(expr.fn, strings, state);
            const staticSpec = expr.callKind === "builtin" && expr.fn.kind === "ir_ident"
                ? REGEX_STATIC_NFA_MAP[expr.fn.name]
                : undefined;
            const patArg = staticSpec ? expr.args[staticSpec.patternArgIndex] : undefined;
            const isStaticRegex = staticSpec !== undefined
                && patArg?.kind === "ir_literal"
                && typeof patArg.value === "string";
            if (isStaticRegex) {
                const blob = precompileRegexNfaBytes(patArg.value as string);
                if (blob !== null) {
                    strings.internRawBytes(`\0nfa:${patArg.value as string}`, blob, 4);
                    state.staticNfaFeatureMask |= nfaBlobFeatureMask(blob);
                }
            }
            for (let i = 0; i < expr.args.length; i++) {
                if (isStaticRegex && i === staticSpec.patternArgIndex) continue;
                collectIRStringExpr(expr.args[i]!, strings, state);
            }
            break;
        }
        case "ir_if":
            collectIRStringExpr(expr.condition, strings, state);
            for (const e of expr.then) collectIRStringExpr(e, strings, state);
            for (const e of expr.else) collectIRStringExpr(e, strings, state);
            break;
        case "ir_let":
            collectIRStringExpr(expr.value, strings, state);
            break;
        case "ir_block":
            for (const e of expr.body) collectIRStringExpr(e, strings, state);
            break;
        case "ir_match":
            collectIRStringExpr(expr.target, strings, state);
            for (const arm of expr.arms) {
                if (arm.pattern.kind === "literal_pattern" && typeof arm.pattern.value === "string") {
                    strings.intern(arm.pattern.value);
                }
                for (const e of arm.body) collectIRStringExpr(e, strings, state);
            }
            break;
        case "ir_record":
        case "ir_enum_constructor":
            for (const f of expr.fields) collectIRStringExpr(f.value, strings, state);
            break;
        case "ir_array":
        case "ir_tuple":
            for (const e of expr.elements) collectIRStringExpr(e, strings, state);
            break;
        case "ir_access":
            collectIRStringExpr(expr.target, strings, state);
            break;
        case "ir_string_interp":
            for (const p of expr.parts) collectIRStringExpr(p.expr, strings, state);
            break;
    }
}

/**
 * Collect all WASM-native builtin names referenced by an IRModule so unused
 * WASM runtime functions are not emitted into small binaries.
 */
export function collectUsedWasmBuiltins(
    irModule: IRModuleType,
    provenSafeNodes?: ReadonlySet<string>,
): Set<string> {
    const used = new Set<string>();
    const visit = (expr: IRExpr): void => {
        switch (expr.kind) {
            case "ir_literal":
            case "ir_lambda_ref":
                break;
            case "ir_ident":
                if (expr.scope === "function" && expr.name === "string_byte_length") {
                    used.add("string_byte_length");
                }
                break;
            case "ir_binop":
                if (
                    expr.resolvedOperandType.kind === "basic"
                    && expr.resolvedOperandType.name === "String"
                ) {
                    if (expr.op === "+") {
                        used.add("string_concat");
                        used.add("__string_concat_cow");
                    } else if (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") {
                        used.add("__string_cmp");
                    }
                }
                visit(expr.left);
                visit(expr.right);
                break;
            case "ir_unop":
                visit(expr.operand);
                break;
            case "ir_call":
                if (expr.callKind === "builtin" && expr.fn.kind === "ir_ident") {
                    if (expr.fn.name === "__string_concat_multi") {
                        // Compiled inline with __alloc + memory.copy (zero string_concat helper needed)
                        for (const a of expr.args) visit(a);
                        break;
                    }
                    const isInlinedStringByteLength = expr.fn.name === "string_byte_length"
                        && expr.args.length === 1;
                    const isInlinedArrayGet = expr.fn.name === "array_get"
                        && expr.args.length === 2
                        && Boolean(provenSafeNodes?.has(expr.sourceId));
                    const isInlinedBytesAt = (
                        expr.fn.name === "bytes_byte_at"
                        || expr.fn.name === "string_byte_at"
                        || expr.fn.name === "bytes_u16_le_at"
                        || expr.fn.name === "bytes_u16_be_at"
                        || expr.fn.name === "bytes_u32_le_at"
                        || expr.fn.name === "bytes_u32_be_at"
                    )
                        && expr.args.length === 2
                        && Boolean(provenSafeNodes?.has(expr.sourceId));
                    const staticSpec = REGEX_STATIC_NFA_MAP[expr.fn.name];
                    const patArg = staticSpec ? expr.args[staticSpec.patternArgIndex] : undefined;
                    const isStaticRegex = staticSpec !== undefined
                        && patArg?.kind === "ir_literal"
                        && typeof patArg.value === "string";
                    const arrCall = resolveArrayBuiltinCall(expr);
                    if (isStaticRegex) {
                        used.add(staticSpec.nfaFn);
                    } else if (!isInlinedStringByteLength && !isInlinedArrayGet && !isInlinedBytesAt) {
                        used.add(arrCall ? arrCall.targetName : expr.fn.name);
                    }
                    if (arrCall?.cowName) {
                        used.add(arrCall.cowName);
                    }
                    if (expr.fn.name === "string_concat") used.add("__string_concat_cow");
                }
                for (const c of Object.values(expr.argCoercions)) {
                    if (c) used.add(c);
                }
                if (!(expr.callKind !== "indirect" && expr.fn.kind === "ir_ident")) {
                    visit(expr.fn);
                }
                for (const a of expr.args) visit(a);
                break;
            case "ir_if":
                visit(expr.condition);
                for (const e of expr.then) visit(e);
                for (const e of expr.else) visit(e);
                break;
            case "ir_let":
                visit(expr.value);
                break;
            case "ir_block":
                for (const e of expr.body) visit(e);
                break;
            case "ir_match":
                visit(expr.target);
                for (const arm of expr.arms) {
                    for (const e of arm.body) visit(e);
                }
                break;
            case "ir_record":
            case "ir_enum_constructor":
                for (const f of expr.fields) visit(f.value);
                break;
            case "ir_array":
            case "ir_tuple":
                for (const e of expr.elements) visit(e);
                break;
            case "ir_access":
                visit(expr.target);
                break;
            case "ir_string_interp":
                if (expr.parts.length > 1) {
                    used.add("__string_concat_cow");
                }
                for (const p of expr.parts) {
                    if (p.coercionBuiltin) used.add(p.coercionBuiltin);
                    visit(p.expr);
                }
                break;
        }
    };
    for (const fn of irModule.functions) {
        for (const e of fn.body) visit(e);
    }
    for (const c of irModule.constants) visit(c.value);
    return used;
}

/**
 * Return true if a TypeExpr recursively references the built-in `Bytes` type.
 */
function typeContainsBytes(type: TypeExpr | undefined): boolean {
    if (!type) return false;
    switch (type.kind) {
        case "basic":
            return type.name === "Bytes";
        case "array":
            return typeContainsBytes(type.element);
        case "option":
            return typeContainsBytes(type.inner);
        case "result":
            return typeContainsBytes(type.ok) || typeContainsBytes(type.err);
        case "tuple":
            return type.elements.some(typeContainsBytes);
        case "fn_type":
            return type.params.some(typeContainsBytes) || typeContainsBytes(type.returnType);
        case "refined":
        case "confidence":
        case "provenance":
        case "fresh":
            return typeContainsBytes(type.base);
        default:
            return false;
    }
}

/**
 * Return true if a module uses `Bytes` anywhere (param, returnType, record field,
 * enum variant field, type alias, const, import signature, IR expression, or `bytes_length` call).
 */
function moduleUsesBytes(
    module: EdictModule,
    irModule: IRModuleType,
    usedBuiltins: ReadonlySet<string>,
): boolean {
    if (usedBuiltins.has("bytes_length")) return true;

    for (const imp of module.imports) {
        if (imp.types) {
            for (const t of Object.values(imp.types)) {
                if (typeContainsBytes(t)) return true;
            }
        }
    }

    for (const def of module.definitions) {
        if (def.kind === "fn") {
            if (def.params.some(p => typeContainsBytes(p.type))) return true;
            if (typeContainsBytes(def.returnType)) return true;
        } else if (def.kind === "record") {
            if (def.fields.some(f => typeContainsBytes(f.type))) return true;
        } else if (def.kind === "enum") {
            if (def.variants.some(v => v.fields.some(f => typeContainsBytes(f.type)))) return true;
        } else if (def.kind === "type") {
            if (typeContainsBytes(def.definition)) return true;
        } else if (def.kind === "const") {
            if (typeContainsBytes(def.type)) return true;
        }
    }

    for (const rec of irModule.records) {
        if (rec.fields.some(f => typeContainsBytes(f.resolvedType))) return true;
    }
    for (const en of irModule.enums) {
        if (en.variants.some(v => v.fields.some(f => typeContainsBytes(f.resolvedType)))) return true;
    }

    const exprUsesBytes = (expr: IRExpr): boolean => {
        if (typeContainsBytes(expr.resolvedType)) return true;
        switch (expr.kind) {
            case "ir_binop":
                return exprUsesBytes(expr.left) || exprUsesBytes(expr.right);
            case "ir_unop":
                return exprUsesBytes(expr.operand);
            case "ir_call":
                return exprUsesBytes(expr.fn) || expr.args.some(exprUsesBytes);
            case "ir_if":
                return exprUsesBytes(expr.condition)
                    || expr.then.some(exprUsesBytes)
                    || expr.else.some(exprUsesBytes);
            case "ir_let":
                return typeContainsBytes(expr.boundType) || exprUsesBytes(expr.value);
            case "ir_block":
                return expr.body.some(exprUsesBytes);
            case "ir_match":
                return exprUsesBytes(expr.target) || expr.arms.some(arm => arm.body.some(exprUsesBytes));
            case "ir_record":
            case "ir_enum_constructor":
                return expr.fields.some(f => exprUsesBytes(f.value));
            case "ir_array":
            case "ir_tuple":
                return expr.elements.some(exprUsesBytes);
            case "ir_access":
                return exprUsesBytes(expr.target);
            case "ir_string_interp":
                return expr.parts.some(p => exprUsesBytes(p.expr));
            default:
                return false;
        }
    };

    for (const fn of irModule.functions) {
        if (fn.params.some(p => typeContainsBytes(p.resolvedType))) return true;
        if (typeContainsBytes(fn.resolvedReturnType)) return true;
        if (fn.body.some(exprUsesBytes)) return true;
    }
    for (const c of irModule.constants) {
        if (typeContainsBytes(c.resolvedType) || exprUsesBytes(c.value)) return true;
    }

    return false;
}

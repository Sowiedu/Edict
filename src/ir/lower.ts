// =============================================================================
// IR Lowering Pass — AST + TypedModuleInfo → IRModule
// =============================================================================
// Transforms a type-checked EdictModule into the mid-level IR.
// Resolves types from TypedModuleInfo, pre-classifies identifiers and calls,
// lifts lambdas to top-level, and pre-computes closure environments.

import type {
    EdictModule,
    FunctionDef,
    Expression,
    RecordDef,
    EnumDef,
    TypeDef,
    ConstDef,
    Import,
} from "../ast/nodes.js";
import type { TypeExpr, FunctionType } from "../ast/types.js";
import type { TypedModuleInfo } from "../checker/check.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtins.js";
import { walkExpression } from "../ast/walk.js";
import { unifyTypeVars, substituteTypeVars, containsTypeVars } from "../checker/unify.js";

import type {
    IRModule,
    IRImport,
    IRFunction,
    IRParam,
    IRClosureVar,
    IRConstant,
    IRRecordDef,
    IREnumDef,
    IRExpr,
    IRCallKind,
    IRIdentScope,
    IRFieldInit,
    IRMatchArm,
    IRStringInterpPart,
} from "./types.js";

// =============================================================================
// Type constants — avoids repeated object allocation
// =============================================================================

const INT_TYPE: TypeExpr = { kind: "basic", name: "Int" };
const FLOAT_TYPE: TypeExpr = { kind: "basic", name: "Float" };
const STRING_TYPE: TypeExpr = { kind: "basic", name: "String" };
const BOOL_TYPE: TypeExpr = { kind: "basic", name: "Bool" };
const UNKNOWN_TYPE: TypeExpr = { kind: "basic", name: "Int" }; // fallback

/** Operators that produce Bool results */
const CMP_OPS = new Set(["==", "!=", "<", ">", "<=", ">=", "and", "or", "implies"]);

// =============================================================================
// Lowering Context — threads state through the recursive walk
// =============================================================================

interface LoweringContext {
    readonly typeInfo: TypedModuleInfo;
    readonly module: EdictModule;

    /** All top-level function names */
    readonly fnNames: Set<string>;
    /** All top-level const names */
    readonly constNames: Set<string>;
    /** All imported names */
    readonly importedNames: Set<string>;
    /** Builtin function names (cached reference) */
    readonly builtinNames: ReadonlyMap<string, { type: FunctionType }>;

    /** Function definitions by name — for looking up return types and param types */
    readonly fnDefs: Map<string, FunctionDef>;
    /** Const definitions by name — for looking up types */
    readonly constDefs: Map<string, ConstDef>;
    /** Import type declarations by name */
    readonly importTypes: Map<string, TypeExpr>;

    /** Record definitions by name */
    readonly recordDefs: Map<string, RecordDef>;
    /** Enum definitions by name */
    readonly enumDefs: Map<string, EnumDef>;
    /** Type alias definitions by name */
    readonly typeDefs: Map<string, TypeDef>;

    /** Lifted lambda functions accumulate here during lowering */
    liftedLambdas: IRFunction[];
    /** Auto-incrementing counter for lambda names */
    lambdaCounter: number;
}

/** Scope tracking for a single function being lowered */
interface FunctionScope {
    /** Parameters of the current function (name → type) */
    readonly params: Map<string, TypeExpr>;
    /** Let-bound locals in the current scope (name → type) */
    readonly locals: Map<string, TypeExpr>;
    /** Free variables captured from enclosing scope (when lowering lambdas) */
    readonly closureFreeVars: Set<string> | undefined;
    /** Resolved types of captured free variables (when lowering lambdas) */
    readonly closureFreeVarTypes?: Map<string, TypeExpr>;
}

// =============================================================================
// Entry Point
// =============================================================================

/**
 * Lower a type-checked Edict module into the mid-level IR.
 *
 * @param module - A validated, resolved, and type-checked Edict module
 * @param typeInfo - The side-table of inferred types from the type checker
 * @returns A fully lowered IRModule ready for codegen
 */
export function lowerModule(module: EdictModule, typeInfo: TypedModuleInfo): IRModule {
    // Build the lowering context
    const fnNames = new Set<string>();
    const constNames = new Set<string>();
    const importedNames = new Set<string>();
    const fnDefs = new Map<string, FunctionDef>();
    const constDefs = new Map<string, ConstDef>();
    const recordDefs = new Map<string, RecordDef>();
    const enumDefs = new Map<string, EnumDef>();
    const typeDefs = new Map<string, TypeDef>();
    const importTypes = new Map<string, TypeExpr>();

    for (const def of module.definitions) {
        switch (def.kind) {
            case "fn":
                fnNames.add(def.name);
                fnDefs.set(def.name, def);
                break;
            case "const":
                constNames.add(def.name);
                constDefs.set(def.name, def);
                break;
            case "record":
                recordDefs.set(def.name, def);
                break;
            case "enum":
                enumDefs.set(def.name, def);
                break;
            case "type":
                typeDefs.set(def.name, def);
                break;
        }
    }

    for (const imp of module.imports) {
        for (const name of imp.names) {
            importedNames.add(name);
            if (imp.types?.[name]) {
                importTypes.set(name, imp.types[name]!);
            }
        }
    }

    const ctx: LoweringContext = {
        typeInfo,
        module,
        fnNames,
        constNames,
        importedNames,
        builtinNames: BUILTIN_FUNCTIONS,
        fnDefs,
        constDefs,
        importTypes,
        recordDefs,
        enumDefs,
        typeDefs,
        liftedLambdas: [],
        lambdaCounter: 0,
    };

    // Lower imports
    const imports = lowerImports(module.imports, importTypes);

    // Lower functions
    const functions: IRFunction[] = [];
    for (const def of module.definitions) {
        if (def.kind === "fn") {
            functions.push(lowerFunction(def, ctx));
        }
    }

    // Lower constants
    const constants: IRConstant[] = [];
    for (const def of module.definitions) {
        if (def.kind === "const") {
            constants.push(lowerConstant(def, ctx));
        }
    }

    // Lower record and enum definitions
    const records = lowerRecordDefs(module, ctx);
    const enums = lowerEnumDefs(module, ctx);

    // Append lifted lambdas to the functions list
    functions.push(...ctx.liftedLambdas);

    return {
        name: module.name,
        sourceId: module.id,
        imports,
        functions,
        records,
        enums,
        constants,
    };
}

// =============================================================================
// Import Lowering
// =============================================================================

function lowerImports(
    imports: Import[],
    importTypes: Map<string, TypeExpr>,
): IRImport[] {
    const result: IRImport[] = [];
    for (const imp of imports) {
        for (const name of imp.names) {
            // Skip builtins — they're handled separately by codegen
            if (BUILTIN_FUNCTIONS.has(name)) continue;

            const declaredType = importTypes.get(name);
            if (declaredType && declaredType.kind === "fn_type") {
                result.push({
                    module: imp.module,
                    name,
                    paramTypes: declaredType.params,
                    returnType: declaredType.returnType,
                    effects: declaredType.effects.filter(
                        e => typeof e === "string"
                    ) as import("../ast/nodes.js").ConcreteEffect[],
                });
            } else {
                // Untyped import — use unknown signature
                result.push({
                    module: imp.module,
                    name,
                    paramTypes: [],
                    returnType: UNKNOWN_TYPE,
                    effects: [],
                });
            }
        }
    }
    return result;
}

// =============================================================================
// Function Lowering
// =============================================================================

function lowerFunction(fn: FunctionDef, ctx: LoweringContext): IRFunction {
    const params = new Map<string, TypeExpr>();
    const irParams: IRParam[] = [];

    for (const p of fn.params) {
        const rawType = ctx.typeInfo.inferredLambdaParamTypes.get(p.id) ?? p.type ?? UNKNOWN_TYPE;
        const resolvedType = resolveTypeAlias(rawType, ctx);
        params.set(p.name, resolvedType);
        irParams.push({
            sourceId: p.id,
            name: p.name,
            resolvedType,
        });
    }

    const scope: FunctionScope = {
        params,
        locals: new Map(),
        closureFreeVars: undefined,
    };

    const body = lowerExprList(fn.body, ctx, scope);

    const rawReturnType = fn.returnType
        ?? ctx.typeInfo.inferredReturnTypes.get(fn.id)
        ?? (body.length > 0 ? body[body.length - 1]!.resolvedType : undefined)
        ?? resolveExprListType(fn.body, ctx, scope)
        ?? UNKNOWN_TYPE;
    const resolvedReturnType = resolveTypeAlias(rawReturnType, ctx);

    return {
        sourceId: fn.id,
        name: fn.name,
        params: irParams,
        resolvedReturnType,
        effects: [...fn.effects],
        contracts: [...fn.contracts],
        body,
        closureEnv: [],
        isLambda: false,
        ...(fn.export !== undefined ? { export: fn.export } : {}),
    };
}

// =============================================================================
// Constant Lowering
// =============================================================================

function lowerConstant(def: ConstDef, ctx: LoweringContext): IRConstant {
    const scope: FunctionScope = {
        params: new Map(),
        locals: new Map(),
        closureFreeVars: undefined,
    };

    return {
        sourceId: def.id,
        name: def.name,
        resolvedType: resolveTypeAlias(def.type, ctx),
        value: lowerExpr(def.value, ctx, scope),
    };
}

// =============================================================================
// Record & Enum Definition Lowering
// =============================================================================

function lowerRecordDefs(
    module: EdictModule,
    ctx: LoweringContext,
): IRRecordDef[] {
    const result: IRRecordDef[] = [];
    for (const def of module.definitions) {
        if (def.kind === "record") {
            result.push({
                name: def.name,
                fields: def.fields.map(f => ({
                    name: f.name,
                    resolvedType: resolveTypeAlias(f.type, ctx),
                    hasDefault: !!f.defaultValue,
                })),
            });
        }
    }
    return result;
}

function lowerEnumDefs(
    module: EdictModule,
    ctx: LoweringContext,
): IREnumDef[] {
    const result: IREnumDef[] = [];
    for (const def of module.definitions) {
        if (def.kind === "enum") {
            result.push({
                name: def.name,
                variants: def.variants.map((v, tag) => ({
                    name: v.name,
                    tag,
                    fields: v.fields.map(f => ({
                        name: f.name,
                        resolvedType: resolveTypeAlias(f.type, ctx),
                        hasDefault: !!f.defaultValue,
                    })),
                })),
            });
        }
    }
    return result;
}

// =============================================================================
// Expression Lowering
// =============================================================================

function lowerExprList(
    exprs: Expression[],
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr[] {
    const result: IRExpr[] = [];
    for (const expr of exprs) {
        const lowered = lowerExpr(expr, ctx, scope);
        if (lowered) {
            result.push(lowered);
            // Track let bindings in scope using the already-resolved IRLet boundType
            if (lowered.kind === "ir_let") {
                scope.locals.set(lowered.name, lowered.boundType);
            }
        }
    }
    return result;
}

function lowerExpr(
    expr: Expression,
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    switch (expr.kind) {
        case "literal":
            return lowerLiteral(expr, ctx);

        case "ident":
            return lowerIdent(expr, ctx, scope);

        case "binop":
            return lowerBinop(expr, ctx, scope);

        case "unop":
            return lowerUnop(expr, ctx, scope);

        case "call":
            return lowerCall(expr, ctx, scope);

        case "if":
            return lowerIf(expr, ctx, scope);

        case "let":
            return lowerLet(expr, ctx, scope);

        case "block":
            return lowerBlock(expr, ctx, scope);

        case "match":
            return lowerMatch(expr, ctx, scope);

        case "array":
            return lowerArray(expr, ctx, scope);

        case "tuple_expr":
            return lowerTuple(expr, ctx, scope);

        case "record_expr":
            return lowerRecordExpr(expr, ctx, scope);

        case "enum_constructor":
            return lowerEnumConstructor(expr, ctx, scope);

        case "access":
            return lowerAccess(expr, ctx, scope);

        case "lambda":
            return lowerLambda(expr, ctx, scope);

        case "string_interp":
            return lowerStringInterp(expr, ctx, scope);

        // Contract-only expressions and tool_call — not compiled to WASM
        case "forall":
        case "exists":
        case "tool_call":
            // Return a placeholder literal (these should not appear in runtime bodies)
            return {
                kind: "ir_literal",
                sourceId: expr.id,
                resolvedType: INT_TYPE,
                value: 0,
            };
    }
}

// =============================================================================
// Individual Expression Lowering
// =============================================================================

function lowerLiteral(
    expr: Expression & { kind: "literal" },
    ctx: LoweringContext,
): IRExpr {
    let resolvedType: TypeExpr;
    if (expr.type) {
        resolvedType = resolveTypeAlias(expr.type, ctx);
    } else if (ctx.typeInfo?.inferredLiteralTypes?.has(expr.id)) {
        resolvedType = resolveTypeAlias(ctx.typeInfo.inferredLiteralTypes.get(expr.id)!, ctx);
    } else if (typeof expr.value === "boolean") {
        resolvedType = BOOL_TYPE;
    } else if (typeof expr.value === "string") {
        resolvedType = STRING_TYPE;
    } else if (typeof expr.value === "number") {
        resolvedType = Number.isInteger(expr.value) ? INT_TYPE : FLOAT_TYPE;
    } else {
        resolvedType = UNKNOWN_TYPE;
    }

    return {
        kind: "ir_literal",
        sourceId: expr.id,
        resolvedType,
        value: expr.value,
    };
}

function lowerIdent(
    expr: Expression & { kind: "ident" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const name = expr.name;
    const resolvedType = resolveIdentType(name, ctx, scope);
    const identScope = classifyIdentScope(name, ctx, scope);

    return {
        kind: "ir_ident",
        sourceId: expr.id,
        resolvedType,
        name,
        scope: identScope,
    };
}

function lowerBinop(
    expr: Expression & { kind: "binop" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const left = lowerExpr(expr.left, ctx, scope);
    const right = lowerExpr(expr.right, ctx, scope);

    const cmpResult = CMP_OPS.has(expr.op);
    const resolvedType: TypeExpr = cmpResult ? BOOL_TYPE : left.resolvedType;

    // resolvedOperandType is the type of the operands before the operation
    const resolvedOperandType = left.resolvedType;

    return {
        kind: "ir_binop",
        sourceId: expr.id,
        resolvedType,
        op: expr.op,
        left,
        right,
        resolvedOperandType,
    };
}

function lowerUnop(
    expr: Expression & { kind: "unop" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const operand = lowerExpr(expr.operand, ctx, scope);
    const resolvedType = expr.op === "not" ? BOOL_TYPE : operand.resolvedType;

    return {
        kind: "ir_unop",
        sourceId: expr.id,
        resolvedType,
        op: expr.op,
        operand,
    };
}

function lowerCall(
    expr: Expression & { kind: "call" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const fn = lowerExpr(expr.fn, ctx, scope);
    const args = expr.args.map(a => lowerExpr(a, ctx, scope));

    // Classify the call
    const callKind = classifyCallKind(expr, ctx, scope);

    // Resolve return type (unifying polymorphic builtin signatures with lowered args)
    const resolvedType = resolveCallReturnType(expr, ctx, scope, args);

    // Find string param indices
    const stringParamIndices = findStringParamIndices(expr, ctx, scope);

    // Arg coercions from print/println/toString auto-coercion
    const argCoercions: Record<number, string> = {};
    for (let i = 0; i < expr.args.length; i++) {
        const coercion = ctx.typeInfo.callArgCoercions?.get(expr.args[i]!.id);
        if (coercion) argCoercions[i] = coercion;
    }

    return {
        kind: "ir_call",
        sourceId: expr.id,
        resolvedType,
        fn,
        args,
        callKind,
        stringParamIndices,
        argCoercions,
    };
}

function lowerIf(
    expr: Expression & { kind: "if" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const condition = lowerExpr(expr.condition, ctx, scope);

    // Create child scopes for then/else branches
    const thenScope = childScope(scope);
    const thenBody = lowerExprList(expr.then, ctx, thenScope);

    const elseBody = expr.else
        ? lowerExprList(expr.else, ctx, childScope(scope))
        : [];

    // Resolve the type of the if expression from the lowered then-branch
    let resolvedType: TypeExpr = UNKNOWN_TYPE;
    if (thenBody.length > 0) {
        const thenType = thenBody[thenBody.length - 1]!.resolvedType;
        resolvedType = expr.else ? thenType : { kind: "option", inner: thenType };
    }

    return {
        kind: "ir_if",
        sourceId: expr.id,
        resolvedType,
        condition,
        then: thenBody,
        else: elseBody,
    };
}

function lowerLet(
    expr: Expression & { kind: "let" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    let value = lowerExpr(expr.value, ctx, scope);

    const rawBoundType = expr.type
        ?? ctx.typeInfo.inferredLetTypes.get(expr.id)
        ?? value.resolvedType;
    const boundType = resolveTypeAlias(rawBoundType, ctx);

    // Propagate expected array element type onto empty array literals (`let xs: Array<Float> = []`)
    if (
        value.kind === "ir_array"
        && value.elements.length === 0
        && unwrapRuntimeType(boundType, ctx).kind === "array"
    ) {
        value = { ...value, resolvedType: boundType };
    }

    return {
        kind: "ir_let",
        sourceId: expr.id,
        resolvedType: boundType,
        name: expr.name,
        boundType,
        value,
    };
}

function lowerBlock(
    expr: Expression & { kind: "block" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const blockScope = childScope(scope);
    const body = lowerExprList(expr.body, ctx, blockScope);

    const resolvedType = body.length > 0
        ? body[body.length - 1]!.resolvedType
        : UNKNOWN_TYPE;

    return {
        kind: "ir_block",
        sourceId: expr.id,
        resolvedType,
        body,
    };
}

function lowerMatch(
    expr: Expression & { kind: "match" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const target = lowerExpr(expr.target, ctx, scope);

    // Resolve target type name for codegen layout lookup
    const targetTypeName = resolveTypeName(target.resolvedType, ctx);

    const arms: IRMatchArm[] = expr.arms.map(arm => {
        const armScope = childScope(scope);
        // Bind pattern variables in the arm scope
        bindPatternVars(arm.pattern, target.resolvedType, armScope, ctx);
        const body = lowerExprList(arm.body, ctx, armScope);
        return {
            sourceId: arm.id,
            pattern: arm.pattern,
            body,
        };
    });

    // Result type is the type of the first arm's body
    const resolvedType = arms.length > 0 && arms[0]!.body.length > 0
        ? arms[0]!.body[arms[0]!.body.length - 1]!.resolvedType
        : UNKNOWN_TYPE;

    return {
        kind: "ir_match",
        sourceId: expr.id,
        resolvedType,
        target,
        arms,
        targetTypeName,
    };
}

function lowerArray(
    expr: Expression & { kind: "array" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const elements = expr.elements.map(e => lowerExpr(e, ctx, scope));

    let elementType: TypeExpr = elements.length > 0
        ? elements[0]!.resolvedType
        : UNKNOWN_TYPE;
    // If the first element is an Int literal in a mixed Float array (e.g. [0, 1.5]), prefer Float
    if (
        elements.length > 1
        && elementType.kind === "basic"
        && elementType.name === "Int"
        && elements.some(e => e.resolvedType.kind === "basic" && e.resolvedType.name === "Float")
    ) {
        elementType = FLOAT_TYPE;
    }

    return {
        kind: "ir_array",
        sourceId: expr.id,
        resolvedType: { kind: "array", element: elementType },
        elements,
    };
}

function lowerTuple(
    expr: Expression & { kind: "tuple_expr" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const elements = expr.elements.map(e => lowerExpr(e, ctx, scope));

    return {
        kind: "ir_tuple",
        sourceId: expr.id,
        resolvedType: { kind: "tuple", elements: elements.map(e => e.resolvedType) },
        elements,
    };
}

function lowerRecordExpr(
    expr: Expression & { kind: "record_expr" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const recordDef = ctx.recordDefs.get(expr.name);

    // Lower fields — order by definition order if possible
    const fields: IRFieldInit[] = [];
    if (recordDef) {
        // Build lookup map for O(1) field resolution (instead of O(n) .find per field)
        const initMap = new Map(expr.fields.map(f => [f.name, f]));
        // Emit fields in definition order, matching record layout
        for (const fieldDef of recordDef.fields) {
            const init = initMap.get(fieldDef.name);
            if (init) {
                const value = lowerExpr(init.value, ctx, scope);
                fields.push({
                    name: fieldDef.name,
                    value,
                    resolvedType: fieldDef.type,
                });
            } else if (fieldDef.defaultValue) {
                let value = lowerExpr(fieldDef.defaultValue, ctx, scope);
                const unwrappedFieldType = unwrapRuntimeType(fieldDef.type, ctx);
                if (
                    unwrappedFieldType.kind === "basic"
                    && unwrappedFieldType.name === "Float"
                    && fieldDef.defaultValue.kind === "literal"
                    && !fieldDef.defaultValue.type
                    && typeof fieldDef.defaultValue.value === "number"
                    && value.kind === "ir_literal"
                ) {
                    value = { ...value, resolvedType: FLOAT_TYPE };
                }
                fields.push({
                    name: fieldDef.name,
                    value,
                    resolvedType: fieldDef.type,
                });
            }
        }
    } else {
        // No definition found — lower fields as-is
        for (const init of expr.fields) {
            const value = lowerExpr(init.value, ctx, scope);
            fields.push({
                name: init.name,
                value,
                resolvedType: value.resolvedType,
            });
        }
    }

    return {
        kind: "ir_record",
        sourceId: expr.id,
        resolvedType: { kind: "named", name: expr.name },
        name: expr.name,
        fields,
    };
}

function lowerEnumConstructor(
    expr: Expression & { kind: "enum_constructor" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const enumDef = ctx.enumDefs.get(expr.enumName);
    let tag = 0;

    if (enumDef) {
        const variantIdx = enumDef.variants.findIndex(v => v.name === expr.variant);
        if (variantIdx >= 0) tag = variantIdx;
    }

    // Resolve field types from the variant definition
    const variant = enumDef?.variants.find(v => v.name === expr.variant);

    const fields: IRFieldInit[] = expr.fields.map((init, i) => {
        const value = lowerExpr(init.value, ctx, scope);
        const fieldDef = variant?.fields.find(f => f.name === init.name) ?? variant?.fields[i];
        return {
            name: init.name,
            value,
            resolvedType: fieldDef?.type ?? value.resolvedType,
        };
    });

    return {
        kind: "ir_enum_constructor",
        sourceId: expr.id,
        resolvedType: { kind: "named", name: expr.enumName },
        enumName: expr.enumName,
        variant: expr.variant,
        tag,
        fields,
    };
}

function lowerAccess(
    expr: Expression & { kind: "access" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const target = lowerExpr(expr.target, ctx, scope);
    const targetTypeName = resolveTypeName(target.resolvedType, ctx);

    // Resolve the type of the field being accessed
    const resolvedType = resolveAccessType(expr.field, target.resolvedType, ctx);

    return {
        kind: "ir_access",
        sourceId: expr.id,
        resolvedType,
        target,
        field: expr.field,
        targetTypeName,
    };
}

function lowerLambda(
    expr: Expression & { kind: "lambda" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const lambdaName = `__lambda_${ctx.lambdaCounter++}`;

    // Build parameter map
    const lambdaParams = new Map<string, TypeExpr>();
    const irParams: IRParam[] = [];
    for (const p of expr.params) {
        const rawType = ctx.typeInfo.inferredLambdaParamTypes.get(p.id)
            ?? p.type
            ?? UNKNOWN_TYPE;
        const resolvedType = resolveTypeAlias(rawType, ctx);
        lambdaParams.set(p.name, resolvedType);
        irParams.push({
            sourceId: p.id,
            name: p.name,
            resolvedType,
        });
    }

    // Collect free variables (preserving outer locals/params even when shadowing builtins/functions)
    const freeVarNames = collectFreeVars(expr.body, lambdaParams, ctx, scope);

    // Build closure environment
    const closureEnv: IRClosureVar[] = [];
    const captures: IRClosureVar[] = [];
    const closureFreeVarTypes = new Map<string, TypeExpr>();
    for (const name of freeVarNames) {
        const resolvedType = resolveIdentType(name, ctx, scope);
        closureEnv.push({ name, resolvedType });
        captures.push({ name, resolvedType });
        closureFreeVarTypes.set(name, resolvedType);
    }

    // Create a new scope for the lambda body
    const lambdaScope: FunctionScope = {
        params: lambdaParams,
        locals: new Map(),
        closureFreeVars: freeVarNames,
        closureFreeVarTypes,
    };

    const body = lowerExprList(expr.body, ctx, lambdaScope);

    // Infer return type from body
    const resolvedReturnType = body.length > 0
        ? body[body.length - 1]!.resolvedType
        : UNKNOWN_TYPE;

    // Build the fn_type for the lambda
    const fnType: TypeExpr = {
        kind: "fn_type",
        params: irParams.map(p => p.resolvedType),
        effects: ["pure"], // lambdas default to pure; effect checker resolves actual effects
        returnType: resolvedReturnType,
    };

    // Lift the lambda to a top-level function
    const lifted: IRFunction = {
        sourceId: expr.id,
        name: lambdaName,
        params: irParams,
        resolvedReturnType,
        effects: ["pure"],
        contracts: [],
        body,
        closureEnv,
        isLambda: true,
    };
    ctx.liftedLambdas.push(lifted);

    // Return a lambda reference in the expression tree
    return {
        kind: "ir_lambda_ref",
        sourceId: expr.id,
        resolvedType: fnType,
        liftedName: lambdaName,
        captures,
    };
}

function lowerStringInterp(
    expr: Expression & { kind: "string_interp" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRExpr {
    const parts: IRStringInterpPart[] = expr.parts.map(part => {
        const lowered = lowerExpr(part, ctx, scope);
        // Look up coercion from typeInfo
        const coercionBuiltin = ctx.typeInfo.stringInterpCoercions.get(part.id);
        return {
            expr: lowered,
            coercionBuiltin,
        };
    });

    return {
        kind: "ir_string_interp",
        sourceId: expr.id,
        resolvedType: STRING_TYPE,
        parts,
    };
}

// =============================================================================
// Type Resolution Helpers — read from existing sources of truth
// =============================================================================

/** Resolve the type of an identifier from the scope/context. */
function resolveIdentType(
    name: string,
    ctx: LoweringContext,
    scope: FunctionScope,
): TypeExpr {
    // 1. Local let-bindings (most recent scope first)
    const localType = scope.locals.get(name);
    if (localType) return localType;

    // 2. Function parameters
    const paramType = scope.params.get(name);
    if (paramType) return paramType;

    // 3. Captured closure free variables
    const closureType = scope.closureFreeVarTypes?.get(name);
    if (closureType) return closureType;

    // 4. Module-level constants
    const constDef = ctx.constDefs.get(name);
    if (constDef) return constDef.type;

    // 5. Top-level functions (as fn_type; shadows builtins of the same name)
    const fnDef = ctx.fnDefs.get(name);
    if (fnDef) {
        return {
            kind: "fn_type",
            params: fnDef.params.map(p => p.type ?? UNKNOWN_TYPE),
            effects: [...fnDef.effects],
            returnType: fnDef.returnType
                ?? ctx.typeInfo.inferredReturnTypes.get(fnDef.id)
                ?? UNKNOWN_TYPE,
        };
    }

    // 6. Imported names (shadows builtins of the same name)
    const importType = ctx.importTypes.get(name);
    if (importType) return importType;

    // 7. Builtin functions
    const builtin = ctx.builtinNames.get(name);
    if (builtin) return builtin.type;

    return UNKNOWN_TYPE;
}

/** Resolve the type of an arbitrary expression. */
function resolveExprType(
    expr: Expression,
    ctx: LoweringContext,
    scope: FunctionScope,
): TypeExpr {
    switch (expr.kind) {
        case "literal": {
            if (expr.type) return resolveTypeAlias(expr.type, ctx);
            const inferred = ctx.typeInfo?.inferredLiteralTypes?.get(expr.id);
            if (inferred) return resolveTypeAlias(inferred, ctx);
            if (typeof expr.value === "boolean") return BOOL_TYPE;
            if (typeof expr.value === "string") return STRING_TYPE;
            if (typeof expr.value === "number") {
                return Number.isInteger(expr.value) ? INT_TYPE : FLOAT_TYPE;
            }
            return UNKNOWN_TYPE;
        }
        case "ident":
            return resolveIdentType(expr.name, ctx, scope);
        case "binop": {
            const cmpOps = new Set(["==", "!=", "<", ">", "<=", ">=", "and", "or", "implies"]);
            if (cmpOps.has(expr.op)) return BOOL_TYPE;
            return resolveExprType(expr.left, ctx, scope);
        }
        case "unop":
            return expr.op === "not" ? BOOL_TYPE : resolveExprType(expr.operand, ctx, scope);
        case "call":
            return resolveCallReturnType(expr, ctx, scope);
        case "if": {
            if (expr.then.length > 0) {
                const thenType = resolveExprType(expr.then[expr.then.length - 1]!, ctx, scope);
                if (expr.else) return thenType;
                return { kind: "option", inner: thenType };
            }
            return UNKNOWN_TYPE;
        }
        case "let":
            return expr.type ?? ctx.typeInfo.inferredLetTypes.get(expr.id) ?? resolveExprType(expr.value, ctx, scope);
        case "block":
            return expr.body.length > 0
                ? resolveExprType(expr.body[expr.body.length - 1]!, ctx, scope)
                : UNKNOWN_TYPE;
        case "match":
            if (expr.arms.length > 0 && expr.arms[0]!.body.length > 0) {
                return resolveExprType(expr.arms[0]!.body[expr.arms[0]!.body.length - 1]!, ctx, scope);
            }
            return UNKNOWN_TYPE;
        case "array": {
            const elemType = expr.elements.length > 0
                ? resolveExprType(expr.elements[0]!, ctx, scope)
                : UNKNOWN_TYPE;
            return { kind: "array", element: elemType };
        }
        case "tuple_expr":
            return { kind: "tuple", elements: expr.elements.map(e => resolveExprType(e, ctx, scope)) };
        case "record_expr":
            return { kind: "named", name: expr.name };
        case "enum_constructor":
            return { kind: "named", name: expr.enumName };
        case "access":
            return resolveAccessType(expr.field, resolveExprType(expr.target, ctx, scope), ctx);
        case "lambda": {
            const paramTypes = expr.params.map(p =>
                ctx.typeInfo.inferredLambdaParamTypes.get(p.id) ?? p.type ?? UNKNOWN_TYPE
            );
            return {
                kind: "fn_type",
                params: paramTypes,
                effects: ["pure"],
                returnType: expr.body.length > 0
                    ? resolveExprType(expr.body[expr.body.length - 1]!, ctx, scope)
                    : UNKNOWN_TYPE,
            };
        }
        case "string_interp":
            return STRING_TYPE;
        default:
            return UNKNOWN_TYPE;
    }
}

/** Resolve the type of the last expression in a list. */
function resolveExprListType(
    exprs: Expression[],
    ctx: LoweringContext,
    scope: FunctionScope,
): TypeExpr {
    if (exprs.length === 0) return UNKNOWN_TYPE;
    return resolveExprType(exprs[exprs.length - 1]!, ctx, scope);
}

/** Unwrap module `type` aliases (leaving record/enum named types intact). */
function resolveTypeAlias(
    type: TypeExpr,
    ctx: LoweringContext,
    seen: Set<string> = new Set(),
): TypeExpr {
    if (type.kind === "named") {
        const alias = ctx.typeDefs.get(type.name);
        if (alias && !seen.has(type.name)) {
            const next = new Set(seen);
            next.add(type.name);
            return resolveTypeAlias(alias.definition, ctx, next);
        }
    }
    if (type.kind === "array") {
        const elem = resolveTypeAlias(type.element, ctx, seen);
        return elem === type.element ? type : { kind: "array", element: elem };
    }
    if (type.kind === "option") {
        const inner = resolveTypeAlias(type.inner, ctx, seen);
        return inner === type.inner ? type : { kind: "option", inner };
    }
    if (type.kind === "result") {
        const ok = resolveTypeAlias(type.ok, ctx, seen);
        const err = resolveTypeAlias(type.err, ctx, seen);
        return (ok === type.ok && err === type.err) ? type : { kind: "result", ok, err };
    }
    if (type.kind === "tuple") {
        const elements = type.elements.map(e => resolveTypeAlias(e, ctx, seen));
        return elements.every((e, i) => e === type.elements[i]) ? type : { kind: "tuple", elements };
    }
    return type;
}

/** Unwrap zero-cost type wrappers (`refined`, `confidence`, `provenance`, `fresh`) and type aliases. */
function unwrapRuntimeType(
    type: TypeExpr,
    ctx: LoweringContext,
    seen: Set<string> = new Set(),
): TypeExpr {
    let cur = type;
    while (true) {
        if (
            cur.kind === "refined"
            || cur.kind === "confidence"
            || cur.kind === "provenance"
            || cur.kind === "fresh"
        ) {
            cur = cur.base;
            continue;
        }
        if (cur.kind === "named") {
            const alias = ctx.typeDefs.get(cur.name);
            if (alias && !seen.has(cur.name)) {
                seen = new Set(seen);
                seen.add(cur.name);
                cur = alias.definition;
                continue;
            }
        }
        return cur;
    }
}

/** Resolve the return type of a call expression. */
function resolveCallReturnType(
    expr: Expression & { kind: "call" },
    ctx: LoweringContext,
    scope: FunctionScope,
    loweredArgs?: IRExpr[],
): TypeExpr {
    if (expr.fn.kind === "ident") {
        const name = expr.fn.name;

        // 1. Local variable, parameter, or captured closure (highest precedence)
        if (scope.closureFreeVars?.has(name) || scope.locals.has(name) || scope.params.has(name)) {
            const identType = unwrapRuntimeType(resolveIdentType(name, ctx, scope), ctx);
            if (identType.kind === "fn_type") {
                return resolveTypeAlias(identType.returnType, ctx);
            }
        }

        // 2. User-defined top-level function (shadows builtins of the same name)
        const fnDef = ctx.fnDefs.get(name);
        if (fnDef) {
            const ret = fnDef.returnType
                ?? ctx.typeInfo.inferredReturnTypes.get(fnDef.id)
                ?? UNKNOWN_TYPE;
            return resolveTypeAlias(ret, ctx);
        }

        // 3. Imported function (shadows builtins of the same name)
        const importType = ctx.importTypes.get(name);
        if (importType && importType.kind === "fn_type") {
            return resolveTypeAlias(importType.returnType, ctx);
        }

        // 4. Builtin: unify type variables (e.g. Array<T> -> T) with concrete argument types
        const builtin = ctx.builtinNames.get(name);
        if (builtin) {
            const retType = builtin.type.returnType;
            if (containsTypeVars(retType)) {
                const rawArgTypes = loweredArgs
                    ? loweredArgs.map(a => unwrapRuntimeType(a.resolvedType, ctx))
                    : expr.args.map(a => unwrapRuntimeType(resolveExprType(a, ctx, scope), ctx));

                // Prefer non-empty-array arguments first during unification so an empty
                // array literal (`[]` defaulting to Int) does not shadow a concrete element
                // type from another argument (e.g. `array_push([], 3.14)`).
                const primaryParams: TypeExpr[] = [];
                const primaryArgs: TypeExpr[] = [];
                const fallbackParams: TypeExpr[] = [];
                const fallbackArgs: TypeExpr[] = [];
                const count = Math.min(builtin.type.params.length, rawArgTypes.length);
                for (let i = 0; i < count; i++) {
                    const astArg = expr.args[i];
                    const isEmptyArrayLit = astArg?.kind === "array" && astArg.elements.length === 0;
                    if (isEmptyArrayLit) {
                        fallbackParams.push(builtin.type.params[i]!);
                        fallbackArgs.push(rawArgTypes[i]!);
                    } else {
                        primaryParams.push(builtin.type.params[i]!);
                        primaryArgs.push(rawArgTypes[i]!);
                    }
                }
                const bindings = unifyTypeVars(
                    [...primaryParams, ...fallbackParams],
                    [...primaryArgs, ...fallbackArgs],
                );
                if (bindings.size > 0) {
                    return resolveTypeAlias(substituteTypeVars(retType, bindings), ctx);
                }
            }
            return retType;
        }
    }

    return UNKNOWN_TYPE;
}

/** Resolve the type of a field access. */
function resolveAccessType(
    field: string,
    targetType: TypeExpr,
    ctx: LoweringContext,
): TypeExpr {
    const unwrapped = unwrapRuntimeType(targetType, ctx);

    // Named type → look up record definition
    if (unwrapped.kind === "named") {
        const recordDef = ctx.recordDefs.get(unwrapped.name);
        if (recordDef) {
            const fieldDef = recordDef.fields.find(f => f.name === field);
            if (fieldDef) return resolveTypeAlias(fieldDef.type, ctx);
        }
    }

    // Tuple → look up by index
    if (unwrapped.kind === "tuple") {
        const idx = parseInt(field, 10);
        if (!isNaN(idx) && idx >= 0 && idx < unwrapped.elements.length) {
            return resolveTypeAlias(unwrapped.elements[idx]!, ctx);
        }
    }

    return UNKNOWN_TYPE;
}

/** Map a TypeExpr to a type name string (for layout lookup in codegen). */
function resolveTypeName(type: TypeExpr, ctx?: LoweringContext): string | undefined {
    const unwrapped = ctx ? unwrapRuntimeType(type, ctx) : type;
    switch (unwrapped.kind) {
        case "named": return unwrapped.name;
        case "option": return "Option";
        case "result": return "Result";
        case "tuple": return "__tuple";
        case "refined":
        case "confidence":
        case "provenance":
        case "fresh":
            return resolveTypeName(unwrapped.base, ctx);
        default: return undefined;
    }
}

// =============================================================================
// Identifier Scope Classification
// =============================================================================

function classifyIdentScope(
    name: string,
    ctx: LoweringContext,
    scope: FunctionScope,
): IRIdentScope {
    // Check if it's a local (let-bound) or parameter (shadows closure captures)
    if (scope.locals.has(name) || scope.params.has(name)) return "local";

    // Check if it's a closure capture
    if (scope.closureFreeVars?.has(name)) return "closure";

    // Check if it's a module-level constant
    if (ctx.constNames.has(name)) return "global";

    // Check if it's a function reference
    if (ctx.fnNames.has(name)) return "function";

    // Builtins and imports are treated as function scope
    if (ctx.importedNames.has(name)) return "function";
    if (ctx.builtinNames.has(name)) return "function";

    return "local"; // fallback
}

// =============================================================================
// Call Kind Classification
// =============================================================================

function classifyCallKind(
    expr: Expression & { kind: "call" },
    ctx: LoweringContext,
    scope: FunctionScope,
): IRCallKind {
    if (expr.fn.kind !== "ident") return "indirect";

    const name = expr.fn.name;

    // 1. Local variable, parameter, or captured closure: indirect call (highest precedence)
    if (scope.closureFreeVars?.has(name) || scope.locals.has(name) || scope.params.has(name)) {
        return "indirect";
    }

    // 2. Known top-level user function or module import: direct call (shadows builtins)
    if (ctx.fnNames.has(name) || ctx.importedNames.has(name)) return "direct";

    // 3. Builtin function
    if (ctx.builtinNames.has(name)) return "builtin";

    return "direct"; // fallback for unrecognized names
}

// =============================================================================
// String Param Index Detection
// =============================================================================

function findStringParamIndices(
    expr: Expression & { kind: "call" },
    ctx: LoweringContext,
    scope: FunctionScope,
): number[] {
    if (expr.fn.kind !== "ident") return [];

    const name = expr.fn.name;
    const indices: number[] = [];

    // Resolve param types matching lexical precedence: local/param/closure -> fnDef -> import -> builtin
    let paramTypes: TypeExpr[] | undefined;

    if (scope.closureFreeVars?.has(name) || scope.locals.has(name) || scope.params.has(name)) {
        const identType = unwrapRuntimeType(resolveIdentType(name, ctx, scope), ctx);
        if (identType.kind === "fn_type") {
            paramTypes = identType.params;
        }
    } else if (ctx.fnDefs.has(name)) {
        const fnDef = ctx.fnDefs.get(name)!;
        paramTypes = fnDef.params.map(p => p.type ?? UNKNOWN_TYPE);
    } else if (ctx.importTypes.has(name)) {
        const importType = ctx.importTypes.get(name)!;
        if (importType.kind === "fn_type") {
            paramTypes = importType.params;
        }
    } else {
        const builtin = ctx.builtinNames.get(name);
        if (builtin) {
            paramTypes = builtin.type.params;
        }
    }

    if (paramTypes) {
        for (let i = 0; i < paramTypes.length; i++) {
            if (isStringType(paramTypes[i]!)) {
                indices.push(i);
            }
        }
    }

    return indices;
}

function isStringType(type: TypeExpr): boolean {
    return type.kind === "basic" && type.name === "String";
}

// =============================================================================
// Free Variable Collection (for lambda closures)
// =============================================================================

/**
 * Collect free variables in a lambda body — names not bound as params,
 * not locally defined, and either bound in the enclosing lexical scope or not
 * global/function/builtin.
 */
function collectFreeVars(
    body: Expression[],
    params: Map<string, TypeExpr>,
    ctx: LoweringContext,
    enclosingScope?: FunctionScope,
): Set<string> {
    const free = new Set<string>();
    const locallyDefined = new Set<string>();

    const isOuterLocal = (name: string): boolean => Boolean(
        enclosingScope
        && (
            enclosingScope.locals.has(name)
            || enclosingScope.params.has(name)
            || enclosingScope.closureFreeVars?.has(name)
        ),
    );

    const isGlobalBinding = (name: string): boolean =>
        !isOuterLocal(name) && (
            ctx.constNames.has(name)
            || ctx.fnNames.has(name)
            || ctx.builtinNames.has(name)
            || ctx.importedNames.has(name)
        );

    for (const expr of body) {
        walkExpression(expr, {
            enter(node) {
                if (node.kind === "ident") {
                    const name = node.name;
                    if (
                        !params.has(name) &&
                        !locallyDefined.has(name) &&
                        !isGlobalBinding(name) &&
                        !free.has(name)
                    ) {
                        free.add(name);
                    }
                } else if (node.kind === "let") {
                    locallyDefined.add(node.name);
                } else if (node.kind === "lambda") {
                    // Recurse into nested lambda with its own param set
                    const innerParams = new Map<string, TypeExpr>();
                    for (const p of node.params) {
                        innerParams.set(p.name, p.type ?? UNKNOWN_TYPE);
                    }
                    const innerFree = collectFreeVars(node.body, innerParams, ctx, enclosingScope);
                    for (const name of innerFree) {
                        if (
                            !params.has(name) &&
                            !locallyDefined.has(name) &&
                            !isGlobalBinding(name)
                        ) {
                            free.add(name);
                        }
                    }
                    return false; // Don't recurse into lambda body — inner call handled it
                }
            },
        });
    }

    return free;
}

// =============================================================================
// Pattern Variable Binding
// =============================================================================

/**
 * Bind pattern variables into the arm scope for match expressions.
 */
function bindPatternVars(
    pattern: import("../ast/nodes.js").Pattern,
    targetType: TypeExpr,
    scope: FunctionScope,
    ctx: LoweringContext,
): void {
    const unwrapped = unwrapRuntimeType(targetType, ctx);
    switch (pattern.kind) {
        case "binding":
            scope.locals.set(pattern.name, resolveTypeAlias(targetType, ctx));
            break;
        case "wildcard":
        case "literal_pattern":
            break;
        case "constructor": {
            // Built-in Option<T>: Some(value) / None
            if (unwrapped.kind === "option") {
                if (pattern.name === "Some" && pattern.fields.length > 0) {
                    bindPatternVars(pattern.fields[0]!, unwrapped.inner, scope, ctx);
                }
                return;
            }
            // Built-in Result<T, E>: Ok(value) / Err(error)
            if (unwrapped.kind === "result") {
                if (pattern.name === "Ok" && pattern.fields.length > 0) {
                    bindPatternVars(pattern.fields[0]!, unwrapped.ok, scope, ctx);
                } else if (pattern.name === "Err" && pattern.fields.length > 0) {
                    bindPatternVars(pattern.fields[0]!, unwrapped.err, scope, ctx);
                }
                return;
            }
            // Look up variant field types from enum definition
            const enumName = resolveTypeName(unwrapped, ctx);
            if (enumName) {
                const enumDef = ctx.enumDefs.get(enumName);
                if (enumDef) {
                    const variant = enumDef.variants.find(v => v.name === pattern.name);
                    if (variant) {
                        for (let i = 0; i < pattern.fields.length; i++) {
                            const fieldType = i < variant.fields.length
                                ? resolveTypeAlias(variant.fields[i]!.type, ctx)
                                : UNKNOWN_TYPE;
                            bindPatternVars(pattern.fields[i]!, fieldType, scope, ctx);
                        }
                        return;
                    }
                }
            }
            // Fallback — bind sub-patterns as unknown
            for (const sub of pattern.fields) {
                bindPatternVars(sub, UNKNOWN_TYPE, scope, ctx);
            }
            break;
        }
    }
}

// =============================================================================
// Scope Helpers
// =============================================================================

/** Create a child scope inheriting params, locals, and captured closure free variables. */
function childScope(parent: FunctionScope): FunctionScope {
    return {
        params: parent.params,
        locals: new Map(parent.locals),
        closureFreeVars: parent.closureFreeVars,
        closureFreeVarTypes: parent.closureFreeVarTypes,
    };
}

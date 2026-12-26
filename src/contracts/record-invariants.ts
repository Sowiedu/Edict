// =============================================================================
// Record-Level Type Invariant Verification (Rattle-Beater #4a)
// =============================================================================
// Verifies `invariants?: Contract[]` declared on RecordDefs at every
// `record_expr` construction site across all functions and constants.
//
// Algorithm (100% SOUND):
//   1. Collect all RecordDefs with non-empty `invariants`.
//   2. Walk every `record_expr` constructing such a record inside any function
//      or const definition, capturing enclosing params, preconditions, let
//      bindings, and if/match branch guards.
//   3. Bind each record field name to its init expression (translated in the
//      enclosing context) and check `enclosingFacts ∧ ¬invariant`:
//        - Tier 1: synchronous 100% sound built-in solver (< 1ms)
//        - Tier 2: Z3 fallback (`getZ3()`) when Tier 1 returns "unknown" or
//                  the invariant uses quantifiers.
//   4. SAT → emit `record_invariant_violation` with counterexample;
//      UNSAT → proven!

import type {
    Contract,
    EdictModule,
    EnumDef,
    Expression,
    FunctionDef,
    Param,
    RecordDef,
    RecordExpr,
    TypeExpr,
} from "../ast/nodes.js";
import { walkExpression } from "../ast/walk.js";
import type { StructuredError } from "../errors/structured-errors.js";
import {
    contractVerificationUnsupported,
    recordInvariantViolation,
    undecidablePredicate,
    verificationTimeout,
} from "../errors/structured-errors.js";
import { createSoundBuiltinSolver } from "./solver/sound-solver.js";
import { getZ3 } from "./z3-context.js";
import { CONTRACT_SOLVER_TIMEOUT_MS, type SmtModel, type SolverContext } from "./solver-context.js";
import {
    applyLetBinding,
    createParamVariables,
    findEnumDef,
    findRecordDef,
    findUniqueEnumForVariant,
    isBoolSort,
    resolveParamType,
    translateBytesLengthExpr,
    translateExpr,
    type LetBindingInput,
    type TranslationContext,
    type TranslationError,
} from "./translate.js";

// =============================================================================
// Internal Types
// =============================================================================

interface PathCondition {
    expr: Expression;
    /** Prefix length of `letBindings` in scope when this guard was evaluated. */
    letCount: number;
}

interface RecordConstructionSite {
    recExpr: RecordExpr;
    recDef: RecordDef;
    enclosingFn: FunctionDef | null;
    enclosingName: string;
    pathConditions: PathCondition[];
    letBindings: LetBindingInput[];
    lambdaParams: Param[];
}

type InvariantCheckOutcome =
    | { status: "unsat" }
    | { status: "sat"; counterexample: Record<string, unknown> }
    | { status: "unknown" }
    | { status: "non_bool" }
    | { status: "untranslated"; errors: TranslationError[] };

// =============================================================================
// Helpers
// =============================================================================

function exprUsesQuantifiers(expr: Expression): boolean {
    let found = false;
    walkExpression(expr, {
        enter(node) {
            if (node.kind === "forall" || node.kind === "exists") {
                found = true;
                return false;
            }
        },
    });
    return found;
}

/**
 * Walk expressions to collect every `record_expr` targeting a record with
 * invariants, along with enclosing branch guards, let bindings, and lambda params.
 */
function collectRecordSitesFromExprs(
    exprs: Expression[],
    recordsByName: Map<string, RecordDef>,
    enclosingFn: FunctionDef | null,
    enclosingName: string,
    module: EdictModule,
    out: RecordConstructionSite[],
): void {
    function walkList(
        list: Expression[],
        conditions: PathCondition[],
        letBindings: LetBindingInput[],
        lambdaParams: Param[],
    ): void {
        const currentLets = [...letBindings];
        for (const expr of list) {
            walk(expr, conditions, currentLets, lambdaParams);
            if (expr.kind === "let") {
                currentLets.push({ name: expr.name, type: expr.type, value: expr.value });
            }
        }
    }

    function walk(
        expr: Expression,
        conditions: PathCondition[],
        letBindings: LetBindingInput[],
        lambdaParams: Param[],
    ): void {
        switch (expr.kind) {
            case "record_expr": {
                for (const f of expr.fields) {
                    walk(f.value, conditions, letBindings, lambdaParams);
                }
                const recDef = recordsByName.get(expr.name);
                if (recDef) {
                    out.push({
                        recExpr: expr,
                        recDef,
                        enclosingFn,
                        enclosingName,
                        pathConditions: [...conditions],
                        letBindings: [...letBindings],
                        lambdaParams: [...lambdaParams],
                    });
                }
                break;
            }

            case "if": {
                walk(expr.condition, conditions, letBindings, lambdaParams);
                const letCount = letBindings.length;
                walkList(
                    expr.then,
                    [...conditions, { expr: expr.condition, letCount }],
                    letBindings,
                    lambdaParams,
                );
                if (expr.else) {
                    const negated: Expression = {
                        kind: "unop",
                        id: "synth-recinv-not",
                        op: "not",
                        operand: expr.condition,
                    };
                    walkList(
                        expr.else,
                        [...conditions, { expr: negated, letCount }],
                        letBindings,
                        lambdaParams,
                    );
                }
                break;
            }

            case "let":
                walk(expr.value, conditions, letBindings, lambdaParams);
                break;

            case "match": {
                walk(expr.target, conditions, letBindings, lambdaParams);
                const letCount = letBindings.length;
                const negatedPrev: PathCondition[] = [];

                for (const arm of expr.arms) {
                    let armMatchCond: Expression | null = null;
                    if (arm.pattern.kind === "literal_pattern") {
                        armMatchCond = {
                            kind: "binop",
                            id: "synth-recinv-match-eq",
                            op: "==",
                            left: expr.target,
                            right: { kind: "literal", id: "synth-recinv-match-lit", value: arm.pattern.value },
                        };
                    } else if (arm.pattern.kind === "constructor" && arm.pattern.fields.length === 0) {
                        const enumDef = findUniqueEnumForVariant(module, arm.pattern.name);
                        if (enumDef) {
                            armMatchCond = {
                                kind: "binop",
                                id: "synth-recinv-match-eq",
                                op: "==",
                                left: expr.target,
                                right: {
                                    kind: "enum_constructor",
                                    id: "synth-recinv-match-enum",
                                    enumName: enumDef.name,
                                    variant: arm.pattern.name,
                                    fields: [],
                                },
                            };
                        }
                    }

                    const armConds = [...conditions, ...negatedPrev];
                    if (armMatchCond) {
                        armConds.push({ expr: armMatchCond, letCount });
                    }
                    walkList(arm.body, armConds, letBindings, lambdaParams);

                    if (armMatchCond) {
                        negatedPrev.push({
                            expr: {
                                kind: "unop",
                                id: "synth-recinv-match-not",
                                op: "not",
                                operand: armMatchCond,
                            },
                            letCount,
                        });
                    }
                }
                break;
            }

            case "block":
                walkList(expr.body, conditions, letBindings, lambdaParams);
                break;

            case "lambda":
                walkList(expr.body, conditions, letBindings, [...lambdaParams, ...expr.params]);
                break;

            case "call":
                walk(expr.fn, conditions, letBindings, lambdaParams);
                for (const arg of expr.args) walk(arg, conditions, letBindings, lambdaParams);
                break;

            case "binop":
                walk(expr.left, conditions, letBindings, lambdaParams);
                walk(expr.right, conditions, letBindings, lambdaParams);
                break;

            case "unop":
                walk(expr.operand, conditions, letBindings, lambdaParams);
                break;

            case "array":
            case "tuple_expr":
                for (const el of expr.elements) walk(el, conditions, letBindings, lambdaParams);
                break;

            case "enum_constructor":
                for (const f of expr.fields) walk(f.value, conditions, letBindings, lambdaParams);
                break;

            case "access":
                walk(expr.target, conditions, letBindings, lambdaParams);
                break;

            case "string_interp":
                for (const part of expr.parts) walk(part, conditions, letBindings, lambdaParams);
                break;

            case "forall":
            case "exists":
                walk(expr.range.from, conditions, letBindings, lambdaParams);
                walk(expr.range.to, conditions, letBindings, lambdaParams);
                walk(expr.body, conditions, letBindings, lambdaParams);
                break;

            case "tool_call":
                for (const arg of expr.args) walk(arg.value, conditions, letBindings, lambdaParams);
                if (expr.fallback) walk(expr.fallback, conditions, letBindings, lambdaParams);
                break;

            case "literal":
            case "ident":
                break;
        }
    }

    walkList(exprs, [], [], []);
}

function extractRecordCounterexample(
    model: SmtModel,
    recDef: RecordDef,
    fieldZ3Exprs: Map<string, any>,
    fieldStrLens: Map<string, any>,
    fieldArrLens: Map<string, any>,
    fieldBytesLens: Map<string, any>,
    params: Param[],
    baseParamVars: Map<string, any>,
    baseStringParams: Set<string>,
    baseArrayParams: Set<string>,
    baseBytesParams: Set<string>,
): Record<string, unknown> {
    const counterexample: Record<string, unknown> = {};

    // Record field values first — these directly show the violating record state
    for (const field of recDef.fields) {
        const expr = fieldZ3Exprs.get(field.name);
        if (expr !== undefined) {
            try {
                counterexample[field.name] = model.eval(expr, true).toString();
            } catch {
                counterexample[field.name] = "?";
            }
        } else {
            const lenExpr = fieldStrLens.get(field.name);
            if (lenExpr !== undefined) {
                try {
                    counterexample[`string_length(${field.name})`] = model.eval(lenExpr, true).toString();
                } catch {
                    counterexample[`string_length(${field.name})`] = "?";
                }
            } else {
                const arrLenExpr = fieldArrLens.get(field.name);
                if (arrLenExpr !== undefined) {
                    try {
                        counterexample[`array_length(${field.name})`] = model.eval(arrLenExpr, true).toString();
                    } catch {
                        counterexample[`array_length(${field.name})`] = "?";
                    }
                } else {
                    const bytesLenExpr = fieldBytesLens.get(field.name);
                    if (bytesLenExpr !== undefined) {
                        try {
                            counterexample[`bytes_length(${field.name})`] = model.eval(bytesLenExpr, true).toString();
                        } catch {
                            counterexample[`bytes_length(${field.name})`] = "?";
                        }
                    }
                }
            }
        }
    }

    // Include enclosing parameter values when their names don't collide with field names
    for (const p of params) {
        if (p.name in counterexample) continue;
        const v = baseParamVars.get(p.name);
        if (v !== undefined) {
            try {
                counterexample[p.name] = model.eval(v, true).toString();
            } catch {
                counterexample[p.name] = "?";
            }
        } else if (baseStringParams.has(p.name)) {
            const lenVar = baseParamVars.get(`__str_len_${p.name}`);
            if (lenVar !== undefined) {
                try {
                    counterexample[`string_length(${p.name})`] = model.eval(lenVar, true).toString();
                } catch {
                    counterexample[`string_length(${p.name})`] = "?";
                }
            }
        } else if (baseArrayParams.has(p.name)) {
            const lenVar = baseParamVars.get(`__arr_len_${p.name}`);
            if (lenVar !== undefined) {
                try {
                    counterexample[`array_length(${p.name})`] = model.eval(lenVar, true).toString();
                } catch {
                    counterexample[`array_length(${p.name})`] = "?";
                }
            }
        } else if (baseBytesParams.has(p.name)) {
            const lenVar = baseParamVars.get(`__bytes_len_${p.name}`);
            if (lenVar !== undefined) {
                try {
                    counterexample[`bytes_length(${p.name})`] = model.eval(lenVar, true).toString();
                } catch {
                    counterexample[`bytes_length(${p.name})`] = "?";
                }
            }
        }
    }

    return counterexample;
}

/**
 * Check a single record invariant at a single construction site under `ctx`.
 */
async function checkSingleInvariant(
    ctx: SolverContext,
    isSync: boolean,
    site: RecordConstructionSite,
    inv: Contract,
    module: EdictModule,
): Promise<InvariantCheckOutcome> {
    const allParams: Param[] = [
        ...(site.enclosingFn?.params ?? []),
        ...site.lambdaParams,
    ];

    const enclosingTctx: TranslationContext = {
        ctx,
        variables: new Map(),
        errors: [],
        module,
    };
    createParamVariables(enclosingTctx, allParams);

    // Enclosing facts: implicit param constraints + function preconditions + branch guards
    const enclosingFacts: any[] = [...(enclosingTctx.paramConstraints ?? [])];
    let syncedParamConstraints = enclosingTctx.paramConstraints?.length ?? 0;
    const syncNewParamConstraints = (): void => {
        const pcs = enclosingTctx.paramConstraints ?? [];
        while (syncedParamConstraints < pcs.length) {
            enclosingFacts.push(pcs[syncedParamConstraints]!);
            syncedParamConstraints++;
        }
    };

    if (site.enclosingFn) {
        enclosingTctx.inContractPredicate = true;
        for (const c of site.enclosingFn.contracts) {
            if (c.kind === "pre" && c.condition) {
                const z3Pre = translateExpr(enclosingTctx, c.condition, c.id, site.enclosingName);
                enclosingTctx.errors = [];
                syncNewParamConstraints();
                if (z3Pre !== null && isBoolSort(z3Pre)) {
                    enclosingFacts.push(z3Pre);
                }
            }
        }
    }

    const baseParamVars = new Map(enclosingTctx.variables);
    const baseStringParams = new Set(enclosingTctx.stringParams ?? []);
    const baseArrayParams = new Set(enclosingTctx.arrayParams ?? []);
    const baseBytesParams = new Set(enclosingTctx.bytesParams ?? []);

    // Apply enclosing let bindings and path conditions in exact lexical order
    let appliedLets = 0;
    for (const pc of site.pathConditions) {
        while (appliedLets < pc.letCount) {
            enclosingTctx.inContractPredicate = false;
            applyLetBinding(
                enclosingTctx,
                site.letBindings[appliedLets]!,
                "record_invariant",
                site.enclosingName,
                enclosingFacts,
            );
            enclosingTctx.errors = [];
            syncNewParamConstraints();
            appliedLets++;
        }
        enclosingTctx.inContractPredicate = true;
        const z3Cond = translateExpr(enclosingTctx, pc.expr, inv.id, site.enclosingName);
        enclosingTctx.errors = [];
        syncNewParamConstraints();
        if (z3Cond !== null && isBoolSort(z3Cond)) {
            enclosingFacts.push(z3Cond);
        }
    }
    while (appliedLets < site.letBindings.length) {
        enclosingTctx.inContractPredicate = false;
        applyLetBinding(
            enclosingTctx,
            site.letBindings[appliedLets]!,
            "record_invariant",
            site.enclosingName,
            enclosingFacts,
        );
        enclosingTctx.errors = [];
        syncNewParamConstraints();
        appliedLets++;
    }

    // Bind each record field name to its init expression translated in the enclosing context
    enclosingTctx.inContractPredicate = false;
    const invVars = new Map<string, any>();
    const invEnumTypes = new Map<string, EnumDef>();
    const invRecordTypes = new Map<string, RecordDef>();
    const invRecordSmtPrefix = new Map<string, string>();
    const invArrayElemTypes = new Map<string, TypeExpr>();
    const invStringParams = new Set<string>();
    const invArrayParams = new Set<string>();
    const invBytesParams = new Set<string>();
    const invUnsupportedParams = new Set<string>();
    const fieldZ3Exprs = new Map<string, any>();
    const fieldStrLens = new Map<string, any>();
    const fieldArrLens = new Map<string, any>();
    const fieldBytesLens = new Map<string, any>();

    const accessKey = (expr: Expression): string | null => {
        if (expr.kind !== "access") return null;
        const parts: string[] = [expr.field];
        let cur: Expression = expr.target;
        while (cur.kind === "access") {
            parts.unshift(cur.field);
            cur = cur.target;
        }
        return cur.kind === "ident" ? `${cur.name}.${parts.join(".")}` : null;
    };

    for (const fieldDef of site.recDef.fields) {
        const init = site.recExpr.fields.find(f => f.name === fieldDef.name)?.value ?? fieldDef.defaultValue;
        if (!init) {
            invUnsupportedParams.add(fieldDef.name);
            continue;
        }

        const resolvedFieldType = resolveParamType(fieldDef.type, module);
        if (resolvedFieldType?.kind === "basic" && resolvedFieldType.name === "String") {
            invStringParams.add(fieldDef.name);
            if (init.kind === "literal" && typeof init.value === "string") {
                const lenVal = ctx.Int.val(init.value.length);
                invVars.set(`__str_len_${fieldDef.name}`, lenVal);
                fieldStrLens.set(fieldDef.name, lenVal);
            } else if (init.kind === "ident" && enclosingTctx.variables.has(`__str_len_${init.name}`)) {
                const lenVal = enclosingTctx.variables.get(`__str_len_${init.name}`);
                invVars.set(`__str_len_${fieldDef.name}`, lenVal);
                fieldStrLens.set(fieldDef.name, lenVal);
            } else if (init.kind === "access") {
                const key = accessKey(init);
                if (key) {
                    let lenVal = enclosingTctx.variables.get(`__str_len_${key}`);
                    if (lenVal === undefined) {
                        lenVal = translateExpr(
                            enclosingTctx,
                            {
                                kind: "call",
                                id: "synth-recinv-strlen",
                                fn: { kind: "ident", id: "synth-recinv-strlen-fn", name: "string_length" },
                                args: [init],
                            },
                            inv.id,
                            site.enclosingName,
                        );
                        enclosingTctx.errors = [];
                        syncNewParamConstraints();
                    }
                    if (lenVal !== null && lenVal !== undefined) {
                        invVars.set(`__str_len_${fieldDef.name}`, lenVal);
                        fieldStrLens.set(fieldDef.name, lenVal);
                    }
                }
            }
            continue;
        }

        if (resolvedFieldType?.kind === "basic" && resolvedFieldType.name === "Bytes") {
            invBytesParams.add(fieldDef.name);
            const lenVal = translateBytesLengthExpr(
                enclosingTctx,
                init,
                inv.id,
                site.enclosingName,
                enclosingFacts,
            );
            enclosingTctx.errors = [];
            syncNewParamConstraints();
            if (lenVal !== null && lenVal !== undefined) {
                invVars.set(`__bytes_len_${fieldDef.name}`, lenVal);
                fieldBytesLens.set(fieldDef.name, lenVal);
            }
            continue;
        }

        if (resolvedFieldType?.kind === "array") {
            invArrayParams.add(fieldDef.name);
            invArrayElemTypes.set(fieldDef.name, resolvedFieldType.element);
            if (init.kind === "array") {
                const lenVal = ctx.Int.val(init.elements.length);
                invVars.set(`__arr_len_${fieldDef.name}`, lenVal);
                fieldArrLens.set(fieldDef.name, lenVal);
            } else if (init.kind === "ident" && enclosingTctx.variables.has(`__arr_len_${init.name}`)) {
                const lenVal = enclosingTctx.variables.get(`__arr_len_${init.name}`);
                invVars.set(`__arr_len_${fieldDef.name}`, lenVal);
                fieldArrLens.set(fieldDef.name, lenVal);
            } else if (init.kind === "access") {
                const key = accessKey(init);
                if (key) {
                    let lenVal = enclosingTctx.variables.get(`__arr_len_${key}`);
                    if (lenVal === undefined) {
                        lenVal = translateExpr(
                            enclosingTctx,
                            {
                                kind: "call",
                                id: "synth-recinv-arrlen",
                                fn: { kind: "ident", id: "synth-recinv-arrlen-fn", name: "array_length" },
                                args: [init],
                            },
                            inv.id,
                            site.enclosingName,
                        );
                        enclosingTctx.errors = [];
                        syncNewParamConstraints();
                    }
                    if (lenVal !== null && lenVal !== undefined) {
                        invVars.set(`__arr_len_${fieldDef.name}`, lenVal);
                        fieldArrLens.set(fieldDef.name, lenVal);
                    }
                }
            }
            continue;
        }

        const z3FieldVal = translateExpr(enclosingTctx, init, inv.id, site.enclosingName);
        enclosingTctx.errors = [];
        syncNewParamConstraints();
        if (z3FieldVal !== null) {
            invVars.set(fieldDef.name, z3FieldVal);
            fieldZ3Exprs.set(fieldDef.name, z3FieldVal);
            if (resolvedFieldType?.kind === "named") {
                const enumDef = findEnumDef(module, resolvedFieldType.name);
                if (enumDef) invEnumTypes.set(fieldDef.name, enumDef);
            }
        } else {
            if (resolvedFieldType?.kind === "named") {
                const nestedRec = findRecordDef(module, resolvedFieldType.name);
                if (nestedRec) {
                    invRecordTypes.set(fieldDef.name, nestedRec);
                    if (init.kind === "ident" && enclosingTctx.recordVarTypes?.get(init.name) === nestedRec) {
                        const srcPrefix = enclosingTctx.recordVarSmtPrefix?.get(init.name) ?? init.name;
                        invRecordSmtPrefix.set(fieldDef.name, srcPrefix);
                        const srcDot = `${init.name}.`;
                        const srcStr = `__str_len_${init.name}.`;
                        const srcArr = `__arr_len_${init.name}.`;
                        const srcBytes = `__bytes_len_${init.name}.`;
                        for (const [k, v] of enclosingTctx.variables) {
                            if (k.startsWith(srcDot)) {
                                invVars.set(`${fieldDef.name}.${k.slice(srcDot.length)}`, v);
                            } else if (k.startsWith(srcStr)) {
                                invVars.set(`__str_len_${fieldDef.name}.${k.slice(srcStr.length)}`, v);
                            } else if (k.startsWith(srcArr)) {
                                invVars.set(`__arr_len_${fieldDef.name}.${k.slice(srcArr.length)}`, v);
                            } else if (k.startsWith(srcBytes)) {
                                invVars.set(`__bytes_len_${fieldDef.name}.${k.slice(srcBytes.length)}`, v);
                            }
                        }
                        if (enclosingTctx.enumVarTypes) {
                            for (const [k, v] of enclosingTctx.enumVarTypes) {
                                if (k.startsWith(srcDot)) {
                                    invEnumTypes.set(`${fieldDef.name}.${k.slice(srcDot.length)}`, v);
                                }
                            }
                        }
                    }
                }
            }
            invUnsupportedParams.add(fieldDef.name);
        }
    }

    // Translate the invariant expression with record fields bound
    const invTctx: TranslationContext = {
        ctx,
        variables: invVars,
        errors: [],
        module,
        enumVarTypes: invEnumTypes,
        recordVarTypes: invRecordTypes,
        recordVarSmtPrefix: invRecordSmtPrefix,
        arrayElementTypes: invArrayElemTypes,
        stringParams: invStringParams,
        arrayParams: invArrayParams,
        bytesParams: invBytesParams,
        unsupportedParams: invUnsupportedParams,
        paramConstraints: [],
        builtinCounter: enclosingTctx.builtinCounter ?? 0,
        letCounter: enclosingTctx.letCounter ?? 0,
        condCounter: enclosingTctx.condCounter ?? 0,
        inContractPredicate: true,
    };

    const z3Inv = translateExpr(invTctx, inv.condition!, inv.id, site.enclosingName);
    if (z3Inv === null) {
        return { status: "untranslated", errors: invTctx.errors };
    }
    if (!isBoolSort(z3Inv)) {
        return { status: "non_bool" };
    }

    const solver = new ctx.Solver();
    solver.set("timeout", CONTRACT_SOLVER_TIMEOUT_MS);

    for (const fact of enclosingFacts) {
        try {
            solver.add(fact);
        } catch {
            // Skip malformed non-boolean enclosing fact (sound: weakening facts)
        }
    }

    if (invTctx.paramConstraints) {
        for (const pc of invTctx.paramConstraints) {
            try {
                solver.add(pc);
            } catch {
                // Skip malformed non-boolean constraint (sound: weakening facts)
            }
        }
    }

    try {
        solver.add(ctx.Not(z3Inv));
    } catch {
        return { status: "non_bool" };
    }

    const status = isSync ? solver.checkSync!() : await solver.check();

    if (status === "sat") {
        const model = solver.model();
        const counterexample = extractRecordCounterexample(
            model,
            site.recDef,
            fieldZ3Exprs,
            fieldStrLens,
            fieldArrLens,
            fieldBytesLens,
            allParams,
            baseParamVars,
            baseStringParams,
            baseArrayParams,
            baseBytesParams,
        );
        return { status: "sat", counterexample };
    }

    if (status === "unsat") {
        return { status: "unsat" };
    }

    return { status: "unknown" };
}

// =============================================================================
// Public Entry Point
// =============================================================================

/**
 * Verify all record-level type invariants across an Edict module.
 *
 * For every `RecordDef` declaring non-empty `invariants`, walks every
 * `record_expr` constructing that record inside any function or constant
 * definition. Binds each record field to its initialization expression under
 * the enclosing function's parameters, preconditions, `let` bindings, and
 * `if`/`match` branch guards, then checks `enclosingFacts ∧ ¬invariant` via
 * the Tier 1 sound built-in solver first, falling back to Z3 (`getZ3()`) if
 * unknown or quantified.
 *
 * @param module - A validated Edict module
 * @returns Array of structured errors (`record_invariant_violation`, `verification_timeout`, `undecidable_predicate`, or `contract_verification_unsupported`)
 */
export async function verifyRecordInvariants(module: EdictModule): Promise<StructuredError[]> {
    const recordsByName = new Map<string, RecordDef>();
    for (const def of module.definitions) {
        if (def.kind === "record" && def.invariants && def.invariants.length > 0) {
            recordsByName.set(def.name, def);
        }
    }
    if (recordsByName.size === 0) return [];

    // Collect all record construction sites in functions and constants
    const sites: RecordConstructionSite[] = [];
    for (const def of module.definitions) {
        if (def.kind === "fn") {
            collectRecordSitesFromExprs(def.body, recordsByName, def, def.name, module, sites);
        } else if (def.kind === "const") {
            collectRecordSitesFromExprs([def.value], recordsByName, null, def.name, module, sites);
        }
    }
    if (sites.length === 0) return [];

    const soundCtx = createSoundBuiltinSolver();
    let z3Ctx: SolverContext | null = null;
    const errors: StructuredError[] = [];

    for (const site of sites) {
        for (const inv of site.recDef.invariants ?? []) {
            if (!inv.condition) continue;

            const needsZ3Direct = exprUsesQuantifiers(inv.condition);
            let outcome: InvariantCheckOutcome;

            if (needsZ3Direct) {
                if (!z3Ctx) z3Ctx = await getZ3();
                outcome = await checkSingleInvariant(z3Ctx, false, site, inv, module);
            } else {
                outcome = await checkSingleInvariant(soundCtx, true, site, inv, module);
                if (
                    outcome.status === "unknown" ||
                    (outcome.status === "untranslated" &&
                        outcome.errors.some(e => e.unsupportedNodeKind === "literal:int64_large"))
                ) {
                    if (!z3Ctx) z3Ctx = await getZ3();
                    outcome = await checkSingleInvariant(z3Ctx, false, site, inv, module);
                }
            }

            switch (outcome.status) {
                case "unsat":
                    // Proven!
                    break;
                case "sat":
                    errors.push(
                        recordInvariantViolation(
                            site.recExpr.id,
                            site.recDef.name,
                            inv.id,
                            outcome.counterexample,
                        ),
                    );
                    break;
                case "unknown":
                    errors.push(
                        verificationTimeout(
                            site.recExpr.id,
                            inv.id,
                            site.enclosingName,
                            CONTRACT_SOLVER_TIMEOUT_MS,
                        ),
                    );
                    break;
                case "non_bool":
                    errors.push(
                        undecidablePredicate(
                            site.recExpr.id,
                            inv.id,
                            site.enclosingName,
                            "non_boolean_record_invariant",
                        ),
                    );
                    break;
                case "untranslated": {
                    const unsupParam = outcome.errors.find(e => e.unsupportedParam)?.unsupportedParam;
                    if (unsupParam) {
                        errors.push(
                            contractVerificationUnsupported(
                                site.recExpr.id,
                                inv.id,
                                site.enclosingName,
                                `unsupported_field:${unsupParam}`,
                            ),
                        );
                    } else {
                        const kind = outcome.errors[0]?.unsupportedNodeKind ?? "unknown";
                        errors.push(
                            undecidablePredicate(
                                site.recExpr.id,
                                inv.id,
                                site.enclosingName,
                                kind,
                            ),
                        );
                    }
                    break;
                }
            }
        }
    }

    return errors;
}

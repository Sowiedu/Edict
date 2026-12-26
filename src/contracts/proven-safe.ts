// =============================================================================
// Proof-Guided Runtime Safety Analysis (Bounds-Check & Div-Zero Elimination)
// =============================================================================
// Statically proves which `array_get(arr, idx)` calls satisfy
// `0 <= idx && idx < array_length(arr)` and which `/` / `%` operations satisfy
// `divisor != 0`, using Edict's synchronous 100%-sound built-in SMT solver.
//
// Soundness invariants:
//   1. SSA variable versioning: every `let`, parameter, lambda parameter, and
//      pattern binding gets a unique SMT identifier so shadowing can never
//      introduce contradictory equalities.
//   2. Monotonic weakening: any untranslatable precondition, guard, or binding
//      is simply omitted (weaker premise), never guessed.
//   3. Short-circuit evaluation: `and` and `implies` evaluate their RHS only
//      when the LHS is `true`, and `or` evaluates its RHS only when the LHS is
//      `false` (matching WASM codegen). Therefore, extracted LHS truth facts
//      (for `and`/`implies`) or falsity facts (for `or`) are soundly propagated
//      into the RHS.
//   4. Truncating vs Euclidean div/mod: integer `/` and `%` are translated to
//      SMT only when `left >= 0 && right > 0` is already proven (where WASM
//      truncating arithmetic and SMT Euclidean arithmetic agree identically).
//   5. Exact proof criterion: a check is marked proven safe ONLY when the
//      negated safety obligation returns `"unsat"` from `checkSync()`.

import type {
    ConstDef,
    EdictModule,
    Expression,
    FunctionDef,
    Pattern,
    TypeDef,
} from "../ast/nodes.js";
import type { TypeExpr } from "../ast/types.js";
import { walkExpression } from "../ast/walk.js";
import { BUILTIN_FUNCTIONS } from "../builtins/builtin-meta.js";
import type { SolverContext } from "./solver-context.js";
import { createSoundBuiltinSolver } from "./solver/sound-solver.js";

// =============================================================================
// Public Types
// =============================================================================

/**
 * Result of static proof-guided runtime safety check analysis for a module.
 */
export interface ProvenSafeReport {
    /**
     * AST node IDs of `array_get(arr, idx)` call expressions mathematically
     * proven to satisfy `0 <= idx && idx < array_length(arr)`.
     */
    provenArrayGetIds: Set<string>;
    /**
     * AST node IDs of `array_set(arr, idx, value)` call expressions mathematically
     * proven to satisfy `0 <= idx && idx < array_length(arr)`. Not part of
     * `totalChecked`: only in-place writes inside loops can drop the check.
     */
    provenArraySetIds: Set<string>;
    /**
     * AST node IDs of `bytes_byte_at`, `string_byte_at`, `bytes_u16_{le,be}_at`,
     * and `bytes_u32_{le,be}_at` call expressions mathematically proven to satisfy
     * `0 <= off && off + width <= bytes_length(buf)` (or `< string_byte_length(s)`).
     */
    provenBytesAtIds: Set<string>;
    /**
     * AST node IDs of `/` and `%` binary operations mathematically proven to
     * satisfy `divisor != 0`.
     */
    provenDivIds: Set<string>;
    /**
     * Total number of `array_get` calls, `bytes_*_at` calls, and `/` / `%`
     * operations checked across all functions in the module.
     */
    totalChecked: number;
}

/**
 * Collect all proven-safe AST node IDs (`array_get`, `bytes_*_at`, and
 * `/` / `%`) from a `ProvenSafeReport` into a single set for downstream
 * codegen and verification consumers.
 *
 * @param report - Result returned by `analyzeProvenSafeChecks`
 * @returns Set containing all proven-safe node IDs
 */
export function collectProvenSafeNodes(report: ProvenSafeReport): Set<string> {
    return new Set<string>([
        ...report.provenArrayGetIds,
        ...report.provenArraySetIds,
        ...report.provenBytesAtIds,
        ...report.provenDivIds,
    ]);
}

// =============================================================================
// Internal State Types
// =============================================================================

/** Byte width read by each indexed `Bytes` reader builtin. */
const BYTES_AT_WIDTHS: ReadonlyMap<string, number> = new Map([
    ["bytes_byte_at", 1],
    ["bytes_u16_le_at", 2],
    ["bytes_u16_be_at", 2],
    ["bytes_u32_le_at", 4],
    ["bytes_u32_be_at", 4],
]);

type SmtSort = "Int" | "Bool" | "Real";
type TrackedSort = SmtSort | "Array" | "Bytes" | "Unknown";

interface SmtExpr {
    readonly expr: any;
    readonly sort: SmtSort;
}

interface VarBinding {
    readonly ssaName: string;
    readonly sort: TrackedSort;
    readonly smtVar?: any;
    lenVar?: any;
    strLenVar?: any;
    strByteLenVar?: any;
}

interface AnalysisState {
    readonly ctx: SolverContext;
    readonly typeAliases: ReadonlyMap<string, TypeExpr>;
    readonly fnDefs: ReadonlyMap<string, FunctionDef>;
    readonly currentFnName: string;
    readonly constEnv: Map<string, VarBinding>;
    readonly env: Map<string, VarBinding>;
    readonly pathFacts: any[];
    /** Universal non-negativity invariants (`__len_x >= 0`) valid across all paths. */
    readonly lenInvariants: any[];
    /** Deterministic `json_len(...) >= 0` variables keyed by SSA arg or expression. */
    readonly jsonLenVars: Map<string, any>;
    /** Deterministic `string_length(...) >= 0` variables keyed by SSA binding. */
    readonly stringLenVars: Map<string, any>;
    /** Deterministic `string_byte_length(...) >= 0` variables keyed by SSA binding. */
    readonly stringByteLenVars: Map<string, any>;
    /** Shared counter for fresh SSA variable names within a function. */
    readonly nextId: { value: number };
    /** When true, linear div/mod helper variables may be recorded into `pathFacts`. */
    readonly allowAuxFacts?: boolean;
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Statically analyze every function in an Edict module to identify `array_get`
 * bounds checks and `/` / `%` zero-divisor checks that are mathematically
 * proven redundant under preconditions, refined parameter types, `if`/`match`
 * branch guards, `let` bindings, and array length invariants.
 *
 * This analysis is synchronous, fast (sub-millisecond per function using the
 * Tier-1 built-in QF-LIA/QF-LRA solver), and 100% sound: any unknown fact,
 * unsupported expression, or inconclusive solver result (`"sat"` / `"unknown"`)
 * leaves the check unproven so runtime safety checks are preserved.
 *
 * @param module - A validated Edict module AST
 * @returns A `ProvenSafeReport` with proven-safe node IDs and check counts
 */
export function analyzeProvenSafeChecks(module: EdictModule): ProvenSafeReport {
    const report: ProvenSafeReport = {
        provenArrayGetIds: new Set<string>(),
        provenArraySetIds: new Set<string>(),
        provenBytesAtIds: new Set<string>(),
        provenDivIds: new Set<string>(),
        totalChecked: 0,
    };

    const typeAliases = new Map<string, TypeExpr>();
    const constDefs: ConstDef[] = [];
    const fnDefs: FunctionDef[] = [];
    const fnDefMap = new Map<string, FunctionDef>();

    for (const def of module.definitions) {
        if (def.kind === "type") {
            typeAliases.set((def as TypeDef).name, (def as TypeDef).definition);
        } else if (def.kind === "const") {
            constDefs.push(def);
        } else if (def.kind === "fn") {
            fnDefs.push(def);
            fnDefMap.set(def.name, def);
        }
    }

    const ctx = createSoundBuiltinSolver();

    for (const fn of fnDefs) {
        analyzeFunction(fn, constDefs, typeAliases, fnDefMap, ctx, report);
    }

    return report;
}

// =============================================================================
// Function Analysis
// =============================================================================

function analyzeFunction(
    fn: FunctionDef,
    constDefs: readonly ConstDef[],
    typeAliases: ReadonlyMap<string, TypeExpr>,
    fnDefs: ReadonlyMap<string, FunctionDef>,
    ctx: SolverContext,
    report: ProvenSafeReport,
): void {
    const state: AnalysisState = {
        ctx,
        typeAliases,
        fnDefs,
        currentFnName: fn.name,
        constEnv: new Map(),
        env: new Map(),
        pathFacts: [],
        lenInvariants: [],
        jsonLenVars: new Map(),
        stringLenVars: new Map(),
        stringByteLenVars: new Map(),
        nextId: { value: 0 },
    };

    // 1. Seed module-level constants (parameters may shadow them below)
    for (const c of constDefs) {
        bindValue(c.name, c.type, c.value, state);
        const bound = state.env.get(c.name);
        if (bound) {
            state.constEnv.set(c.name, bound);
        }
    }

    // 2. Bind function parameters with fresh SSA identifiers
    const deferredRefinements: Array<{ binding: VarBinding; variable: string; predicate: Expression }> = [];
    for (const param of fn.params) {
        const sort = param.type ? typeExprToSort(param.type, typeAliases) : "Unknown";
        const binding = allocateBinding(param.name, sort, state);
        state.env.set(param.name, binding);

        if (param.type) {
            collectRefinements(param.type, typeAliases, (variable, predicate) => {
                deferredRefinements.push({ binding, variable, predicate });
            });
        }
    }

    // 3. Assert refinement predicates on parameters
    for (const ref of deferredRefinements) {
        const refEnv = new Map(state.env);
        refEnv.set(ref.variable, ref.binding);
        const refState: AnalysisState = { ...state, env: refEnv };
        const facts = extractTrueFacts(ref.predicate, refState);
        state.pathFacts.push(...facts);
    }

    // 4. Assert function preconditions (`pre` contracts)
    for (const contract of fn.contracts) {
        if (contract.kind === "pre" && contract.condition) {
            const facts = extractTrueFacts(contract.condition, state);
            state.pathFacts.push(...facts);
        }
    }

    // 5. Walk function body maintaining path facts and lexical SSA bindings
    walkExprList(fn.body, state, report);
}

// =============================================================================
// Type & Binding Helpers
// =============================================================================

function typeExprToSort(
    type: TypeExpr,
    typeAliases: ReadonlyMap<string, TypeExpr>,
    visited = new Set<string>(),
): TrackedSort {
    switch (type.kind) {
        case "basic":
            switch (type.name) {
                case "Int":
                case "Int64":
                    return "Int";
                case "Float":
                    return "Real";
                case "Bool":
                    return "Bool";
                case "Bytes":
                    return "Bytes";
                default:
                    return "Unknown";
            }
        case "array":
            return "Array";
        case "unit_type":
            return type.base === "Float" ? "Real" : "Int";
        case "refined":
        case "confidence":
        case "provenance":
        case "fresh":
            return typeExprToSort(type.base, typeAliases, visited);
        case "named": {
            if (visited.has(type.name)) return "Unknown";
            const target = typeAliases.get(type.name);
            if (!target) return "Unknown";
            const nextVisited = new Set(visited);
            nextVisited.add(type.name);
            return typeExprToSort(target, typeAliases, nextVisited);
        }
        default:
            return "Unknown";
    }
}

function collectRefinements(
    type: TypeExpr,
    typeAliases: ReadonlyMap<string, TypeExpr>,
    onRefinement: (variable: string, predicate: Expression) => void,
    visited = new Set<string>(),
): void {
    switch (type.kind) {
        case "refined":
            onRefinement(type.variable, type.predicate);
            collectRefinements(type.base, typeAliases, onRefinement, visited);
            break;
        case "confidence":
        case "provenance":
        case "fresh":
            collectRefinements(type.base, typeAliases, onRefinement, visited);
            break;
        case "named": {
            if (visited.has(type.name)) return;
            const target = typeAliases.get(type.name);
            if (!target) return;
            const nextVisited = new Set(visited);
            nextVisited.add(type.name);
            collectRefinements(target, typeAliases, onRefinement, nextVisited);
            break;
        }
        default:
            break;
    }
}

function allocateBinding(name: string, sort: TrackedSort, state: AnalysisState): VarBinding {
    const ssaName = `${name}#${state.nextId.value++}`;
    const { ctx } = state;

    if (sort === "Int") {
        return { ssaName, sort, smtVar: ctx.Int.const(ssaName) };
    }
    if (sort === "Bool") {
        return { ssaName, sort, smtVar: ctx.Bool.const(ssaName) };
    }
    if (sort === "Real") {
        return { ssaName, sort, smtVar: ctx.Real.const(ssaName) };
    }
    if (sort === "Array") {
        const lenVar = ctx.Int.const(`__len_${ssaName}`);
        state.lenInvariants.push(lenVar.ge(ctx.Int.val(0)));
        return { ssaName, sort, lenVar };
    }
    if (sort === "Bytes") {
        const lenVar = ctx.Int.const(`__bytes_len_${ssaName}`);
        state.lenInvariants.push(lenVar.ge(ctx.Int.val(0)));
        return { ssaName, sort, lenVar };
    }
    return { ssaName, sort: "Unknown" };
}

/**
 * Ensure a variable binding has an associated non-negative SMT length variable.
 * Used when an array-typed or untyped variable appears in `array_length(x)` or
 * `array_get(x, i)`.
 */
function ensureLenVar(binding: VarBinding, state: AnalysisState): any {
    if (!binding.lenVar) {
        binding.lenVar = state.ctx.Int.const(`__len_${binding.ssaName}`);
        state.lenInvariants.push(binding.lenVar.ge(state.ctx.Int.val(0)));
    }
    return binding.lenVar;
}

/**
 * Ensure a `Bytes`-typed (or untyped) variable binding has an associated
 * non-negative SMT byte-length variable (`>= 0`).
 */
function ensureBytesLenVar(binding: VarBinding, state: AnalysisState): any {
    if (!binding.lenVar) {
        binding.lenVar = state.ctx.Int.const(`__bytes_len_${binding.ssaName}`);
        state.lenInvariants.push(binding.lenVar.ge(state.ctx.Int.val(0)));
    }
    return binding.lenVar;
}

/**
 * Check whether `startFn` can transitively call `targetFn` within `fnDefs`.
 * Prevents direct or mutual circular postcondition assumptions.
 */
function calleeCanReach(
    fnDefs: ReadonlyMap<string, FunctionDef>,
    startFn: string,
    targetFn: string,
): boolean {
    if (startFn === targetFn) return true;

    const visited = new Set<string>([startFn]);
    const queue: string[] = [startFn];

    while (queue.length > 0) {
        const curName = queue.shift()!;
        const fnDef = fnDefs.get(curName);
        if (!fnDef) continue;

        let reached = false;
        for (const expr of fnDef.body) {
            walkExpression(expr, {
                enter(node) {
                    if (node.kind === "call" && node.fn.kind === "ident") {
                        const next = node.fn.name;
                        if (next === targetFn) {
                            reached = true;
                            return false;
                        }
                        if (!visited.has(next) && fnDefs.has(next)) {
                            visited.add(next);
                            queue.push(next);
                        }
                    }
                },
            });
            if (reached) return true;
        }
    }

    return false;
}

/**
 * Shadow pattern-bound names inside a temporary sort-inference environment.
 */
function shadowPatternNamesInEnv(
    patterns: readonly Pattern[],
    env: Map<string, VarBinding>,
): void {
    for (const pat of patterns) {
        if (pat.kind === "binding") {
            env.set(pat.name, { ssaName: pat.name, sort: "Unknown" });
        } else if (pat.kind === "constructor") {
            shadowPatternNamesInEnv(pat.fields, env);
        }
    }
}

/**
 * Infer the `TrackedSort` of a sequence of expressions without mutating `state`.
 */
function inferExprListSort(
    exprs: readonly Expression[],
    state: AnalysisState,
): TrackedSort {
    if (exprs.length === 0) return "Unknown";
    let curState = state;
    let envCloned = false;
    for (let i = 0; i < exprs.length - 1; i++) {
        const e = exprs[i]!;
        if (e.kind === "let") {
            const sort = e.type
                ? typeExprToSort(e.type, curState.typeAliases)
                : inferExprSort(e.value, curState);
            if (!envCloned) {
                curState = { ...curState, env: new Map(curState.env) };
                envCloned = true;
            }
            curState.env.set(e.name, { ssaName: e.name, sort });
        }
    }
    return inferExprSort(exprs[exprs.length - 1]!, curState);
}

/**
 * Infer the `TrackedSort` of an expression from its syntactic structure,
 * lexical environment, module function return types, and builtin signatures.
 * Used for unannotated `let` bindings so downstream branch guards and callee
 * postconditions are preserved even when the value cannot be inlined to SMT.
 */
function inferExprSort(expr: Expression, state: AnalysisState): TrackedSort {
    switch (expr.kind) {
        case "literal": {
            if (typeof expr.value === "boolean") return "Bool";
            if (typeof expr.value === "number") {
                if (!Number.isFinite(expr.value)) return "Unknown";
                if (expr.type) {
                    const s = typeExprToSort(expr.type, state.typeAliases);
                    if (s !== "Unknown") return s;
                }
                return Number.isInteger(expr.value) ? "Int" : "Real";
            }
            if (typeof expr.value === "string" && expr.type) {
                return typeExprToSort(expr.type, state.typeAliases);
            }
            return "Unknown";
        }

        case "ident":
            return state.env.get(expr.name)?.sort ?? "Unknown";

        case "array":
            return "Array";

        case "unop": {
            if (expr.op === "not") return "Bool";
            if (expr.op === "-") {
                const inner = inferExprSort(expr.operand, state);
                return inner === "Int" || inner === "Real" ? inner : "Unknown";
            }
            return "Unknown";
        }

        case "binop": {
            switch (expr.op) {
                case "==":
                case "!=":
                case "<":
                case ">":
                case "<=":
                case ">=":
                case "and":
                case "or":
                case "implies":
                    return "Bool";
                case "+":
                case "-":
                case "*":
                case "/":
                case "%": {
                    const left = inferExprSort(expr.left, state);
                    const right = inferExprSort(expr.right, state);
                    if (left === "Real" || right === "Real") return "Real";
                    if (left === "Int" || right === "Int") return "Int";
                    return expr.op === "%" ? "Int" : "Unknown";
                }
                default:
                    return "Unknown";
            }
        }

        case "call": {
            if (expr.fn.kind !== "ident") return "Unknown";
            const calleeName = expr.fn.name;
            if (state.env.has(calleeName)) return "Unknown";
            const userFn = state.fnDefs.get(calleeName);
            if (userFn) {
                return userFn.returnType
                    ? typeExprToSort(userFn.returnType, state.typeAliases)
                    : "Unknown";
            }
            if ((calleeName === "unwrapOkOr" || calleeName === "unwrapOr" || calleeName === "unwrapErrOr") && expr.args.length >= 2) {
                return inferExprSort(expr.args[1]!, state);
            }
            if (
                calleeName === "hmac_sha256_prepare"
                || calleeName === "hmac_sha256_sign"
                || calleeName === "hmac_sha256_sign_str"
                || calleeName === "hmac_bytes_raw"
            ) {
                return "Bytes";
            }
            const builtin = BUILTIN_FUNCTIONS.get(calleeName);
            if (builtin) {
                return typeExprToSort(builtin.type.returnType, state.typeAliases);
            }
            return "Unknown";
        }

        case "block":
            return inferExprListSort(expr.body, state);

        case "if": {
            const thenSort = inferExprListSort(expr.then, state);
            if (!expr.else || expr.else.length === 0) return thenSort;
            const elseSort = inferExprListSort(expr.else, state);
            if (thenSort === "Unknown") return elseSort;
            if (elseSort === "Unknown" || elseSort === thenSort) return thenSort;
            return "Unknown";
        }

        case "match": {
            const targetSort = inferExprSort(expr.target, state);
            let agreed: TrackedSort = "Unknown";
            for (const arm of expr.arms) {
                const armEnv = new Map(state.env);
                if (arm.pattern.kind === "binding") {
                    armEnv.set(arm.pattern.name, { ssaName: arm.pattern.name, sort: targetSort });
                } else if (arm.pattern.kind === "constructor") {
                    shadowPatternNamesInEnv(arm.pattern.fields, armEnv);
                }
                const armSort = inferExprListSort(arm.body, { ...state, env: armEnv });
                if (armSort === "Unknown") continue;
                if (agreed === "Unknown") {
                    agreed = armSort;
                } else if (agreed !== armSort) {
                    return "Unknown";
                }
            }
            return agreed;
        }

        default:
            return "Unknown";
    }
}

/**
 * Assert verified postconditions (and return-type refinements) of a non-circular
 * user callee onto `state.pathFacts`, guarded by `calleePres => calleePost`
 * whenever the callee has preconditions or refined parameter types.
 *
 * Soundness guarantees:
 *   - Skips direct and mutual recursion involving `state.currentFnName`.
 *   - Skips if `calleeName` is shadowed in `priorState.env`.
 *   - Skips completely if ANY callee precondition or parameter refinement fails
 *     to translate cleanly to a Bool SMT expression.
 */
function assertCalleePostconditions(
    callExpr: Expression & { kind: "call" },
    resultBinding: VarBinding,
    priorState: AnalysisState,
    state: AnalysisState,
): void {
    if (callExpr.fn.kind !== "ident") return;
    const calleeName = callExpr.fn.name;
    if (priorState.env.has(calleeName)) return;

    const callee = state.fnDefs.get(calleeName);
    if (!callee || callee.params.length !== callExpr.args.length) return;

    // Prevent direct or mutual circular postcondition self-assumption
    if (
        callee.name === state.currentFnName
        || calleeCanReach(state.fnDefs, callee.name, state.currentFnName)
    ) {
        return;
    }

    const postContracts = callee.contracts.filter(c => c.kind === "post" && c.condition);
    const returnRefinements: Array<{ variable: string; predicate: Expression }> = [];
    if (callee.returnType) {
        collectRefinements(callee.returnType, state.typeAliases, (variable, predicate) => {
            returnRefinements.push({ variable, predicate });
        });
    }
    if (postContracts.length === 0 && returnRefinements.length === 0) return;

    // Seed callee environment with module constants, then bind parameters and `result`
    const calleeEnv = new Map<string, VarBinding>(state.constEnv);

    for (let i = 0; i < callee.params.length; i++) {
        const param = callee.params[i]!;
        const arg = callExpr.args[i]!;
        const paramSort = param.type
            ? typeExprToSort(param.type, state.typeAliases)
            : "Unknown";
        const ssaName = `${param.name}#arg${state.nextId.value++}`;

        if (paramSort === "Bytes") {
            const argBytesLen = translateBytesLength(arg, priorState);
            if (argBytesLen !== null) {
                calleeEnv.set(param.name, { ssaName, sort: "Bytes", lenVar: argBytesLen.expr });
            } else {
                calleeEnv.delete(param.name);
            }
        } else if (paramSort === "Array") {
            const argArrLen = translateArrayLength(arg, priorState);
            if (argArrLen !== null) {
                calleeEnv.set(param.name, { ssaName, sort: "Array", lenVar: argArrLen.expr });
            } else {
                calleeEnv.delete(param.name);
            }
        } else if (paramSort === "Int" || paramSort === "Bool" || paramSort === "Real") {
            const argSmt = translateToSmt(arg, priorState);
            if (argSmt !== null && argSmt.sort === paramSort) {
                calleeEnv.set(param.name, { ssaName, sort: paramSort, smtVar: argSmt.expr });
            } else {
                calleeEnv.delete(param.name);
            }
        } else if (param.type === undefined) {
            const argArrLen = translateArrayLength(arg, priorState);
            const argBytesLen = argArrLen === null ? translateBytesLength(arg, priorState) : null;
            const argSmt = translateToSmt(arg, priorState);
            if (argArrLen !== null) {
                calleeEnv.set(param.name, { ssaName, sort: "Array", lenVar: argArrLen.expr });
            } else if (argBytesLen !== null) {
                calleeEnv.set(param.name, { ssaName, sort: "Bytes", lenVar: argBytesLen.expr });
            } else if (argSmt !== null) {
                calleeEnv.set(param.name, { ssaName, sort: argSmt.sort, smtVar: argSmt.expr });
            } else {
                calleeEnv.delete(param.name);
            }
        } else {
            const resolvedParamType = param.type ? resolveTypeAliasLocal(param.type, state.typeAliases) : undefined;
            if (resolvedParamType?.kind === "basic" && resolvedParamType.name === "String") {
                const argStrByteLen = translateKnownStringByteLength(arg, priorState);
                const argStrLen = translateKnownStringLength(arg, priorState);
                if (argStrByteLen !== null || argStrLen !== null) {
                    calleeEnv.set(param.name, {
                        ssaName,
                        sort: "Unknown",
                        ...(argStrByteLen !== null ? { strByteLenVar: argStrByteLen.expr } : {}),
                        ...(argStrLen !== null ? { strLenVar: argStrLen.expr } : {}),
                    });
                } else {
                    calleeEnv.delete(param.name);
                }
            } else {
                calleeEnv.delete(param.name);
            }
        }
    }

    if (resultBinding.sort !== "Unknown") {
        calleeEnv.set("result", resultBinding);
    } else {
        calleeEnv.delete("result");
    }

    // Disallow mutating caller pathFacts while translating callee contracts
    const calleeState: AnalysisState = {
        ...state,
        env: calleeEnv,
        pathFacts: [...state.pathFacts],
        allowAuxFacts: false,
    };

    // Translate ALL callee preconditions; if any cannot be translated cleanly,
    // bail out soundly rather than asserting an unguarded postcondition.
    const preExprs: any[] = [];
    for (const contract of callee.contracts) {
        if (contract.kind !== "pre") continue;
        if (!contract.condition) return;
        const preSmt = translateToSmt(contract.condition, calleeState);
        if (!preSmt || preSmt.sort !== "Bool") return;
        preExprs.push(preSmt.expr);
    }

    for (const param of callee.params) {
        if (!param.type) continue;
        let paramRefOk = true;
        const paramBinding = calleeEnv.get(param.name);
        collectRefinements(param.type, state.typeAliases, (variable, predicate) => {
            if (!paramRefOk) return;
            const refEnv = new Map(calleeEnv);
            if (paramBinding) {
                refEnv.set(variable, paramBinding);
            } else {
                refEnv.delete(variable);
            }
            const refState: AnalysisState = { ...calleeState, env: refEnv };
            const refSmt = translateToSmt(predicate, refState);
            if (!refSmt || refSmt.sort !== "Bool") {
                paramRefOk = false;
                return;
            }
            preExprs.push(refSmt.expr);
        });
        if (!paramRefOk) return;
    }

    const preConj = preExprs.length === 0
        ? null
        : preExprs.length === 1
            ? preExprs[0]
            : state.ctx.And(...preExprs);

    for (const contract of postContracts) {
        const postFacts = extractTrueFacts(contract.condition!, calleeState);
        for (const fact of postFacts) {
            state.pathFacts.push(preConj !== null ? state.ctx.Implies(preConj, fact) : fact);
        }
    }

    if (resultBinding.sort !== "Unknown") {
        for (const ref of returnRefinements) {
            const refEnv = new Map(calleeEnv);
            refEnv.set(ref.variable, resultBinding);
            const refState: AnalysisState = { ...calleeState, env: refEnv };
            const refFacts = extractTrueFacts(ref.predicate, refState);
            for (const fact of refFacts) {
                state.pathFacts.push(preConj !== null ? state.ctx.Implies(preConj, fact) : fact);
            }
        }
    }
}

/**
 * Bind a new SSA variable for `name` from a value expression (used for `let`
 * and module `const`). Evaluates `value` in the current `state` BEFORE updating
 * `state.env` so self-shadowing (`let x = x + 1`) references the prior binding.
 */
function bindValue(
    name: string,
    declaredType: TypeExpr | undefined,
    value: Expression,
    state: AnalysisState,
): void {
    const priorEnv = new Map(state.env);
    const priorState: AnalysisState = { ...state, env: priorEnv };

    const smtVal = translateToSmt(value, priorState);
    const arrLen = translateArrayLength(value, priorState);
    const bytesLen = arrLen === null ? translateBytesLength(value, priorState) : null;

    const declaredSort = declaredType
        ? typeExprToSort(declaredType, state.typeAliases)
        : "Unknown";

    let sort: TrackedSort;
    if (declaredSort !== "Unknown") {
        sort = declaredSort;
    } else if (arrLen !== null) {
        sort = "Array";
    } else if (bytesLen !== null) {
        sort = "Bytes";
    } else if (smtVal !== null) {
        sort = smtVal.sort;
    } else {
        sort = inferExprSort(value, priorState);
    }

    const binding = allocateBinding(name, sort, state);
    state.env.set(name, binding);

    if (smtVal !== null && binding.smtVar !== undefined && smtVal.sort === binding.sort) {
        state.pathFacts.push(binding.smtVar.eq(smtVal.expr));
    } else if (smtVal === null && binding.sort === "Bool" && binding.smtVar !== undefined) {
        const condState: AnalysisState = { ...priorState, allowAuxFacts: false };
        for (const fact of extractTrueFacts(value, condState)) {
            state.pathFacts.push(state.ctx.Implies(binding.smtVar, fact));
        }
        for (const fact of extractFalseFacts(value, condState)) {
            state.pathFacts.push(state.ctx.Implies(state.ctx.Not(binding.smtVar), fact));
        }
    }

    if (arrLen !== null && binding.sort !== "Bytes") {
        const lenVar = ensureLenVar(binding, state);
        state.pathFacts.push(lenVar.eq(arrLen.expr));
    }

    if (bytesLen !== null && binding.sort !== "Array") {
        const lenVar = ensureBytesLenVar(binding, state);
        state.pathFacts.push(lenVar.eq(bytesLen.expr));
    }

    if (binding.sort === "Unknown") {
        if (value.kind === "literal" && typeof value.value === "string") {
            binding.strByteLenVar = state.ctx.Int.val(utf8ByteLength(value.value));
            binding.strLenVar = state.ctx.Int.val(value.value.length);
        } else if (value.kind === "ident") {
            const srcBinding = priorState.env.get(value.name);
            if (srcBinding?.strByteLenVar !== undefined) {
                binding.strByteLenVar = srcBinding.strByteLenVar;
            }
            if (srcBinding?.strLenVar !== undefined) {
                binding.strLenVar = srcBinding.strLenVar;
            }
        } else {
            const strByteLen = translateKnownStringByteLength(value, priorState);
            if (strByteLen !== null) {
                binding.strByteLenVar = strByteLen.expr;
            }
            if (
                value.kind === "call"
                && value.fn.kind === "ident"
                && value.args.length === 1
                && !priorState.env.has(value.fn.name)
                && !priorState.fnDefs.has(value.fn.name)
            ) {
                if (value.fn.name === "sha256" || value.fn.name === "sha256_bytes") {
                    binding.strLenVar = state.ctx.Int.val(64);
                } else if (value.fn.name === "md5") {
                    binding.strLenVar = state.ctx.Int.val(32);
                }
            }
        }
    }

    if (value.kind === "call" && value.fn.kind === "ident") {
        assertCalleePostconditions(value, binding, priorState, state);
    }

    if (declaredType) {
        collectRefinements(declaredType, state.typeAliases, (variable, predicate) => {
            const refEnv = new Map(state.env);
            refEnv.set(variable, binding);
            const refState: AnalysisState = { ...state, env: refEnv };
            state.pathFacts.push(...extractTrueFacts(predicate, refState));
        });
    }
}

// =============================================================================
// AST Path-Sensitive Walker
// =============================================================================

function walkExprList(
    exprs: readonly Expression[],
    state: AnalysisState,
    report: ProvenSafeReport,
): void {
    for (const expr of exprs) {
        walkExpr(expr, state, report);
    }
}

function walkExpr(
    expr: Expression,
    state: AnalysisState,
    report: ProvenSafeReport,
): void {
    switch (expr.kind) {
        case "literal":
        case "ident":
            return;

        case "unop":
            walkExpr(expr.operand, state, report);
            return;

        case "binop": {
            walkExpr(expr.left, state, report);

            if (expr.op === "and" || expr.op === "implies") {
                const factState: AnalysisState = { ...state, allowAuxFacts: false };
                const leftTrueFacts = extractTrueFacts(expr.left, factState);
                const rightState: AnalysisState = leftTrueFacts.length > 0
                    ? {
                        ...state,
                        env: new Map(state.env),
                        pathFacts: [...state.pathFacts, ...leftTrueFacts],
                    }
                    : state;
                walkExpr(expr.right, rightState, report);
                return;
            }

            if (expr.op === "or") {
                const factState: AnalysisState = { ...state, allowAuxFacts: false };
                const leftFalseFacts = extractFalseFacts(expr.left, factState);
                const rightState: AnalysisState = leftFalseFacts.length > 0
                    ? {
                        ...state,
                        env: new Map(state.env),
                        pathFacts: [...state.pathFacts, ...leftFalseFacts],
                    }
                    : state;
                walkExpr(expr.right, rightState, report);
                return;
            }

            walkExpr(expr.right, state, report);

            if (expr.op === "/" || expr.op === "%") {
                report.totalChecked++;
                if (isDivisorProvenNonZero(expr.right, state)) {
                    report.provenDivIds.add(expr.id);
                }
            }
            return;
        }

        case "call": {
            walkExpr(expr.fn, state, report);
            for (const arg of expr.args) {
                walkExpr(arg, state, report);
            }

            if (
                expr.fn.kind === "ident"
                && expr.fn.name === "array_get"
                && expr.args.length === 2
            ) {
                report.totalChecked++;
                if (isArrayGetProvenInBounds(expr.args[0]!, expr.args[1]!, state)) {
                    report.provenArrayGetIds.add(expr.id);
                }
            }

            if (
                expr.fn.kind === "ident"
                && expr.fn.name === "array_set"
                && expr.args.length === 3
                && isArrayGetProvenInBounds(expr.args[0]!, expr.args[1]!, state)
            ) {
                report.provenArraySetIds.add(expr.id);
            }

            if (expr.fn.kind === "ident" && expr.args.length === 2) {
                const bytesWidth = BYTES_AT_WIDTHS.get(expr.fn.name);
                if (bytesWidth !== undefined) {
                    report.totalChecked++;
                    if (isBytesAtProvenInBounds(expr.args[0]!, expr.args[1]!, state, bytesWidth)) {
                        report.provenBytesAtIds.add(expr.id);
                    }
                } else if (
                    expr.fn.name === "string_byte_at"
                    && !state.env.has("string_byte_at")
                    && !state.fnDefs.has("string_byte_at")
                ) {
                    report.totalChecked++;
                    if (isStringByteAtProvenInBounds(expr.args[0]!, expr.args[1]!, state)) {
                        report.provenBytesAtIds.add(expr.id);
                    }
                }
            }
            return;
        }

        case "if": {
            walkExpr(expr.condition, state, report);

            const trueFacts = extractTrueFacts(expr.condition, state);
            const thenState: AnalysisState = {
                ...state,
                env: new Map(state.env),
                pathFacts: [...state.pathFacts, ...trueFacts],
            };
            walkExprList(expr.then, thenState, report);

            if (expr.else && expr.else.length > 0) {
                const falseFacts = extractFalseFacts(expr.condition, state);
                const elseState: AnalysisState = {
                    ...state,
                    env: new Map(state.env),
                    pathFacts: [...state.pathFacts, ...falseFacts],
                };
                walkExprList(expr.else, elseState, report);
            }
            return;
        }

        case "let": {
            walkExpr(expr.value, state, report);
            bindValue(expr.name, expr.type, expr.value, state);
            return;
        }

        case "block": {
            const blockState: AnalysisState = {
                ...state,
                env: new Map(state.env),
                pathFacts: [...state.pathFacts],
            };
            walkExprList(expr.body, blockState, report);
            return;
        }

        case "match": {
            walkExpr(expr.target, state, report);
            const targetSmt = translateToSmt(expr.target, state);
            const targetArrLen = translateArrayLength(expr.target, state);
            const targetBytesLen = targetArrLen === null ? translateBytesLength(expr.target, state) : null;
            const priorNegations: any[] = [];

            for (const arm of expr.arms) {
                const armState: AnalysisState = {
                    ...state,
                    env: new Map(state.env),
                    pathFacts: [...state.pathFacts, ...priorNegations],
                };

                if (arm.pattern.kind === "literal_pattern") {
                    const litSmt = translateLiteralValue(arm.pattern.value, state.ctx);
                    if (targetSmt && litSmt && targetSmt.sort === litSmt.sort) {
                        armState.pathFacts.push(targetSmt.expr.eq(litSmt.expr));
                        priorNegations.push(targetSmt.expr.neq(litSmt.expr));
                    }
                } else if (arm.pattern.kind === "binding") {
                    const sort: TrackedSort = targetArrLen !== null
                        ? "Array"
                        : targetBytesLen !== null
                            ? "Bytes"
                            : targetSmt !== null
                                ? targetSmt.sort
                                : inferExprSort(expr.target, state);
                    const binding = allocateBinding(arm.pattern.name, sort, armState);
                    armState.env.set(arm.pattern.name, binding);
                    if (targetSmt && binding.smtVar !== undefined && targetSmt.sort === binding.sort) {
                        armState.pathFacts.push(binding.smtVar.eq(targetSmt.expr));
                    }
                    if (targetArrLen !== null) {
                        const lenVar = ensureLenVar(binding, armState);
                        armState.pathFacts.push(lenVar.eq(targetArrLen.expr));
                    } else if (targetBytesLen !== null) {
                        const lenVar = ensureBytesLenVar(binding, armState);
                        armState.pathFacts.push(lenVar.eq(targetBytesLen.expr));
                    }
                } else if (arm.pattern.kind === "constructor") {
                    bindPatternShadowVars(arm.pattern.fields, armState);
                }

                walkExprList(arm.body, armState, report);
            }
            return;
        }

        case "lambda": {
            const lambdaState: AnalysisState = {
                ...state,
                env: new Map(state.env),
                pathFacts: [...state.pathFacts],
            };
            for (const p of expr.params) {
                const sort = p.type ? typeExprToSort(p.type, state.typeAliases) : "Unknown";
                const binding = allocateBinding(p.name, sort, lambdaState);
                lambdaState.env.set(p.name, binding);
                if (p.type) {
                    collectRefinements(p.type, state.typeAliases, (variable, predicate) => {
                        const refEnv = new Map(lambdaState.env);
                        refEnv.set(variable, binding);
                        const refState: AnalysisState = { ...lambdaState, env: refEnv };
                        lambdaState.pathFacts.push(...extractTrueFacts(predicate, refState));
                    });
                }
            }
            walkExprList(expr.body, lambdaState, report);
            return;
        }

        case "array":
        case "tuple_expr":
            walkExprList(expr.elements, state, report);
            return;

        case "record_expr":
        case "enum_constructor":
            for (const f of expr.fields) {
                walkExpr(f.value, state, report);
            }
            return;

        case "access":
            walkExpr(expr.target, state, report);
            return;

        case "string_interp":
            walkExprList(expr.parts, state, report);
            return;

        case "tool_call":
            for (const a of expr.args) {
                walkExpr(a.value, state, report);
            }
            if (expr.fallback) {
                walkExpr(expr.fallback, state, report);
            }
            return;

        case "forall":
        case "exists":
            return;
    }
}

/**
 * Shadow any variable names bound inside a constructor pattern with fresh
 * unconstrained SSA variables so outer facts can never leak onto pattern vars.
 */
function bindPatternShadowVars(patterns: readonly Pattern[], state: AnalysisState): void {
    for (const pat of patterns) {
        if (pat.kind === "binding") {
            const binding = allocateBinding(pat.name, "Unknown", state);
            state.env.set(pat.name, binding);
        } else if (pat.kind === "constructor") {
            bindPatternShadowVars(pat.fields, state);
        }
    }
}

// =============================================================================
// Safety Proof Obligations
// =============================================================================

/**
 * Prove `0 <= idx && idx < array_length(arr)` under `state.pathFacts`.
 * Checks both `UNSAT(facts ∧ idx < 0)` and `UNSAT(facts ∧ idx >= len)`.
 */
function isArrayGetProvenInBounds(
    arrExpr: Expression,
    idxExpr: Expression,
    state: AnalysisState,
): boolean {
    const queryState: AnalysisState = { ...state, pathFacts: [...state.pathFacts] };
    const lenSmt = translateArrayLength(arrExpr, queryState);
    if (!lenSmt) return false;

    const idxSmt = translateToSmt(idxExpr, queryState);
    if (!idxSmt || idxSmt.sort !== "Int") return false;

    const zero = queryState.ctx.Int.val(0);
    // Both lower bound (0 <= idx) and upper bound (idx < len) must be proven unsat when negated
    if (!isNegatedObligationUnsat(queryState, idxSmt.expr.lt(zero))) {
        return false;
    }
    return isNegatedObligationUnsat(queryState, idxSmt.expr.ge(lenSmt.expr));
}

/**
 * Prove `0 <= idx && idx + width <= bytes_length(buf)` under `state.pathFacts`.
 * Checks both `UNSAT(facts ∧ idx < 0)` and `UNSAT(facts ∧ idx + width > len)`
 * (simplified to `idx >= len` when `width === 1`).
 */
function isBytesAtProvenInBounds(
    bytesExpr: Expression,
    idxExpr: Expression,
    state: AnalysisState,
    width = 1,
): boolean {
    const queryState: AnalysisState = { ...state, pathFacts: [...state.pathFacts] };
    const lenSmt = translateBytesLength(bytesExpr, queryState);
    if (!lenSmt) return false;

    const idxSmt = translateToSmt(idxExpr, queryState);
    if (!idxSmt || idxSmt.sort !== "Int") return false;

    const zero = queryState.ctx.Int.val(0);
    if (!isNegatedObligationUnsat(queryState, idxSmt.expr.lt(zero))) {
        return false;
    }
    const negatedUpper = width === 1
        ? idxSmt.expr.ge(lenSmt.expr)
        : idxSmt.expr.add(queryState.ctx.Int.val(width)).gt(lenSmt.expr);
    return isNegatedObligationUnsat(queryState, negatedUpper);
}

/**
 * Prove `0 <= idx && idx < string_byte_length(s)` under `state.pathFacts`.
 * Checks both `UNSAT(facts ∧ idx < 0)` and `UNSAT(facts ∧ idx >= byteLen)`.
 * Because `string_length(s) <= string_byte_length(s)` is enforced for all UTF-8
 * strings, guards on either `string_byte_length(s)` or `string_length(s)` discharge this.
 */
function isStringByteAtProvenInBounds(
    strExpr: Expression,
    idxExpr: Expression,
    state: AnalysisState,
): boolean {
    const queryState: AnalysisState = { ...state, pathFacts: [...state.pathFacts] };
    const lenSmt = translateKnownStringByteLength(strExpr, queryState);
    if (!lenSmt) return false;

    const idxSmt = translateToSmt(idxExpr, queryState);
    if (!idxSmt || idxSmt.sort !== "Int") return false;

    const zero = queryState.ctx.Int.val(0);
    if (!isNegatedObligationUnsat(queryState, idxSmt.expr.lt(zero))) {
        return false;
    }
    return isNegatedObligationUnsat(queryState, idxSmt.expr.ge(lenSmt.expr));
}

/**
 * Prove `divisor != 0` under `state.pathFacts` by proving `UNSAT(facts ∧ divisor == 0)`.
 */
function isDivisorProvenNonZero(
    divisorExpr: Expression,
    state: AnalysisState,
): boolean {
    const queryState: AnalysisState = { ...state, pathFacts: [...state.pathFacts] };
    const divSmt = translateToSmt(divisorExpr, queryState);
    if (!divSmt) return false;

    if (divSmt.sort === "Int") {
        if (isNegatedObligationUnsat(queryState, divSmt.expr.eq(queryState.ctx.Int.val(0)))) {
            return true;
        }
        const exactState: AnalysisState = { ...state, pathFacts: [...state.pathFacts], allowAuxFacts: false };
        const exactSmt = translateToSmt(divisorExpr, exactState);
        return exactSmt !== null
            && exactSmt.sort === "Int"
            && isNegatedObligationUnsat(exactState, exactSmt.expr.eq(exactState.ctx.Int.val(0)));
    }
    if (divSmt.sort === "Real") {
        return isNegatedObligationUnsat(queryState, divSmt.expr.eq(queryState.ctx.Real.val(0)));
    }
    return false;
}

/**
 * Run the sound built-in solver synchronously on `lenInvariants ∧ pathFacts ∧ negatedGoal`.
 * Returns `true` ONLY if the solver proves `"unsat"`.
 */
function isNegatedObligationUnsat(state: AnalysisState, negatedGoal: any): boolean {
    try {
        const solver = new state.ctx.Solver();
        for (const inv of state.lenInvariants) {
            solver.add(inv);
        }
        for (const fact of state.pathFacts) {
            solver.add(fact);
        }
        solver.add(negatedGoal);
        const status = solver.checkSync ? solver.checkSync() : "unknown";
        return status === "unsat";
    } catch {
        return false;
    }
}

// =============================================================================
// Path-Fact Extraction (Branch Guards & Preconditions)
// =============================================================================

/**
 * Extract SMT boolean facts guaranteed when `cond` is `true`.
 * Conjunctions (`A and B`) are flattened so every translatable conjunct is kept
 * even when another conjunct is unmodeled.
 */
function extractTrueFacts(cond: Expression, state: AnalysisState): any[] {
    if (cond.kind === "binop" && cond.op === "and") {
        const leftFacts = extractTrueFacts(cond.left, state);
        const rightState: AnalysisState = leftFacts.length > 0
            ? { ...state, pathFacts: [...state.pathFacts, ...leftFacts], allowAuxFacts: false }
            : state;
        return [
            ...leftFacts,
            ...extractTrueFacts(cond.right, rightState),
        ];
    }
    if (cond.kind === "unop" && cond.op === "not") {
        return extractFalseFacts(cond.operand, state);
    }
    if (cond.kind === "binop" && (cond.op === "==" || cond.op === "!=")) {
        if (cond.right.kind === "literal" && typeof cond.right.value === "boolean") {
            const expectTrue = cond.op === "==" ? cond.right.value : !cond.right.value;
            return expectTrue
                ? extractTrueFacts(cond.left, state)
                : extractFalseFacts(cond.left, state);
        }
        if (cond.left.kind === "literal" && typeof cond.left.value === "boolean") {
            const expectTrue = cond.op === "==" ? cond.left.value : !cond.left.value;
            return expectTrue
                ? extractTrueFacts(cond.right, state)
                : extractFalseFacts(cond.right, state);
        }
    }
    const smt = translateToSmt(cond, state);
    if (smt && smt.sort === "Bool") {
        return [smt.expr];
    }
    return [];
}

/**
 * Extract SMT boolean facts guaranteed when `cond` is `false`.
 * Disjunctions (`A or B`) are flattened via De Morgan (`not A` and `not B`),
 * and implications (`A implies B`) via `A and not B`.
 * Conjunctions (`A and B`) require the ENTIRE conjunction to translate cleanly
 * so a single conjunct is never falsely negated in an `else` branch.
 */
function extractFalseFacts(cond: Expression, state: AnalysisState): any[] {
    if (cond.kind === "binop" && cond.op === "or") {
        const leftFacts = extractFalseFacts(cond.left, state);
        const rightState: AnalysisState = leftFacts.length > 0
            ? { ...state, pathFacts: [...state.pathFacts, ...leftFacts], allowAuxFacts: false }
            : state;
        return [
            ...leftFacts,
            ...extractFalseFacts(cond.right, rightState),
        ];
    }
    if (cond.kind === "binop" && cond.op === "implies") {
        const leftFacts = extractTrueFacts(cond.left, state);
        const rightState: AnalysisState = leftFacts.length > 0
            ? { ...state, pathFacts: [...state.pathFacts, ...leftFacts], allowAuxFacts: false }
            : state;
        return [
            ...leftFacts,
            ...extractFalseFacts(cond.right, rightState),
        ];
    }
    if (cond.kind === "unop" && cond.op === "not") {
        return extractTrueFacts(cond.operand, state);
    }
    if (cond.kind === "binop" && (cond.op === "==" || cond.op === "!=")) {
        if (cond.right.kind === "literal" && typeof cond.right.value === "boolean") {
            const expectTrue = cond.op === "==" ? !cond.right.value : cond.right.value;
            return expectTrue
                ? extractTrueFacts(cond.left, state)
                : extractFalseFacts(cond.left, state);
        }
        if (cond.left.kind === "literal" && typeof cond.left.value === "boolean") {
            const expectTrue = cond.op === "==" ? !cond.left.value : cond.left.value;
            return expectTrue
                ? extractTrueFacts(cond.right, state)
                : extractFalseFacts(cond.right, state);
        }
    }
    const smt = translateToSmt(cond, state);
    if (smt && smt.sort === "Bool") {
        return [state.ctx.Not(smt.expr)];
    }
    return [];
}

// =============================================================================
// Expression & Array-Length SMT Translation
// =============================================================================

function translateLiteralValue(
    value: number | string | boolean,
    ctx: SolverContext,
    declaredType?: TypeExpr,
): SmtExpr | null {
    if (typeof value === "boolean") {
        return { expr: ctx.Bool.val(value), sort: "Bool" };
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value)) return null;
        if (declaredType?.kind === "basic" && declaredType.name === "Float") {
            return { expr: ctx.Real.val(value), sort: "Real" };
        }
        if (Number.isInteger(value)) {
            return { expr: ctx.Int.val(value), sort: "Int" };
        }
        return { expr: ctx.Real.val(value), sort: "Real" };
    }
    return null;
}

/**
 * Translate the length of an array expression into an `Int` SMT expression.
 * Returns `null` if the expression's array length cannot be soundly represented.
 */
function translateArrayLength(expr: Expression, state: AnalysisState): SmtExpr | null {
    const { ctx } = state;

    if (expr.kind === "array") {
        return { expr: ctx.Int.val(expr.elements.length), sort: "Int" };
    }

    if (expr.kind === "ident") {
        const binding = state.env.get(expr.name);
        if (!binding || binding.sort === "Bytes") return null;
        return { expr: ensureLenVar(binding, state), sort: "Int" };
    }

    if (expr.kind === "call" && expr.fn.kind === "ident") {
        const name = expr.fn.name;
        if (name === "bytes_to_array" && expr.args.length === 1) {
            return translateBytesLength(expr.args[0]!, state);
        }
        if (name === "array_push" && expr.args.length === 2) {
            const base = translateArrayLength(expr.args[0]!, state);
            return base ? { expr: base.expr.add(ctx.Int.val(1)), sort: "Int" } : null;
        }
        if (name === "array_set" && expr.args.length === 3) {
            return translateArrayLength(expr.args[0]!, state);
        }
        if (name === "array_reverse" && expr.args.length === 1) {
            return translateArrayLength(expr.args[0]!, state);
        }
        if (name === "array_concat" && expr.args.length === 2) {
            const left = translateArrayLength(expr.args[0]!, state);
            const right = translateArrayLength(expr.args[1]!, state);
            return left && right ? { expr: left.expr.add(right.expr), sort: "Int" } : null;
        }
        if (name === "array_pop" && expr.args.length === 1) {
            const base = translateArrayLength(expr.args[0]!, state);
            if (!base) return null;
            const zero = ctx.Int.val(0);
            return {
                expr: ctx.If(base.expr.gt(zero), base.expr.sub(ctx.Int.val(1)), zero),
                sort: "Int",
            };
        }
    }

    return null;
}

/** Pure-JS UTF-8 byte length of a string literal (Node/browser/QuickJS compatible). */
function utf8ByteLength(str: string): number {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
            const next = str.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i++;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/** Exact raw output length in bytes for literal `hmac_bytes_raw` algorithm names. */
function hmacBytesRawLiteralLength(algo: string): 32 | 16 | 0 {
    if (/^[sS][hH][aA]-?256$/.test(algo)) return 32;
    if (/^[mM][dD]5$/.test(algo)) return 16;
    return 0;
}

/**
 * Translate the byte length of a `Bytes` expression into an `Int` SMT expression.
 * Returns `null` if the expression's byte length cannot be soundly represented.
 */
function translateBytesLength(expr: Expression, state: AnalysisState): SmtExpr | null {
    const { ctx } = state;

    if (expr.kind === "ident") {
        const binding = state.env.get(expr.name);
        if (
            !binding
            || binding.sort === "Array"
            || binding.sort === "Int"
            || binding.sort === "Bool"
            || binding.sort === "Real"
        ) {
            return null;
        }
        return { expr: ensureBytesLenVar(binding, state), sort: "Int" };
    }

    if (expr.kind === "call" && expr.fn.kind === "ident") {
        const name = expr.fn.name;
        if (name === "bytes_empty" && expr.args.length === 0) {
            return { expr: ctx.Int.val(0), sort: "Int" };
        }
        if (name === "bytes_append" && expr.args.length === 2) {
            const left = translateBytesLength(expr.args[0]!, state);
            const right = translateBytesLength(expr.args[1]!, state);
            return left && right ? { expr: left.expr.add(right.expr), sort: "Int" } : null;
        }
        if (name === "bytes_slice" && expr.args.length === 3) {
            const base = translateBytesLength(expr.args[0]!, state);
            if (!base) return null;
            const zero = ctx.Int.val(0);
            const startSmt = translateToSmt(expr.args[1]!, state);
            const endSmt = translateToSmt(expr.args[2]!, state);
            if (startSmt?.sort === "Int" && endSmt?.sort === "Int") {
                if (expr.args[1]!.kind === "literal" && expr.args[1]!.value === 0) {
                    return {
                        expr: ctx.If(endSmt.expr.lt(zero), zero, ctx.If(endSmt.expr.gt(base.expr), base.expr, endSmt.expr)),
                        sort: "Int",
                    };
                }
                if (state.allowAuxFacts !== false) {
                    const id = state.nextId.value++;
                    const sVar = ctx.Int.const(`__bslice_s_${id}`);
                    const eVar = ctx.Int.const(`__bslice_e_${id}`);
                    state.pathFacts.push(
                        sVar.eq(ctx.If(startSmt.expr.lt(zero), zero, ctx.If(startSmt.expr.gt(base.expr), base.expr, startSmt.expr))),
                        eVar.eq(ctx.If(endSmt.expr.lt(zero), zero, ctx.If(endSmt.expr.gt(base.expr), base.expr, endSmt.expr))),
                    );
                    return { expr: ctx.If(eVar.ge(sVar), eVar.sub(sVar), zero), sort: "Int" };
                }
                const sClamped = ctx.If(startSmt.expr.lt(zero), zero, ctx.If(startSmt.expr.gt(base.expr), base.expr, startSmt.expr));
                const eClamped = ctx.If(endSmt.expr.lt(zero), zero, ctx.If(endSmt.expr.gt(base.expr), base.expr, endSmt.expr));
                return { expr: ctx.If(eClamped.ge(sClamped), eClamped.sub(sClamped), zero), sort: "Int" };
            }
            if (state.allowAuxFacts !== false) {
                const sliceLen = ctx.Int.const(`__bytes_slice_len_${state.nextId.value++}`);
                state.pathFacts.push(sliceLen.ge(zero), sliceLen.le(base.expr));
                return { expr: sliceLen, sort: "Int" };
            }
            return null;
        }
        if (name === "bytes_from_array" && expr.args.length === 1) {
            return translateArrayLength(expr.args[0]!, state);
        }
        if (name === "string_to_bytes" && expr.args.length === 1) {
            const strByteLen = translateStringByteLength(expr.args[0]!, state);
            if (strByteLen !== null) return strByteLen;
            if (state.allowAuxFacts !== false) {
                const lenVar = ctx.Int.const(`__str_to_bytes_len_${state.nextId.value++}`);
                state.lenInvariants.push(lenVar.ge(ctx.Int.val(0)));
                return { expr: lenVar, sort: "Int" };
            }
            return null;
        }
        if (name === "hmac_sha256_prepare" && expr.args.length === 1) {
            return { expr: ctx.Int.val(64), sort: "Int" };
        }
        if (
            (name === "hmac_sha256_sign" || name === "hmac_sha256_sign_str")
            && expr.args.length === 2
        ) {
            const keyLen = translateBytesLength(expr.args[0]!, state);
            const zero = ctx.Int.val(0);
            if (keyLen !== null) {
                return {
                    expr: ctx.If(keyLen.expr.eq(ctx.Int.val(64)), ctx.Int.val(32), zero),
                    sort: "Int",
                };
            }
            if (state.allowAuxFacts !== false) {
                const lenVar = ctx.Int.const(`__hmac_sha256_sign_len_${state.nextId.value++}`);
                state.lenInvariants.push(
                    lenVar.ge(zero),
                    lenVar.le(ctx.Int.val(32)),
                    ctx.Or(lenVar.eq(zero), lenVar.eq(ctx.Int.val(32))),
                );
                return { expr: lenVar, sort: "Int" };
            }
            return null;
        }
        if (name === "hmac_bytes_raw" && expr.args.length === 3) {
            const algoArg = expr.args[0]!;
            if (algoArg.kind === "literal" && typeof algoArg.value === "string") {
                return { expr: ctx.Int.val(hmacBytesRawLiteralLength(algoArg.value)), sort: "Int" };
            }
            if (state.allowAuxFacts !== false) {
                const zero = ctx.Int.val(0);
                const lenVar = ctx.Int.const(`__hmac_bytes_len_${state.nextId.value++}`);
                state.lenInvariants.push(
                    lenVar.ge(zero),
                    lenVar.le(ctx.Int.val(32)),
                    ctx.Or(lenVar.eq(zero), lenVar.eq(ctx.Int.val(16)), lenVar.eq(ctx.Int.val(32))),
                );
                return { expr: lenVar, sort: "Int" };
            }
            return null;
        }
    }

    if (expr.kind === "if" && expr.else && expr.else.length > 0) {
        const cond = translateToSmt(expr.condition, state);
        if (!cond || cond.sort !== "Bool") return null;
        const thenState: AnalysisState = {
            ...state,
            env: new Map(state.env),
            pathFacts: [...state.pathFacts, cond.expr],
            allowAuxFacts: false,
        };
        const elseState: AnalysisState = {
            ...state,
            env: new Map(state.env),
            pathFacts: [...state.pathFacts, ctx.Not(cond.expr)],
            allowAuxFacts: false,
        };
        const thenLen = translateExprListBytesLength(expr.then, thenState);
        const elseLen = translateExprListBytesLength(expr.else, elseState);
        if (!thenLen || !elseLen) return null;
        return { expr: ctx.If(cond.expr, thenLen.expr, elseLen.expr), sort: "Int" };
    }

    if (expr.kind === "block") {
        const blockState: AnalysisState = {
            ...state,
            env: new Map(state.env),
            pathFacts: [...state.pathFacts],
            allowAuxFacts: false,
        };
        return translateExprListBytesLength(expr.body, blockState);
    }

    return null;
}

function translateExprListBytesLength(exprs: readonly Expression[], state: AnalysisState): SmtExpr | null {
    if (exprs.length === 0) return null;
    for (let i = 0; i < exprs.length - 1; i++) {
        const e = exprs[i]!;
        if (e.kind === "let") {
            const smtVal = translateToSmt(e.value, state);
            const arrLen = translateArrayLength(e.value, state);
            const bytesLen = arrLen === null ? translateBytesLength(e.value, state) : null;
            const ssaName = `${e.name}#${state.nextId.value++}`;
            if (smtVal !== null) {
                state.env.set(e.name, {
                    ssaName,
                    sort: smtVal.sort,
                    smtVar: smtVal.expr,
                });
            } else if (arrLen !== null) {
                state.env.set(e.name, { ssaName, sort: "Array", lenVar: arrLen.expr });
            } else if (bytesLen !== null) {
                state.env.set(e.name, { ssaName, sort: "Bytes", lenVar: bytesLen.expr });
            } else {
                state.env.set(e.name, { ssaName, sort: "Unknown" });
            }
        }
    }
    return translateBytesLength(exprs[exprs.length - 1]!, state);
}

/**
 * Translate an Edict AST expression into a typed SMT expression for the
 * sound built-in solver. Returns `null` for any unsupported or unknown node.
 */
function translateToSmt(expr: Expression, state: AnalysisState): SmtExpr | null {
    const { ctx } = state;

    switch (expr.kind) {
        case "literal":
            return translateLiteralValue(expr.value, ctx, expr.type);

        case "ident": {
            const binding = state.env.get(expr.name);
            if (!binding || binding.smtVar === undefined) return null;
            if (binding.sort === "Int" || binding.sort === "Bool" || binding.sort === "Real") {
                return { expr: binding.smtVar, sort: binding.sort };
            }
            return null;
        }

        case "unop": {
            const inner = translateToSmt(expr.operand, state);
            if (!inner) return null;
            if (expr.op === "not") {
                return inner.sort === "Bool"
                    ? { expr: ctx.Not(inner.expr), sort: "Bool" }
                    : null;
            }
            if (expr.op === "-") {
                return inner.sort === "Int" || inner.sort === "Real"
                    ? { expr: inner.expr.neg(), sort: inner.sort }
                    : null;
            }
            return null;
        }

        case "binop": {
            if (expr.op === "and" || expr.op === "or" || expr.op === "implies") {
                const left = translateToSmt(expr.left, state);
                if (!left || left.sort !== "Bool") return null;
                const rhsFact = expr.op === "or" ? ctx.Not(left.expr) : left.expr;
                const rightState: AnalysisState = {
                    ...state,
                    pathFacts: [...state.pathFacts, rhsFact],
                    allowAuxFacts: false,
                };
                const right = translateToSmt(expr.right, rightState);
                if (!right || right.sort !== "Bool") return null;
                const boolExpr = expr.op === "and"
                    ? ctx.And(left.expr, right.expr)
                    : expr.op === "or"
                        ? ctx.Or(left.expr, right.expr)
                        : ctx.Implies(left.expr, right.expr);
                return { expr: boolExpr, sort: "Bool" };
            }

            const left = translateToSmt(expr.left, state);
            const right = translateToSmt(expr.right, state);
            if (!left || !right) return null;

            const isNumeric = (s: SmtSort): boolean => s === "Int" || s === "Real";

            switch (expr.op) {
                case "+":
                case "-":
                case "*": {
                    if (!isNumeric(left.sort) || !isNumeric(right.sort)) return null;
                    const resSort: SmtSort = left.sort === "Real" || right.sort === "Real" ? "Real" : "Int";
                    const resExpr = expr.op === "+"
                        ? left.expr.add(right.expr)
                        : expr.op === "-"
                            ? left.expr.sub(right.expr)
                            : left.expr.mul(right.expr);
                    return { expr: resExpr, sort: resSort };
                }

                case "/": {
                    if (!isNumeric(left.sort) || !isNumeric(right.sort)) return null;
                    const resSort: SmtSort = left.sort === "Real" || right.sort === "Real" ? "Real" : "Int";
                    if (resSort === "Real") {
                        // Only translate division when divisor != 0 is proven
                        if (!isNegatedObligationUnsat(state, right.expr.eq(ctx.Real.val(0)))) {
                            return null;
                        }
                        return { expr: left.expr.div(right.expr), sort: "Real" };
                    }
                    // Int division: WASM i32.div_s truncates toward 0 while SMT div is Euclidean.
                    // They agree identically when left >= 0 && right > 0.
                    const zero = ctx.Int.val(0);
                    if (
                        !isNegatedObligationUnsat(state, left.expr.lt(zero))
                        || !isNegatedObligationUnsat(state, right.expr.le(zero))
                    ) {
                        return null;
                    }
                    if (state.allowAuxFacts !== false) {
                        // Linear Euclidean division axioms for Fourier-Motzkin:
                        //   0 <= q <= left, and for constant c > 0: c*q <= left <= c*q + (c - 1)
                        const q = ctx.Int.const(`__div_${state.nextId.value++}`);
                        state.pathFacts.push(q.ge(zero), q.le(left.expr));
                        if (
                            expr.right.kind === "literal"
                            && typeof expr.right.value === "number"
                            && Number.isInteger(expr.right.value)
                            && expr.right.value > 0
                        ) {
                            const c = ctx.Int.val(expr.right.value);
                            const cMinus1 = ctx.Int.val(expr.right.value - 1);
                            const cq = c.mul(q);
                            state.pathFacts.push(cq.le(left.expr), left.expr.le(cq.add(cMinus1)));
                        }
                        return { expr: q, sort: "Int" };
                    }
                    return { expr: left.expr.div(right.expr), sort: "Int" };
                }

                case "%": {
                    if (left.sort !== "Int" || right.sort !== "Int") return null;
                    // WASM i32.rem_s is signed truncating while SMT mod is Euclidean.
                    // They agree identically when left >= 0 && right > 0.
                    const zero = ctx.Int.val(0);
                    if (
                        !isNegatedObligationUnsat(state, left.expr.lt(zero))
                        || !isNegatedObligationUnsat(state, right.expr.le(zero))
                    ) {
                        return null;
                    }
                    if (state.allowAuxFacts !== false) {
                        // Exact linear range of non-negative remainder: 0 <= r < right && r <= left
                        const r = ctx.Int.const(`__mod_${state.nextId.value++}`);
                        state.pathFacts.push(r.ge(zero), r.lt(right.expr), r.le(left.expr));
                        return { expr: r, sort: "Int" };
                    }
                    return { expr: left.expr.mod(right.expr), sort: "Int" };
                }

                case "==":
                case "!=": {
                    const compatible = (left.sort === "Bool" && right.sort === "Bool")
                        || (isNumeric(left.sort) && isNumeric(right.sort));
                    if (!compatible) return null;
                    return {
                        expr: expr.op === "==" ? left.expr.eq(right.expr) : left.expr.neq(right.expr),
                        sort: "Bool",
                    };
                }

                case "<":
                case ">":
                case "<=":
                case ">=": {
                    if (!isNumeric(left.sort) || !isNumeric(right.sort)) return null;
                    const cmpExpr = expr.op === "<"
                        ? left.expr.lt(right.expr)
                        : expr.op === ">"
                            ? left.expr.gt(right.expr)
                            : expr.op === "<="
                                ? left.expr.le(right.expr)
                                : left.expr.ge(right.expr);
                    return { expr: cmpExpr, sort: "Bool" };
                }

                default:
                    return null;
            }
        }

        case "call": {
            if (expr.fn.kind !== "ident") return null;
            if (expr.fn.name === "array_length" && expr.args.length === 1) {
                return translateArrayLength(expr.args[0]!, state);
            }
            if (expr.fn.name === "array_isEmpty" && expr.args.length === 1) {
                const len = translateArrayLength(expr.args[0]!, state);
                if (!len) return null;
                return { expr: len.expr.eq(ctx.Int.val(0)), sort: "Bool" };
            }
            if (expr.fn.name === "bytes_length" && expr.args.length === 1) {
                return translateBytesLength(expr.args[0]!, state);
            }
            if (
                expr.fn.name === "string_byte_length"
                && expr.args.length === 1
                && !state.env.has("string_byte_length")
                && !state.fnDefs.has("string_byte_length")
            ) {
                return translateStringByteLength(expr.args[0]!, state);
            }
            if (
                expr.fn.name === "string_length"
                && expr.args.length === 1
                && !state.env.has("string_length")
                && !state.fnDefs.has("string_length")
            ) {
                return translateStringLength(expr.args[0]!, state);
            }
            if (expr.fn.name === "json_len" && expr.args.length === 1) {
                return translateJsonLen(expr.args[0]!, state);
            }
            return null;
        }

        case "if": {
            if (!expr.else || expr.else.length === 0) return null;
            const cond = translateToSmt(expr.condition, state);
            if (!cond || cond.sort !== "Bool") return null;

            const thenState: AnalysisState = {
                ...state,
                env: new Map(state.env),
                pathFacts: [...state.pathFacts, cond.expr],
                allowAuxFacts: false,
            };
            const elseState: AnalysisState = {
                ...state,
                env: new Map(state.env),
                pathFacts: [...state.pathFacts, ctx.Not(cond.expr)],
                allowAuxFacts: false,
            };

            const thenVal = translateExprListValue(expr.then, thenState);
            const elseVal = translateExprListValue(expr.else, elseState);
            if (!thenVal || !elseVal || thenVal.sort !== elseVal.sort) return null;
            return { expr: ctx.If(cond.expr, thenVal.expr, elseVal.expr), sort: thenVal.sort };
        }

        case "block": {
            const blockState: AnalysisState = {
                ...state,
                env: new Map(state.env),
                pathFacts: [...state.pathFacts],
                allowAuxFacts: false,
            };
            return translateExprListValue(expr.body, blockState);
        }

        default:
            return null;
    }
}

function resolveTypeAliasLocal(
    type: TypeExpr,
    typeAliases: ReadonlyMap<string, TypeExpr>,
    visited = new Set<string>(),
): TypeExpr {
    if (type.kind === "named" && !visited.has(type.name)) {
        const target = typeAliases.get(type.name);
        if (target) {
            const next = new Set(visited);
            next.add(type.name);
            return resolveTypeAliasLocal(target, typeAliases, next);
        }
    }
    if (type.kind === "refined" || type.kind === "confidence" || type.kind === "provenance" || type.kind === "fresh") {
        return resolveTypeAliasLocal(type.base, typeAliases, visited);
    }
    return type;
}

function resolveAccessKey(expr: Expression & { kind: "access" }, state: AnalysisState): string | null {
    const parts: string[] = [expr.field];
    let cur: Expression = expr.target;
    while (cur.kind === "access") {
        parts.unshift(cur.field);
        cur = cur.target;
    }
    if (cur.kind !== "ident") return null;
    const rootBinding = state.env.get(cur.name);
    if (!rootBinding) return null;
    return `acc:${rootBinding.ssaName}.${parts.join(".")}`;
}

function ensureStringByteLenVar(binding: VarBinding, state: AnalysisState): any {
    if (binding.strByteLenVar !== undefined) {
        return binding.strByteLenVar;
    }
    const key = `ssa:${binding.ssaName}`;
    let lenVar = state.stringByteLenVars.get(key);
    if (!lenVar) {
        lenVar = state.ctx.Int.const(`__str_byte_len_${binding.ssaName}`);
        state.stringByteLenVars.set(key, lenVar);
        state.lenInvariants.push(lenVar.ge(state.ctx.Int.val(0)));
    }
    binding.strByteLenVar = lenVar;
    if (binding.strLenVar !== undefined) {
        state.lenInvariants.push(
            binding.strLenVar.le(lenVar),
            lenVar.le(binding.strLenVar.mul(state.ctx.Int.val(4))),
        );
    }
    return lenVar;
}

function ensureKeyedStringLengthPair(
    key: string,
    smtSuffix: string,
    state: AnalysisState,
): { charLen: any; byteLen: any } {
    const { ctx } = state;
    let charLen = state.stringLenVars.get(key);
    let byteLen = state.stringByteLenVars.get(key);
    const hadChar = charLen !== undefined;
    const hadByte = byteLen !== undefined;
    if (!charLen) {
        charLen = ctx.Int.const(`__str_len_${smtSuffix}`);
        state.stringLenVars.set(key, charLen);
        state.lenInvariants.push(charLen.ge(ctx.Int.val(0)));
    }
    if (!byteLen) {
        byteLen = ctx.Int.const(`__str_byte_len_${smtSuffix}`);
        state.stringByteLenVars.set(key, byteLen);
        state.lenInvariants.push(byteLen.ge(ctx.Int.val(0)));
    }
    if (!hadChar || !hadByte) {
        state.lenInvariants.push(
            charLen.le(byteLen),
            byteLen.le(charLen.mul(ctx.Int.val(4))),
        );
    }
    return { charLen, byteLen };
}

/**
 * Translate the UTF-8 byte length of a string expression whose length is
 * trackable (literal, SSA binding, record field access, `string_concat`, or String `+`).
 * Returns `null` when the expression is not a trackable string value.
 */
function translateKnownStringByteLength(arg: Expression, state: AnalysisState): SmtExpr | null {
    const { ctx } = state;

    if (arg.kind === "literal" && typeof arg.value === "string") {
        return { expr: ctx.Int.val(utf8ByteLength(arg.value)), sort: "Int" };
    }

    if (arg.kind === "ident") {
        const binding = state.env.get(arg.name);
        if (!binding || binding.sort !== "Unknown") return null;
        return { expr: ensureStringByteLenVar(binding, state), sort: "Int" };
    }

    if (arg.kind === "access") {
        const key = resolveAccessKey(arg, state);
        if (key !== null) {
            const { byteLen } = ensureKeyedStringLengthPair(key, key.slice(4), state);
            return { expr: byteLen, sort: "Int" };
        }
    }

    if (
        arg.kind === "call"
        && arg.fn.kind === "ident"
        && arg.args.length === 1
        && !state.env.has(arg.fn.name)
        && !state.fnDefs.has(arg.fn.name)
    ) {
        if (arg.fn.name === "sha256" || arg.fn.name === "sha256_bytes") {
            return { expr: ctx.Int.val(64), sort: "Int" };
        }
        if (arg.fn.name === "md5") {
            return { expr: ctx.Int.val(32), sort: "Int" };
        }
    }

    if (
        arg.kind === "call"
        && arg.fn.kind === "ident"
        && arg.fn.name === "string_concat"
        && arg.args.length === 2
        && !state.env.has("string_concat")
        && !state.fnDefs.has("string_concat")
    ) {
        const left = translateKnownStringByteLength(arg.args[0]!, state);
        const right = translateKnownStringByteLength(arg.args[1]!, state);
        if (left && right) {
            return { expr: left.expr.add(right.expr), sort: "Int" };
        }
        return null;
    }

    if (arg.kind === "binop" && arg.op === "+") {
        const left = translateKnownStringByteLength(arg.left, state);
        const right = translateKnownStringByteLength(arg.right, state);
        if (left && right) {
            return { expr: left.expr.add(right.expr), sort: "Int" };
        }
        return null;
    }

    return null;
}

/**
 * Translate `string_byte_length(arg)` to an exact UTF-8 byte count for string
 * literals, a deterministic non-negative Int SMT variable (`>= 0`) per SSA
 * string binding, or a fresh non-negative Int variable for arbitrary expressions.
 */
function translateStringByteLength(arg: Expression, state: AnalysisState): SmtExpr | null {
    const known = translateKnownStringByteLength(arg, state);
    if (known !== null) return known;

    const lenVar = state.ctx.Int.const(`__str_byte_len_expr_${state.nextId.value++}`);
    state.lenInvariants.push(lenVar.ge(state.ctx.Int.val(0)));
    return { expr: lenVar, sort: "Int" };
}

/**
 * Translate the UTF-16 length of a trackable string expression (literal, SSA binding,
 * record field access, `sha256`/`md5`, `string_concat`, or String `+`).
 */
function translateKnownStringLength(arg: Expression, state: AnalysisState): SmtExpr | null {
    const { ctx } = state;

    if (arg.kind === "literal" && typeof arg.value === "string") {
        return { expr: ctx.Int.val(arg.value.length), sort: "Int" };
    }

    if (arg.kind === "ident") {
        const binding = state.env.get(arg.name);
        if (binding && binding.sort === "Unknown") {
            if (binding.strLenVar !== undefined) {
                return { expr: binding.strLenVar, sort: "Int" };
            }
            const byteLenVar = ensureStringByteLenVar(binding, state);
            const key = `ssa:${binding.ssaName}`;
            let lenVar = state.stringLenVars.get(key);
            if (!lenVar) {
                lenVar = ctx.Int.const(`__str_len_${binding.ssaName}`);
                state.stringLenVars.set(key, lenVar);
                state.lenInvariants.push(
                    lenVar.ge(ctx.Int.val(0)),
                    lenVar.le(byteLenVar),
                    byteLenVar.le(lenVar.mul(ctx.Int.val(4))),
                );
            }
            binding.strLenVar = lenVar;
            return { expr: lenVar, sort: "Int" };
        }
    }

    if (arg.kind === "access") {
        const key = resolveAccessKey(arg, state);
        if (key !== null) {
            const { charLen } = ensureKeyedStringLengthPair(key, key.slice(4), state);
            return { expr: charLen, sort: "Int" };
        }
    }

    if (
        arg.kind === "call"
        && arg.fn.kind === "ident"
        && arg.args.length === 1
        && !state.env.has(arg.fn.name)
        && !state.fnDefs.has(arg.fn.name)
    ) {
        if (arg.fn.name === "sha256" || arg.fn.name === "sha256_bytes") {
            return { expr: ctx.Int.val(64), sort: "Int" };
        }
        if (arg.fn.name === "md5") {
            return { expr: ctx.Int.val(32), sort: "Int" };
        }
    }

    if (
        arg.kind === "call"
        && arg.fn.kind === "ident"
        && arg.fn.name === "string_concat"
        && arg.args.length === 2
        && !state.env.has("string_concat")
        && !state.fnDefs.has("string_concat")
    ) {
        const left = translateKnownStringLength(arg.args[0]!, state);
        const right = translateKnownStringLength(arg.args[1]!, state);
        if (left && right) {
            return { expr: left.expr.add(right.expr), sort: "Int" };
        }
        return null;
    }

    if (arg.kind === "binop" && arg.op === "+") {
        const left = translateKnownStringLength(arg.left, state);
        const right = translateKnownStringLength(arg.right, state);
        if (left && right) {
            return { expr: left.expr.add(right.expr), sort: "Int" };
        }
        return null;
    }

    return null;
}

/**
 * Translate `string_length(arg)` to an exact UTF-16 length for string literals
 * or a deterministic non-negative Int SMT variable bounded by
 * `string_byte_length(arg)` (`0 <= string_length(s) <= string_byte_length(s) <= 4 * string_length(s)`).
 */
function translateStringLength(arg: Expression, state: AnalysisState): SmtExpr | null {
    const known = translateKnownStringLength(arg, state);
    if (known !== null) return known;

    const lenVar = state.ctx.Int.const(`__str_len_expr_${state.nextId.value++}`);
    state.lenInvariants.push(lenVar.ge(state.ctx.Int.val(0)));
    return { expr: lenVar, sort: "Int" };
}

/**
 * Translate `json_len(arg)` to a deterministic non-negative Int SMT variable
 * (`>= 0`). Sound unconditionally because WASM `json_len(h)` always returns
 * `0` for invalid handles / non-containers and non-negative counts for arrays
 * and objects.
 */
function translateJsonLen(arg: Expression, state: AnalysisState): SmtExpr | null {
    const argSmt = translateToSmt(arg, state);
    if (argSmt !== null && argSmt.sort !== "Int") return null;

    let key: string;
    if (argSmt !== null) {
        key = `expr:${argSmt.expr.toString()}`;
    } else if (arg.kind === "ident") {
        const binding = state.env.get(arg.name);
        if (binding) {
            key = `ssa:${binding.ssaName}`;
        } else {
            key = `anon:${state.nextId.value++}`;
        }
    } else {
        key = `anon:${state.nextId.value++}`;
    }

    let lenVar = state.jsonLenVars.get(key);
    if (!lenVar) {
        lenVar = state.ctx.Int.const(`__json_len_${state.nextId.value++}`);
        state.jsonLenVars.set(key, lenVar);
        state.lenInvariants.push(lenVar.ge(state.ctx.Int.val(0)));
    }
    return { expr: lenVar, sort: "Int" };
}

/**
 * Translate a pure expression list (e.g., `if` branch or `block`) to its final
 * value SMT expression, substituting intermediate `let` bindings directly by
 * value into the cloned local `state.env` so the returned SMT term is
 * completely self-contained (no dangling auxiliary variables).
 */
function translateExprListValue(exprs: readonly Expression[], state: AnalysisState): SmtExpr | null {
    if (exprs.length === 0) return null;
    for (let i = 0; i < exprs.length - 1; i++) {
        const e = exprs[i]!;
        if (e.kind === "let") {
            const smtVal = translateToSmt(e.value, state);
            const arrLen = translateArrayLength(e.value, state);
            const bytesLen = arrLen === null ? translateBytesLength(e.value, state) : null;
            const ssaName = `${e.name}#${state.nextId.value++}`;
            if (smtVal !== null) {
                state.env.set(e.name, {
                    ssaName,
                    sort: smtVal.sort,
                    smtVar: smtVal.expr,
                    ...(arrLen ? { lenVar: arrLen.expr } : {}),
                });
            } else if (arrLen !== null) {
                state.env.set(e.name, {
                    ssaName,
                    sort: "Array",
                    lenVar: arrLen.expr,
                });
            } else if (bytesLen !== null) {
                state.env.set(e.name, {
                    ssaName,
                    sort: "Bytes",
                    lenVar: bytesLen.expr,
                });
            } else {
                // Shadow with an unconstrained unknown binding so outer bindings never leak
                state.env.set(e.name, { ssaName, sort: "Unknown" });
            }
        }
    }
    return translateToSmt(exprs[exprs.length - 1]!, state);
}

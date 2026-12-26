// =============================================================================
// Compact AST Expansion — compact → full format normalization
// =============================================================================
// Agents can submit ASTs using abbreviated keys and kind values to save tokens.
// This module detects compact format and expands it to the canonical full format
// before any pipeline stage sees it.
//
// Compact detection: presence of "k" key instead of "kind".
// Unknown compact kinds pass through unchanged — the validator will catch them.
// Full-format ASTs pass through unchanged (idempotent).

// =============================================================================
// Kind value mapping (compact → full)
// =============================================================================

/** Maps compact kind abbreviations to their full canonical kind strings. */
export const KIND_MAP: Record<string, string> = {
    // Top-level / definitions
    mod: "module",
    imp: "import",
    fn: "fn",
    ty: "type",
    rec: "record",
    en: "enum",
    co: "const",

    // Function components
    p: "param",
    f: "field",
    var: "variant",
    pre: "pre",
    post: "post",
    a: "arm",
    fi: "field_init",

    // Expressions
    lit: "literal",
    id: "ident",
    bin: "binop",
    un: "unop",
    c: "call",
    if: "if",
    let: "let",
    m: "match",
    arr: "array",
    tup: "tuple_expr",
    rexp: "record_expr",
    ec: "enum_constructor",
    acc: "access",
    lam: "lambda",
    blk: "block",
    si: "string_interp",
    fa: "forall",
    ex: "exists",

    // Type kinds
    b: "basic",
    // arr: "array",  -- already mapped above (same compact key)
    opt: "option",
    res: "result",
    ut: "unit_type",
    ref: "refined",
    ft: "fn_type",
    n: "named",
    cf: "confidence",
    // tup: "tuple",  -- already mapped above

    // Pattern kinds
    lp: "literal_pattern",
    w: "wildcard",
    bd: "binding",
    ct: "constructor",
};

// Note: "arr" maps to "array" and "tup" maps to "tuple_expr" above.
// For type contexts where "array" means the array type and "tuple" means the tuple type,
// this works because the validator distinguishes by context (expression vs type position).
// However, in types.ts, "tuple" (not "tuple_expr") is the kind string.
// We add these as separate entries below to handle both cases.
// The validator uses `kind: "array"` for both ArrayType and ArrayExpr,
// and `kind: "tuple"` for TupleType while `kind: "tuple_expr"` for TupleExpr.
// Since "tup" maps to "tuple_expr", we need nothing special — the full kind "tuple"
// is already short enough that agents don't need to abbreviate it.
// But we still handle it for completeness:

// Add the type-specific tuple mapping (the type kind is "tuple", not "tuple_expr")
// Since "tup" is taken by "tuple_expr", agents use the full "tuple" for TupleType.
// No additional mapping needed — "tuple" passes through unchanged.

// =============================================================================
// Field key mapping (compact → full)
// =============================================================================

/** Maps compact field key abbreviations to their full canonical field names. */
export const KEY_MAP: Record<string, string> = {
    k: "kind",
    i: "id",
    n: "name",
    v: "value",
    ps: "params",
    pn: "paramNames",
    as: "args",
    b: "body",
    fx: "effects",
    rt: "returnType",
    ct: "contracts",
    im: "imports",
    ds: "definitions",
    fs: "fields",
    vs: "variants",
    es: "elements",
    et: "element",
    cd: "condition",
    tg: "target",
    od: "operand",
    l: "left",
    r: "right",
    th: "then",
    el: "else",
    t: "type",
    ty: "type",
    df: "definition",
    md: "module",
    ns: "names",
    ts: "types",
    en: "enumName",
    vr: "variant",
    fd: "field",
    pt: "pattern",
    am: "arms",
    pa: "parts",
    in: "inner",
    ok: "ok",
    er: "err",
    bs: "base",
    u: "unit",
    vb: "variable",
    pr: "predicate",
    dv: "defaultValue",
    fn: "fn",
    op: "op",
    rg: "range",
    fm: "from",
    to: "to",
    ex: "export",
};

// =============================================================================
// Detection
// =============================================================================

/**
 * Detect whether an AST value uses compact format.
 * A compact AST has `"k"` as a key instead of `"kind"`.
 *
 * @param ast - Any JSON value to test
 * @returns `true` if the value uses compact format keys
 */
export function isCompactAst(ast: unknown): boolean {
    if (ast === null || typeof ast !== "object" || Array.isArray(ast)) {
        return false;
    }
    const obj = ast as Record<string, unknown>;
    return "k" in obj && !("kind" in obj);
}

// =============================================================================
// Kind synonyms — common misspellings → canonical kinds
// =============================================================================

/** Maps common agent misspellings of kind values to their canonical form. */
export const KIND_SYNONYMS: Record<string, string> = {
    struct: "record",
    record_def: "record",
    function: "fn",
    func: "fn",
    constant: "const",
    enumeration: "enum",
};

// =============================================================================
// Context-aware auto-injection rules
// =============================================================================

/**
 * Maps parent field names to the child `kind` that should be injected.
 * For `fields`, the child kind depends on the parent node's kind —
 * see FIELD_PARENT_KIND_MAP below.
 */
const FIELD_TO_KIND: Record<string, string> = Object.assign(Object.create(null), {
    variants: "variant",
    params: "param",
    arms: "arm",
});

/**
 * For the `fields` array, the child kind depends on the parent node's kind.
 * Record/variant-owned fields are `"field"` (with id).
 * Expression-owned fields are `"field_init"` (no id).
 */
const FIELD_PARENT_KIND_MAP: Record<string, string> = Object.assign(Object.create(null), {
    record: "field",
    variant: "field",
    record_expr: "field_init",
    enum_constructor: "field_init",
});

/** Kinds that require an `id` field per the schema. */
const NEEDS_ID_KINDS = new Set([
    // Top-level
    "module", "fragment", "import",
    // Definitions
    "fn", "type", "record", "enum", "const", "tool",
    // Function components
    "param", "field", "variant", "pre", "post", "arm",
    // Expressions
    "literal", "ident", "binop", "unop", "call", "if", "let", "match",
    "array", "tuple_expr", "record_expr", "enum_constructor", "access",
    "lambda", "block", "string_interp", "forall", "exists", "tool_call",
    // Type (only refined has id)
    "refined",
]);

/**
 * Default empty arrays for node kinds where omitting a required array field
 * is semantically equivalent to providing `[]`. Auto-injected during expansion
 * to eliminate the most common validator errors agents hit.
 *
 * Only includes fields where `[]` is always the safe default:
 * - variant.fields: unit variants logically have no fields
 * - fn.effects: defaults to empty (validator requires at least one, but the
 *   error is more actionable than "missing_field")
 * - fn.contracts: no contracts is the common case
 */
const DEFAULT_ARRAYS: Record<string, string[]> = Object.assign(Object.create(null), {
    variant: ["fields"],
    fn: ["effects", "contracts"],
});

/**
 * Additional default empty arrays auto-injected only on compact-format nodes
 * (where `"k"` is present instead of `"kind"`). Kept separate from
 * {@link DEFAULT_ARRAYS} so full-format structural validation still rejects
 * accidentally omitted required fields like `module.imports`.
 */
const COMPACT_DEFAULT_ARRAYS: Record<string, string[]> = Object.assign(Object.create(null), {
    module: ["imports"],
    fragment: ["imports"],
    fn: ["params"],
    call: ["args"],
    lambda: ["params"],
    enum_constructor: ["fields"],
});

/**
 * Default scalar values for node kinds where omitting a field has an obvious
 * safe default.  Auto-injected during expansion to save agent tokens.
 *
 * - fn.returnType: defaults to `{ kind: "basic", name: "Int" }` — the most
 *   common return type; agents can override for String/Bool/etc.
 * - arm.pattern: defaults to `{ kind: "wildcard" }` — a bare arm with only a
 *   body acts as a catch-all.
 */
const DEFAULT_VALUES: Record<string, Record<string, unknown>> = Object.assign(Object.create(null), {
    fn: { returnType: { kind: "basic", name: "Int" } },
    arm: { pattern: { kind: "wildcard" } },
});

/** Safely assign an own data property, even for keys like `"__proto__"`. */
function setOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
    if (key === "__proto__") {
        Object.defineProperty(obj, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    } else {
        obj[key] = value;
    }
}

// =============================================================================
// Auto-ID Assignment — deterministic, collision-free IDs for omitted node IDs
// =============================================================================

/**
 * Collect all existing string `id` values anywhere in an AST tree.
 */
function collectExistingIds(value: unknown, ids: Set<string>): void {
    if (value === null || value === undefined || typeof value !== "object") {
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            collectExistingIds(item, ids);
        }
        return;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.id === "string") {
        ids.add(obj.id);
    }
    if (typeof obj.i === "string" && !("kind" in obj)) {
        ids.add(obj.i);
    }
    for (const val of Object.values(obj)) {
        collectExistingIds(val, ids);
    }
}

/**
 * Determine whether an expanded AST object node requires an auto-assigned `id`.
 */
function nodeNeedsAutoId(
    obj: Record<string, unknown>,
    depth: number,
    skipRootArrayId: boolean,
): boolean {
    const kind = obj.kind;
    if (typeof kind !== "string" || !NEEDS_ID_KINDS.has(kind)) {
        return false;
    }
    if (kind === "array") {
        // ArrayType (`{ kind: "array", element: TypeExpr }`) has no `id`;
        // ArrayExpr (`{ kind: "array", elements: Expression[] }`) requires an `id`.
        if (("element" in obj || "et" in obj) && !("elements" in obj) && !("es" in obj)) {
            return false;
        }
        if (skipRootArrayId && depth === 0) {
            return false;
        }
    }
    return !("id" in obj) || obj.id === undefined;
}

function assignMissingIdsInternal(
    ast: unknown,
    skipRootArrayId: boolean,
    reservedIds?: ReadonlySet<string>,
): unknown {
    if (ast === null || ast === undefined || typeof ast !== "object") {
        return ast;
    }

    const existingIds = new Set<string>(reservedIds);
    collectExistingIds(ast, existingIds);

    let counter = 0;
    function nextAutoId(): string {
        while (existingIds.has(`auto_${counter}`)) {
            counter++;
        }
        const id = `auto_${counter}`;
        existingIds.add(id);
        counter++;
        return id;
    }

    function visit(value: unknown, depth: number): unknown {
        if (value === null || value === undefined || typeof value !== "object") {
            return value;
        }
        if (Array.isArray(value)) {
            let changed = false;
            const out = new Array(value.length);
            for (let i = 0; i < value.length; i++) {
                const next = visit(value[i], depth + 1);
                out[i] = next;
                if (next !== value[i]) changed = true;
            }
            return changed ? out : value;
        }

        const obj = value as Record<string, unknown>;
        const needsId = nodeNeedsAutoId(obj, depth, skipRootArrayId);
        const assignedId = needsId ? nextAutoId() : undefined;

        let changed = needsId;
        const result: Record<string, unknown> = {};
        if (needsId) {
            // Preserve `kind` first when present for clean canonical key order
            if ("kind" in obj) {
                result.kind = obj.kind;
            }
            result.id = assignedId;
        }

        for (const [key, val] of Object.entries(obj)) {
            if (needsId && (key === "kind" || key === "id")) {
                continue;
            }
            const nextVal = visit(val, depth + 1);
            setOwnProp(result, key, nextVal);
            if (nextVal !== val) changed = true;
        }

        return changed ? result : value;
    }

    return visit(ast, 0);
}

/**
 * Deterministically assign globally unique `id` values (`"auto_0"`, `"auto_1"`, ...)
 * to every AST node that requires an `id` and omits it, without ever colliding
 * with existing user-provided IDs anywhere in the AST.
 *
 * Idempotent on canonical ASTs that already have all IDs (returns the input
 * unchanged with zero modifications to existing IDs).
 *
 * @param ast - Any JSON value (canonical AST or subtree)
 * @returns An AST with all omitted required node IDs filled deterministically
 */
export function assignMissingIds(ast: unknown, reservedIds?: ReadonlySet<string>): unknown {
    return assignMissingIdsInternal(ast, false, reservedIds);
}

// =============================================================================
// Expansion + Normalization
// =============================================================================

/**
 * Recursively expand a compact-format AST to the canonical full format,
 * normalize bare child nodes by auto-injecting `kind`, and assign deterministic
 * collision-free IDs to any node requiring an `id` that omits it.
 *
 * - Expands abbreviated keys (e.g., `"k"` → `"kind"`, `"rt"` → `"returnType"`, `"ex"` → `"export"`)
 * - Expands abbreviated kind values (e.g., `"lit"` → `"literal"`, `"bin"` → `"binop"`)
 * - Maps kind synonyms (e.g., `"struct"` → `"record"`, `"function"` → `"fn"`)
 * - Auto-injects `kind` on bare objects in known structural arrays (variants, fields, params, arms)
 * - Auto-generates deterministic collision-free `id` values whenever a required `id` is omitted
 * - Passes through full-format ASTs with existing IDs unchanged (idempotent)
 * - Unknown compact kinds pass through → validator will catch them
 *
 * @param ast - Any JSON value (compact or full format)
 * @returns The same AST with all compact abbreviations expanded to canonical form
 */
export function expandCompact(ast: unknown, reservedIds?: ReadonlySet<string>): unknown {
    const existingIds = new Set<string>(reservedIds);
    collectExistingIds(ast, existingIds);

    let autoIdCounter = 0;

    function nextBareAutoId(kind: string): string {
        let candidate: string;
        do {
            candidate = `auto-${kind}-${String(++autoIdCounter).padStart(3, "0")}`;
        } while (existingIds.has(candidate));
        existingIds.add(candidate);
        return candidate;
    }

    function expand(
        value: unknown,
        parentFieldName?: string,
        parentKind?: string,
    ): unknown {
        if (value === null || value === undefined) {
            return value;
        }

        if (Array.isArray(value)) {
            return value.map((item) => expand(item, parentFieldName, parentKind));
        }

        if (typeof value !== "object") {
            return value;
        }

        const obj = value as Record<string, unknown>;

        // --- Step 1: Expand compact keys ---
        const hasCompactKind = "k" in obj && !("kind" in obj);
        const isBareChildNode = !("k" in obj) && !("kind" in obj) && parentFieldName !== undefined && (
            parentFieldName === "contracts"
            || Object.hasOwn(FIELD_TO_KIND, parentFieldName)
            || (parentFieldName === "fields" && parentKind !== undefined && Object.hasOwn(FIELD_PARENT_KIND_MAP, parentKind))
        );
        const shouldExpandKeys = hasCompactKind || isBareChildNode;

        const expanded: Record<string, unknown> = {};

        for (const [key, val] of Object.entries(obj)) {
            const fullKey = shouldExpandKeys && Object.hasOwn(KEY_MAP, key)
                ? KEY_MAP[key]!
                : key;

            let expandedValue: unknown;

            if (fullKey === "kind" && typeof val === "string" && Object.hasOwn(KIND_MAP, val)) {
                expandedValue = KIND_MAP[val];
            } else {
                // Don't recurse yet — we need the kind first
                expandedValue = val;
            }

            setOwnProp(expanded, fullKey, expandedValue);
        }

        // --- Step 2: Apply kind synonyms ---
        if (typeof expanded.kind === "string" && Object.hasOwn(KIND_SYNONYMS, expanded.kind)) {
            expanded.kind = KIND_SYNONYMS[expanded.kind as string];
        }

        // --- Step 3: Auto-inject kind on bare child nodes ---
        let autoInjectedKind = false;
        if (!("kind" in expanded) && parentFieldName) {
            let inferredKind: string | undefined;

            if (parentFieldName === "fields" && parentKind) {
                inferredKind = Object.hasOwn(FIELD_PARENT_KIND_MAP, parentKind)
                    ? FIELD_PARENT_KIND_MAP[parentKind]
                    : undefined;
            } else {
                inferredKind = Object.hasOwn(FIELD_TO_KIND, parentFieldName)
                    ? FIELD_TO_KIND[parentFieldName]
                    : undefined;
            }

            // Only inject if the object looks like a real node
            const looksLikeNode = inferredKind === "arm"
                ? ("pattern" in expanded || "body" in expanded)
                : ("name" in expanded || "value" in expanded);
            if (inferredKind && looksLikeNode) {
                expanded.kind = inferredKind;
                autoInjectedKind = true;
            }
        }

        // --- Step 4: Auto-inject id when auto-kind was injected ---
        const kind = expanded.kind as string | undefined;
        if (autoInjectedKind && kind && !("id" in expanded) && NEEDS_ID_KINDS.has(kind)) {
            expanded.id = nextBareAutoId(kind);
        }

        // --- Step 5: Auto-inject default empty arrays ---
        if (kind && Object.hasOwn(DEFAULT_ARRAYS, kind)) {
            for (const field of DEFAULT_ARRAYS[kind]!) {
                if (!Object.hasOwn(expanded, field)) {
                    expanded[field] = [];
                }
            }
        }
        if (hasCompactKind && kind && Object.hasOwn(COMPACT_DEFAULT_ARRAYS, kind)) {
            for (const field of COMPACT_DEFAULT_ARRAYS[kind]!) {
                if (!Object.hasOwn(expanded, field)) {
                    expanded[field] = [];
                }
            }
        }

        // --- Step 5b: Auto-inject default scalar values ---
        if (kind && Object.hasOwn(DEFAULT_VALUES, kind)) {
            for (const [field, defaultVal] of Object.entries(DEFAULT_VALUES[kind]!)) {
                if (!Object.hasOwn(expanded, field)) {
                    expanded[field] = defaultVal;
                }
            }
        }

        // --- Step 6: Recurse into children with context ---
        const currentKind = expanded.kind as string | undefined;

        for (const [key, val] of Object.entries(expanded)) {
            if (key === "kind" || key === "id") continue; // already handled
            setOwnProp(expanded, key, expand(val, key, currentKind));
        }

        return expanded;
    }

    const expanded = expand(ast);
    return assignMissingIdsInternal(expanded, true, reservedIds);
}

// =============================================================================
// Compact AST Serialization — canonical → compact format
// =============================================================================

/** Inverse of {@link KIND_MAP}: canonical kind → compact kind abbreviation. */
const REVERSE_KIND_MAP: Record<string, string> = Object.create(null);
for (const [shortKind, fullKind] of Object.entries(KIND_MAP)) {
    if (!Object.hasOwn(REVERSE_KIND_MAP, fullKind)) {
        REVERSE_KIND_MAP[fullKind] = shortKind;
    }
}

/** Inverse of {@link KEY_MAP}: canonical field name → compact key abbreviation. */
const REVERSE_KEY_MAP: Record<string, string> = Object.create(null);
for (const [shortKey, fullKey] of Object.entries(KEY_MAP)) {
    if (!Object.hasOwn(REVERSE_KEY_MAP, fullKey)) {
        REVERSE_KEY_MAP[fullKey] = shortKey;
    }
}

/** Empty array fields that {@link expandCompact} restores on compact nodes. */
const OMITTABLE_EMPTY_ARRAYS: Record<string, ReadonlySet<string>> = Object.create(null);
for (const source of [DEFAULT_ARRAYS, COMPACT_DEFAULT_ARRAYS]) {
    for (const [kind, fields] of Object.entries(source)) {
        const set = (Object.hasOwn(OMITTABLE_EMPTY_ARRAYS, kind)
            ? OMITTABLE_EMPTY_ARRAYS[kind] as Set<string>
            : undefined) ?? new Set<string>();
        for (const f of fields) set.add(f);
        OMITTABLE_EMPTY_ARRAYS[kind] = set;
    }
}

/** Options controlling {@link compactAst} serialization. */
export interface CompactAstOptions {
    /**
     * Strip auto-assignable node `id` fields so {@link expandCompact} can
     * regenerate deterministic IDs on expansion. Defaults to `true`.
     */
    stripIds?: boolean;
}

/**
 * Convert a canonical Edict AST (or already-compact AST) into token-efficient
 * compact format.
 *
 * - Abbreviates `kind` values using the inverse of {@link KIND_MAP}
 * - Abbreviates AST node field keys using the inverse of {@link KEY_MAP}
 *   (plain dictionary objects such as `import.types` keep their keys verbatim)
 * - Omits empty default arrays (such as `contracts: []`, `imports: []`,
 *   `params: []`, `fields: []` on unit variants, `args: []`) that
 *   {@link expandCompact} restores automatically
 * - Strips auto-assignable node `id` fields when `options?.stripIds !== false`
 * - Does not mutate the input and round-trips cleanly through
 *   {@link expandCompact}
 *
 * @param ast - Any Edict AST JSON value
 * @param options - Optional serialization settings (`stripIds` defaults to `true`)
 * @returns Compact-format representation of `ast`
 */
export function compactAst(ast: unknown, options?: CompactAstOptions): unknown {
    const stripIds = options?.stripIds ?? true;

    function visit(value: unknown, depth: number): unknown {
        if (value === null || value === undefined) {
            return value;
        }
        if (Array.isArray(value)) {
            return value.map((item) => visit(item, depth + 1));
        }
        if (typeof value !== "object") {
            return value;
        }

        const obj = value as Record<string, unknown>;

        // Canonical AST node (has string `kind`)
        if (typeof obj.kind === "string") {
            const fullKind = obj.kind;
            const compactKind = Object.hasOwn(REVERSE_KIND_MAP, fullKind)
                ? REVERSE_KIND_MAP[fullKind]!
                : fullKind;
            const omittable = Object.hasOwn(OMITTABLE_EMPTY_ARRAYS, fullKind)
                ? OMITTABLE_EMPTY_ARRAYS[fullKind]
                : undefined;
            const isArrayType = fullKind === "array" && ("element" in obj || "et" in obj) && !("elements" in obj) && !("es" in obj);
            const canStripId = stripIds
                && NEEDS_ID_KINDS.has(fullKind)
                && !isArrayType
                && !(fullKind === "array" && depth === 0);

            const out: Record<string, unknown> = { k: compactKind };
            for (const [key, val] of Object.entries(obj)) {
                if (key === "kind" || val === undefined) continue;
                if (key === "id" && canStripId) continue;
                if (Array.isArray(val) && val.length === 0 && omittable?.has(key)) continue;

                const compactKey = Object.hasOwn(REVERSE_KEY_MAP, key)
                    ? REVERSE_KEY_MAP[key]!
                    : key;
                setOwnProp(out, compactKey, visit(val, depth + 1));
            }
            return out;
        }

        // Already-compact AST node (has string `k` without `kind`) — keep idempotent
        if (typeof obj.k === "string" && !("kind" in obj)) {
            const fullKind = Object.hasOwn(KIND_MAP, obj.k) ? KIND_MAP[obj.k]! : obj.k;
            const compactKind = Object.hasOwn(REVERSE_KIND_MAP, fullKind)
                ? REVERSE_KIND_MAP[fullKind]!
                : obj.k;
            const omittable = Object.hasOwn(OMITTABLE_EMPTY_ARRAYS, fullKind)
                ? OMITTABLE_EMPTY_ARRAYS[fullKind]
                : undefined;
            const isArrayType = fullKind === "array" && ("element" in obj || "et" in obj) && !("es" in obj) && !("elements" in obj);
            const canStripId = stripIds
                && NEEDS_ID_KINDS.has(fullKind)
                && !isArrayType
                && !(fullKind === "array" && depth === 0);

            const out: Record<string, unknown> = { k: compactKind };
            for (const [key, val] of Object.entries(obj)) {
                if (key === "k" || val === undefined) continue;
                const fullKey = Object.hasOwn(KEY_MAP, key) ? KEY_MAP[key]! : key;
                if (fullKey === "id" && canStripId) continue;
                if (Array.isArray(val) && val.length === 0 && omittable?.has(fullKey)) continue;

                const compactKey = Object.hasOwn(REVERSE_KEY_MAP, fullKey)
                    ? REVERSE_KEY_MAP[fullKey]!
                    : key;
                setOwnProp(out, compactKey, visit(val, depth + 1));
            }
            return out;
        }

        // Plain dictionary / non-AST object (e.g., import.types) — preserve keys verbatim
        const out: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(obj)) {
            if (val === undefined) continue;
            setOwnProp(out, key, visit(val, depth + 1));
        }
        return out;
    }

    return visit(ast, 0);
}

// =============================================================================
// Compact schema reference (for edict_schema format: "compact")
// =============================================================================

/** Returns the compact format reference as a structured object. */
export function compactSchemaReference(): {
    kindMap: Record<string, string>;
    keyMap: Record<string, string>;
    description: string;
} {
    return {
        description:
            "Compact AST format reference. Use abbreviated keys and kind values to reduce token cost. " +
            "Submit compact ASTs to any tool that accepts an AST (edict_validate, edict_check, edict_compile, edict_patch, edict_lint). " +
            "The compiler auto-detects and expands compact format before processing.",
        kindMap: { ...KIND_MAP },
        keyMap: { ...KEY_MAP },
    };
}

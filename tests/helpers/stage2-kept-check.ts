// The compiler carries the type check of release 2.3.0 unchanged (ADR 0004, "The verdict").
// Shared by scripts/pin-check-2.3.0.ts (pins 2.3.0's definitions) and stage2-kept-check.test.ts.
import { createHash } from "node:crypto";

export type Def = { kind: string; name: string } & Record<string, unknown>;

/** A definition of 2.3.0 that the compiler changed since is kept under this name. A record keeps its capital. */
export const keptName = (name: string): string => (/^[A-Z]/.test(name) ? "V230_" : "v230_") + name;
export const isKept = (name: string): boolean => /^[vV]230_/.test(name);
const plainName = (name: string): string => (isKept(name) ? name.slice(5) : name);

/** Where 2.3.0's type check starts: the four maps of a module, the builtin index, the environment, the check. */
export const ROOTS = [
    "flatten_mods_defs", "flatten_mods_def_cnt", "flatten_mods_imps", "flatten_mods_imp_cnt", "copy_arr_to_map",
    "v3_index_bmeta", "v3_collect_aliases", "v3_reg_imps", "v3_reg_typed_imps", "v3_build_env", "v3_tc_defs", "V3Env",
];

/** The names of other definitions that a definition refers to: calls and values, types, record constructions. */
export function refsOf(def: Def, isDef: (name: string) => boolean): Set<string> {
    const out = new Set<string>();
    const walk = (x: unknown, top: boolean): void => {
        if (Array.isArray(x)) { x.forEach((y) => walk(y, false)); return; }
        if (!x || typeof x !== "object") return;
        const n = x as Record<string, unknown>;
        if (!top && (n.kind === "ident" || n.kind === "named" || n.kind === "record_expr") && typeof n.name === "string" && isDef(n.name)) out.add(n.name);
        for (const k in n) if (k !== "id") walk(n[k], false);
    };
    walk(def, true);
    return out;
}

/** A hash of a definition that ignores node ids and reads a kept name as 2.3.0's name. */
export function defHash(def: Def): string {
    const norm = (x: unknown): unknown => {
        if (Array.isArray(x)) return x.map(norm);
        if (!x || typeof x !== "object") return x;
        return Object.fromEntries(Object.entries(x).filter(([k]) => k !== "id").map(([k, v]) => [k, k === "name" && typeof v === "string" ? plainName(v) : norm(v)]));
    };
    return createHash("sha256").update(JSON.stringify(norm(def))).digest("hex");
}

/** The builtin signature table inside a definition: the one long string literal. Rows are cut to `width` entries. */
export function builtinsHash(def: Def, width: number): string {
    const found: string[] = [];
    const walk = (x: unknown): void => {
        if (Array.isArray(x)) { x.forEach(walk); return; }
        if (!x || typeof x !== "object") return;
        const n = x as Record<string, unknown>;
        if (n.kind === "literal" && typeof n.value === "string" && n.value.length > 3000) found.push(n.value);
        for (const k in n) walk(n[k]);
    };
    walk(def);
    if (found.length !== 1) throw new Error(`${def.name}: ${found.length} builtin tables`);
    const rows = (JSON.parse(found[0]!) as unknown[][]).map((row) => row.slice(0, width));
    return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

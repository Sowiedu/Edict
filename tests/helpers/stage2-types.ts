// Stage 2 checker types for tests: runs the compiler's typecheck_dump export.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostImports } from "../../src/builtins/registry.js";
import type { EdictHostAdapter } from "../../src/codegen/host-adapter.js";
import type { RuntimeState } from "../../src/builtins/host-helpers.js";
import type { TypeExpr } from "../../src/ast/types.js";

const compilerModule = new WebAssembly.Module(readFileSync(resolve(process.cwd(), "dist/compiler.wasm")));

/** Runs one compiler export on a module; returns its exit code and output state. */
function runExport(moduleJson: string, exportName: string, compiler = compilerModule): { rc: number; state: RuntimeState } {
    const state: RuntimeState = { outputParts: [], instance: null, rawBytesOut: true };
    const adapter = { readFile: () => ({ ok: true as const, data: moduleJson }) } as unknown as EdictHostAdapter;
    const inst = new WebAssembly.Instance(compiler, createHostImports(state, adapter));
    state.instance = inst;
    return { rc: (inst.exports[exportName] as () => number)(), state };
}

/**
 * Stage 2's bytes for a module from `main` (full check), `compile_checked` (record-only), or
 * `compile_no_types` (record-only, with the checker's type table withheld from codegen).
 */
export function stage2Compile(moduleJson: string, exportName: "main" | "compile_checked" | "compile_no_types", compiler?: WebAssembly.Module): Uint8Array | null {
    const { rc, state } = runExport(moduleJson, exportName, compiler);
    return rc === 0 && state.outputBytes ? state.outputBytes : null;
}

/** Stage 2's checker table for a module: nodeId -> type, plus the checker error. */
export function stage2Types(moduleJson: string): { types: Map<string, string>; err: string } {
    const { state } = runExport(moduleJson, "typecheck_dump");
    const types = new Map<string, string>();
    let err = "";
    for (const line of state.outputParts.join("").split("\n")) {
        const tab = line.indexOf("\t");
        if (tab < 0) continue;
        if (line.startsWith("__err\t")) err = line.slice(tab + 1);
        else types.set(line.slice(0, tab), line.slice(tab + 1));
    }
    return { types, err };
}

/** A TypeScript checker type in Stage 2's spelling, aliases resolved; null for function types. */
export function stage2Spelling(t: TypeExpr, aliases: Record<string, TypeExpr>): string | null {
    const s = (x: TypeExpr) => stage2Spelling(x, aliases);
    switch (t.kind) {
        case "basic": return t.name;
        case "named": return aliases[t.name] ? s(aliases[t.name]!) : `Named:${t.name}`;
        case "array": { const e = s(t.element); return e === null ? null : `Arr:${e}`; }
        case "option": { const e = s(t.inner); return e === null ? null : `Opt:${e}`; }
        case "result": { const a = s(t.ok), b = s(t.err); return a === null || b === null ? null : `Res:${a}|${b}`; }
        case "tuple": { const es = t.elements.map(s); return es.includes(null) ? null : `Tuple<${es.join(",")}>`; }
        case "unit_type": return `Unit:${t.base}:${t.unit}`;
        case "refined": case "confidence": case "provenance": case "fresh": return s(t.base);
        default: return null;
    }
}


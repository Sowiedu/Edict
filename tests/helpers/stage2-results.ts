// Runs compiled corpus modules in V8 and in the interpreter and records what they return.
// Shared by scripts/pack-type-corpus.ts (records 2.3.0) and stage2-results-parity.test.ts.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { createHostImports } from "../../src/builtins/registry.js";
import { readString, writeStringResult, type RuntimeState } from "../../src/builtins/host-helpers.js";
import type { EdictHostAdapter } from "../../src/codegen/host-adapter.js";
import type { TypeExpr } from "../../src/ast/types.js";
import { wasmInstantiate } from "../../src/codegen/wasm-interpreter.js";
import { stage2Compile } from "./stage2-types.js";

export type CorpusModule = { name: string; definitions: { kind: string; name: string; params?: unknown[]; returnType?: TypeExpr; definition?: TypeExpr }[] };

/** One module of tests/fixtures/stage2-results-2.3.0.json.br. */
export type RecordedModule = {
    name: string;
    /** Why the module that 2.3.0's `main` built does not run; absent when it runs. */
    failure?: "compile_error" | "compiler_crash" | "invalid_wasm" | "trap";
    /**
     * Zero-parameter exported function -> what V8 returned (see `show`), or `trap`.
     * With `failure` set, these come from the bytes of `compile_checked`, which compile() uses.
     */
    results?: Record<string, string>;
    /** Functions where the interpreter did something else: its result, or `steps` at the step limit. */
    interp?: Record<string, string>;
    /** Generated modules and probes where 2.3.0 is wrong or fails: the value `main` must return. */
    truth?: string;
    /** SHA-256 of the bytes of 2.3.0's `compile_checked`, when they are a valid module. */
    sha?: string;
    /** Entry points of 2.3.0 that answered the module with an error; absent when both built it. */
    rejected?: Entry[];
};

export type Entry = "main" | "compile_checked";
type Results = { v8: Record<string, string>; interp: Record<string, string> };

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Every module of the results test, in fixture order: the examples, the type corpus, then the
 * programs of the third, fourth and fifth review of ADR 0004 (`review3/...`, `review4/...`,
 * `review5/...`), the probes of a whole-number literal where a Float or an Int64 is declared
 * (`review6/...`), the programs of the seventh review (`review7/...`): recursive type
 * aliases and unit types, and the programs of the eighth (`review8/...`): a field read out of
 * a value whose layout codegen does not know. A probe carries `right`: what its `main` must return. The review
 * programs are a fixed set: tests/fixtures/stage2-review-programs.json.br is not regenerated.
 */
export function resultsCorpus(): { name: string; ast: CorpusModule; right?: string }[] {
    const exDir = resolve(process.cwd(), "examples");
    const examples = readdirSync(exDir).filter((f) => f.endsWith(".edict.json")).sort()
        .map((f) => ({ name: `examples/${f}`, ast: JSON.parse(readFileSync(resolve(exDir, f), "utf8")) as CorpusModule }))
        .filter(({ ast }) => !Array.isArray(ast));
    const reviews = readBrotliJson("tests/fixtures/stage2-review-programs.json.br") as { name: string; ast: CorpusModule; right?: string }[];
    return [...examples, ...readTypeCorpus().map((ast, i) => ({ name: corpusName(ast, i), ast })), ...reviews];
}

/** The packed type corpus: recorded modules first, then generated ones. */
export function readTypeCorpus(): CorpusModule[] {
    return readBrotliJson("tests/fixtures/stage2-type-corpus.json.br") as CorpusModule[];
}

export function readBrotliJson(path: string): unknown {
    return JSON.parse(brotliDecompressSync(readFileSync(resolve(process.cwd(), path))).toString("utf8"));
}

/** Generated modules are named `gen_<class>_...`; recorded ones go by position. */
export const isGenerated = (ast: CorpusModule): boolean => ast.name.startsWith("gen_");
const corpusName = (ast: CorpusModule, i: number): string => (isGenerated(ast) ? ast.name : `corpus#${i}`);

/** Zero-parameter functions of a module with their return types, aliases resolved. */
export function zeroParamFns(ast: CorpusModule): { name: string; type: TypeExpr | undefined }[] {
    const aliases = new Map(ast.definitions.filter((d) => d.kind === "type").map((d) => [d.name, d.definition]));
    const base = (t: TypeExpr | undefined): TypeExpr | undefined => {
        if (t?.kind === "named" && aliases.has(t.name)) return base(aliases.get(t.name));
        if (t?.kind === "refined" || t?.kind === "confidence" || t?.kind === "provenance" || t?.kind === "fresh") return base(t.base);
        return t;
    };
    return ast.definitions.filter((d) => d.kind === "fn" && d.params?.length === 0)
        .map((d) => ({ name: d.name, type: base(d.returnType) }));
}

/** Fixed answers for everything outside the module, so that results do not change between runs. */
const adapter: EdictHostAdapter = {
    sha256: (d) => `sha256(${d})`,
    md5: (d) => `md5(${d})`,
    hmac: (algo, key, d) => `hmac(${algo},${key},${d})`,
    fetch: () => ({ ok: false, data: "offline" }),
    readFile: () => ({ ok: false, error: "io_not_permitted" }),
    writeFile: () => ({ ok: false, error: "io_not_permitted" }),
    env: () => "",
    envGet: () => undefined,
    args: () => [],
    exit: (code) => { throw new Error(`edict_exit:${code}`); },
    writeStdout: (t) => Buffer.byteLength(t),
    writeStderr: (t) => Buffer.byteLength(t),
    readStdin: () => "",
    clockNowMs: () => 1_700_000_000_000n,
};

function hostImports(state: RuntimeState, mod: WebAssembly.Module): Record<string, Record<string, unknown>> {
    const imports = createHostImports(state, adapter);
    // Functions a module imports from other modules: calling one is a trap.
    for (const { module, name } of WebAssembly.Module.imports(mod)) {
        (imports[module] ??= {})[name] ??= () => { throw new Error("not linked"); };
    }
    Object.assign(imports.host!, {
        now: () => 1_700_000_000_000n,
        randomInt: (min: number) => min,
        randomFloat: () => 0.5,
        randomUuid: () => writeStringResult(state, "00000000-0000-4000-8000-000000000000", new TextEncoder()),
    });
    return imports;
}

/** Interpreter steps per call; a function that needs more is recorded as `steps` and runs in V8 only. */
const MAX_STEPS = 500_000;
const decoder = new TextDecoder();

function show(state: RuntimeState, value: unknown, type: TypeExpr | undefined): string {
    const name = type?.kind === "basic" ? type.name : type?.kind === "unit_type" ? type.base : "";
    let shown: string;
    if (name === "String") shown = JSON.stringify(readString(state, value as number, decoder));
    else if (name === "Float") shown = Object.is(value, -0) ? "-0" : String(value);
    else if (name === "Int" || name === "Int64" || name === "Bool" || name === "Void") shown = String(value);
    else shown = "(heap value)"; // an address: it only says that the function returned
    const printed = state.outputParts.join("");
    return printed ? `${shown} printed ${JSON.stringify(printed)}` : shown;
}

function call(state: RuntimeState, exports: Record<string, unknown>, fn: string, type: TypeExpr | undefined): string {
    state.instance = { exports } as RuntimeState["instance"];
    try {
        return show(state, (exports[fn] as () => unknown)(), type);
    } catch (e) {
        return String(e).includes("wasm_step_limit") ? "steps" : "trap";
    }
}

/**
 * Calls every zero-parameter exported function in both engines. Each call gets a new
 * instance, so neither the heap nor a host-side cache carries over. Functions in `v8Only`
 * skip the interpreter. Returns null when the bytes are not a valid module.
 */
export function runModule(bytes: Uint8Array, ast: CorpusModule, v8Only: ReadonlySet<string> = new Set()): Results | null {
    let mod: WebAssembly.Module;
    try { mod = new WebAssembly.Module(bytes as BufferSource); } catch { return null; }
    const exported = new Set(WebAssembly.Module.exports(mod).filter((e) => e.kind === "function").map((e) => e.name));
    const v8: Record<string, string> = {};
    const interp: Record<string, string> = {};
    for (const { name, type } of zeroParamFns(ast)) {
        if (!exported.has(name)) continue;
        const sv: RuntimeState = { outputParts: [], instance: null };
        v8[name] = call(sv, new WebAssembly.Instance(mod, hostImports(sv, mod) as WebAssembly.Imports).exports, name, type);
        if (v8Only.has(name)) { interp[name] = "steps"; continue; }
        const si: RuntimeState = { outputParts: [], instance: null };
        interp[name] = call(si, wasmInstantiate(bytes, hostImports(si, mod), { maxSteps: MAX_STEPS }).instance.exports, name, type);
    }
    return { v8, interp };
}

/** stage2Compile, with a crash of the compiler itself reported instead of thrown. */
export function tryCompile(json: string, entry: Entry | "compile_no_types", compiler?: WebAssembly.Module): Uint8Array | "compile_error" | "compiler_crash" {
    try { return stage2Compile(json, entry, compiler) ?? "compile_error"; } catch { return "compiler_crash"; }
}

/** Records what a module returns when `compiler` builds it. */
export function recordModule(name: string, ast: CorpusModule, compiler: WebAssembly.Module, truth?: string): RecordedModule {
    const json = JSON.stringify(ast);
    // A generated module exists to return a value, so a trap means that it was miscompiled.
    const run = (entry: Entry): Results | NonNullable<RecordedModule["failure"]> => {
        const bytes = tryCompile(json, entry, compiler);
        if (typeof bytes === "string") return bytes;
        const got = runModule(bytes, ast);
        return !got ? "invalid_wasm" : truth !== undefined && got.v8.main === "trap" ? "trap" : got;
    };
    const out: RecordedModule = { name };
    let got = run("main");
    if (typeof got === "string") { out.failure = got; got = run("compile_checked"); }
    if (typeof got !== "string") {
        const { v8, interp } = got;
        out.results = v8;
        const other = Object.entries(interp).filter(([fn, value]) => value !== v8[fn]);
        if (other.length > 0) out.interp = Object.fromEntries(other);
    }
    if (truth !== undefined && (out.failure || out.results?.main !== truth)) out.truth = truth;
    const checked = tryCompile(json, "compile_checked", compiler);
    if (typeof checked !== "string" && WebAssembly.validate(checked as BufferSource)) out.sha = sha256(checked);
    const rejected = (["main", "compile_checked"] as const).filter((entry) => tryCompile(json, entry, compiler) === "compile_error");
    if (rejected.length > 0) out.rejected = rejected;
    return out;
}

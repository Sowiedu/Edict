// =============================================================================
// Deterministic Language Generality Guard
// =============================================================================
// Ensures Edict stays a general-purpose agent programming language and never
// drifts into a single-app DSL (e.g., TacOps Mission Control):
//   1. Scans src/, schema/, scripts/, and examples/ for proving-ground/app leaks.
//   2. Locks the registered builtin list against docs/language-surface.json.
//   3. Locks canonical AST node kinds (schema/edict.schema.json) against
//      docs/language-surface.json.
//
// Run directly: npx tsx scripts/check-language-generality.ts
// Also imported and asserted by tests/builtins/generality-guard.test.ts.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, relative, extname } from "node:path";
import { pathToFileURL } from "node:url";
import { ALL_BUILTINS } from "../src/builtins/builtin-meta.js";

export interface LanguageSurfaceManifest {
    version: number;
    description: string;
    forbiddenAppTerms: string[];
    astKinds: Record<string, string>;
    builtins: Record<string, string>;
}

export interface GeneralityViolation {
    kind:
        | "app_term_leak"
        | "unregistered_builtin"
        | "stale_builtin"
        | "missing_builtin_precedent"
        | "unregistered_ast_kind"
        | "stale_ast_kind"
        | "missing_ast_precedent";
    target: string;
    message: string;
}

const SCANNED_DIRS = ["src", "schema", "scripts", "examples"] as const;
const SCANNED_EXTS = new Set([".ts", ".js", ".mjs", ".cjs", ".json", ".sh"]);
const SKIP_FILES = new Set([
    "scripts/check-language-generality.ts",
    "scripts/hooks/language-generality-hook.mjs",
]);

function walkFiles(dir: string, repoRoot: string, out: string[]): void {
    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
        const full = resolve(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
            walkFiles(full, repoRoot, out);
        } else if (SCANNED_EXTS.has(extname(entry))) {
            const rel = relative(repoRoot, full).replace(/\\/g, "/");
            if (!SKIP_FILES.has(rel)) {
                out.push(full);
            }
        }
    }
}

export function extractSchemaAstKinds(schemaPath: string): string[] {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as unknown;
    const kinds = new Set<string>();
    const visit = (node: unknown): void => {
        if (!node || typeof node !== "object") return;
        const obj = node as Record<string, unknown>;
        const props = obj.properties as Record<string, Record<string, unknown>> | undefined;
        if (props?.kind && typeof props.kind.const === "string") {
            kinds.add(props.kind.const);
        }
        for (const val of Object.values(obj)) {
            visit(val);
        }
    };
    visit(schema);
    return [...kinds].sort();
}

export function loadLanguageSurfaceManifest(repoRoot: string): LanguageSurfaceManifest {
    const manifestPath = resolve(repoRoot, "docs/language-surface.json");
    return JSON.parse(readFileSync(manifestPath, "utf8")) as LanguageSurfaceManifest;
}

export function scanForbiddenAppTerms(
    repoRoot: string,
    patterns: string[],
    extraFiles?: { relPath: string; content: string }[],
): GeneralityViolation[] {
    const regexes = patterns.map(p => new RegExp(p, "i"));
    const violations: GeneralityViolation[] = [];

    const checkText = (relPath: string, content: string): void => {
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            for (const rx of regexes) {
                const m = rx.exec(line);
                if (m) {
                    violations.push({
                        kind: "app_term_leak",
                        target: `${relPath}:${i + 1}`,
                        message: `App-specific proving-ground term "${m[0]}" found in ${relPath}:${i + 1}. Keep Edict general-purpose.`,
                    });
                }
            }
        }
    };

    if (extraFiles) {
        for (const f of extraFiles) checkText(f.relPath, f.content);
        return violations;
    }

    const files: string[] = [];
    for (const dir of SCANNED_DIRS) {
        walkFiles(resolve(repoRoot, dir), repoRoot, files);
    }
    for (const full of files) {
        const rel = relative(repoRoot, full).replace(/\\/g, "/");
        checkText(rel, readFileSync(full, "utf8"));
    }
    return violations;
}

export function checkLanguageGenerality(
    repoRoot: string = process.cwd(),
    overrides?: {
        builtinNames?: string[];
        astKinds?: string[];
        manifest?: LanguageSurfaceManifest;
        skipFileScan?: boolean;
    },
): GeneralityViolation[] {
    const manifest = overrides?.manifest ?? loadLanguageSurfaceManifest(repoRoot);
    const violations: GeneralityViolation[] = [];

    // 1. Proving-ground leak scan across src/, schema/, scripts/, examples/
    if (!overrides?.skipFileScan) {
        violations.push(...scanForbiddenAppTerms(repoRoot, manifest.forbiddenAppTerms));
    }

    // 2. Builtin surface lock
    const actualBuiltins = new Set(overrides?.builtinNames ?? ALL_BUILTINS.map(b => b.name));
    const listedBuiltins = new Set(Object.keys(manifest.builtins));

    for (const name of [...actualBuiltins].sort()) {
        if (!listedBuiltins.has(name)) {
            violations.push({
                kind: "unregistered_builtin",
                target: name,
                message:
                    `New builtin "${name}" is not locked in docs/language-surface.json. ` +
                    `Confirm it is a general composable primitive useful outside any single app, ` +
                    `then register it with a standard-library precedent.`,
            });
        } else {
            const precedent = manifest.builtins[name] ?? "";
            if (precedent.trim().length < 8) {
                violations.push({
                    kind: "missing_builtin_precedent",
                    target: name,
                    message: `Builtin "${name}" in docs/language-surface.json needs a concrete standard-library precedent (>= 8 chars).`,
                });
            }
        }
    }
    for (const name of [...listedBuiltins].sort()) {
        if (!actualBuiltins.has(name)) {
            violations.push({
                kind: "stale_builtin",
                target: name,
                message: `Stale builtin "${name}" in docs/language-surface.json is no longer in ALL_BUILTINS. Remove it.`,
            });
        }
    }

    // 3. AST node kind surface lock
    const actualKinds = new Set(
        overrides?.astKinds ?? extractSchemaAstKinds(resolve(repoRoot, "schema/edict.schema.json")),
    );
    const listedKinds = new Set(Object.keys(manifest.astKinds));

    for (const kind of [...actualKinds].sort()) {
        if (!listedKinds.has(kind)) {
            violations.push({
                kind: "unregistered_ast_kind",
                target: kind,
                message:
                    `New AST node kind "${kind}" is not locked in docs/language-surface.json. ` +
                    `Confirm it is a general language construct, then register it with its precedent.`,
            });
        } else {
            const precedent = manifest.astKinds[kind] ?? "";
            if (precedent.trim().length < 8) {
                violations.push({
                    kind: "missing_ast_precedent",
                    target: kind,
                    message: `AST kind "${kind}" in docs/language-surface.json needs a concrete language precedent (>= 8 chars).`,
                });
            }
        }
    }
    for (const kind of [...listedKinds].sort()) {
        if (!actualKinds.has(kind)) {
            violations.push({
                kind: "stale_ast_kind",
                target: kind,
                message: `Stale AST kind "${kind}" in docs/language-surface.json is no longer in schema/edict.schema.json. Remove it.`,
            });
        }
    }

    return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const violations = checkLanguageGenerality(process.cwd());
    if (violations.length > 0) {
        console.error(`\nLanguage generality guard failed (${violations.length} violation${violations.length === 1 ? "" : "s"}):\n`);
        for (const v of violations) {
            console.error(`  - [${v.kind}] ${v.message}`);
        }
        console.error("\nSee .agent/rules/criticalrules.md (General-purpose language rule) and docs/language-surface.json.\n");
        process.exit(1);
    }
    console.log("Language generality guard passed.");
}

#!/usr/bin/env node
// =============================================================================
// Edit-Time & Invocation Language-Generality Hook (Antigravity + Claude Code)
// =============================================================================
// 1. PreToolUse (edit_file/write_file in Antigravity, Edit/Write in Claude Code):
//    - Hard-blocks app-specific proving-ground terms (from docs/language-surface.json)
//      before they can be written into src/, schema/, scripts/, or examples/.
//    - In Claude Code, also injects a brief reminder when editing src/builtins/ or src/ast/.
// 2. PreInvocation (Antigravity):
//    - When uncommitted edits touch language-surface paths (src/builtins/, src/ast/,
//      src/contracts/, schema/), injects a one-time debounced systemMessage reminder
//      so long sessions never forget the general-purpose language rule.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, relative, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const MANIFEST_PATH = resolve(REPO_ROOT, "docs/language-surface.json");

const SCANNED_PREFIXES = ["src/", "schema/", "scripts/", "examples/"];
const SURFACE_PREFIXES = ["src/builtins/", "src/ast/", "src/contracts/", "schema/"];
const SKIP_PATHS = new Set([
    "scripts/check-language-generality.ts",
    "scripts/hooks/language-generality-hook.mjs",
    "docs/language-surface.json",
]);

const REMINDER_TEXT =
    "Edict generality check: Edict is a general-purpose language for all agents, not a single-app DSL. " +
    "Before adding a builtin or AST node, confirm it is a small composable primitive useful to unrelated programs, " +
    "avoid hardcoded app-specific tables, and register any new surface entry with a stdlib precedent in docs/language-surface.json.";

function loadForbiddenRegexes(cwd) {
    const candidates = [
        cwd ? resolve(cwd, "docs/language-surface.json") : null,
        MANIFEST_PATH,
    ].filter(Boolean);
    for (const p of candidates) {
        if (existsSync(p)) {
            const data = JSON.parse(readFileSync(p, "utf8"));
            return (data.forbiddenAppTerms || []).map((pat) => new RegExp(pat, "i"));
        }
    }
    return [];
}

function toRepoRel(filePath, cwd) {
    if (!filePath) return "";
    const base = cwd || REPO_ROOT;
    const abs = resolve(base, filePath);
    return relative(base, abs).replace(/\\/g, "/");
}

function findLeak(text, regexes) {
    if (!text) return null;
    for (const rx of regexes) {
        const m = rx.exec(text);
        if (m) return m[0];
    }
    return null;
}

function collectAntigravityText(args) {
    if (!args || typeof args !== "object") return "";
    const parts = [];
    if (typeof args.Content === "string") parts.push(args.Content);
    if (typeof args.Replacement === "string") parts.push(args.Replacement);
    if (Array.isArray(args.Edits)) {
        for (const e of args.Edits) {
            if (e && typeof e.Replacement === "string") parts.push(e.Replacement);
        }
    }
    return parts.join("\n");
}

function handleAntigravityPreToolUse(payload) {
    const cwd = payload.cwd || REPO_ROOT;
    const args = payload.toolCall?.args || {};
    const rel = toRepoRel(args.Path, cwd);

    if (rel && !SKIP_PATHS.has(rel) && SCANNED_PREFIXES.some((p) => rel.startsWith(p))) {
        const leak = findLeak(collectAntigravityText(args), loadForbiddenRegexes(cwd));
        if (leak) {
            return {
                decision: "deny",
                reason:
                    `Blocked app-specific proving-ground term "${leak}" in ${rel}. ` +
                    `Edict must stay a general-purpose language (see .agent/rules/criticalrules.md).`,
            };
        }
    }
    return { decision: "allow" };
}

function handleAntigravityPreInvocation(payload) {
    const cwd = payload.cwd || REPO_ROOT;
    let statusOut = "";
    try {
        statusOut = execFileSync("git", ["status", "--porcelain", "-uall"], {
            cwd,
            encoding: "utf8",
            timeout: 2000,
        });
    } catch {
        return {};
    }

    const touchedSurface = statusOut
        .split("\n")
        .map((line) => line.slice(3).trim())
        .filter((f) => f && SURFACE_PREFIXES.some((p) => f.startsWith(p)))
        .sort();

    if (touchedSurface.length === 0) return {};

    // Debounce per conversation + touched-surface signature so we never spam every model call
    const sig = touchedSurface.join("|");
    const convId = payload.conversationId || "default";
    const artifactDir = payload.artifactDirectoryPath;
    if (artifactDir) {
        const statePath = resolve(artifactDir, "scratch/.edict_generality_nudge.json");
        try {
            let state = {};
            if (existsSync(statePath)) {
                state = JSON.parse(readFileSync(statePath, "utf8"));
            }
            if (state[convId] === sig) return {};
            mkdirSync(dirname(statePath), { recursive: true });
            state[convId] = sig;
            writeFileSync(statePath, JSON.stringify(state), "utf8");
        } catch {
            // Fall through and still emit if scratch dir is unwritable
        }
    }

    return {
        injectSteps: [
            {
                systemMessage: {
                    systemMessage: `${REMINDER_TEXT} (Editing: ${touchedSurface.slice(0, 4).join(", ")})`,
                },
            },
        ],
    };
}

function handleClaudePreToolUse(payload) {
    const cwd = payload.cwd || REPO_ROOT;
    const input = payload.tool_input || {};
    const filePath = input.file_path || "";
    const rel = toRepoRel(filePath, cwd);
    const text = [input.content, input.new_string].filter((s) => typeof s === "string").join("\n");

    if (rel && !SKIP_PATHS.has(rel) && SCANNED_PREFIXES.some((p) => rel.startsWith(p))) {
        const leak = findLeak(text, loadForbiddenRegexes(cwd));
        if (leak) {
            return {
                hookSpecificOutput: {
                    hookEventName: "PreToolUse",
                    permissionDecision: "deny",
                    permissionDecisionReason:
                        `Blocked app-specific proving-ground term "${leak}" in ${rel}. ` +
                        `Edict must stay a general-purpose language (see .agent/rules/criticalrules.md).`,
                },
            };
        }
    }

    if (rel && SURFACE_PREFIXES.some((p) => rel.startsWith(p))) {
        return {
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                additionalContext: REMINDER_TEXT,
            },
        };
    }

    return {};
}

function main() {
    let raw = "";
    try {
        raw = readFileSync(0, "utf8");
    } catch {
        process.stdout.write("{}");
        return;
    }
    if (!raw.trim()) {
        process.stdout.write("{}");
        return;
    }

    let payload;
    try {
        payload = JSON.parse(raw);
    } catch {
        process.stdout.write("{}");
        return;
    }

    let out = {};
    if (payload.hookEventName === "PreToolUse") {
        out = handleAntigravityPreToolUse(payload);
    } else if (payload.hookEventName === "PreInvocation") {
        out = handleAntigravityPreInvocation(payload);
    } else if (payload.hook_event_name === "PreToolUse") {
        out = handleClaudePreToolUse(payload);
    }

    process.stdout.write(JSON.stringify(out));
}

main();

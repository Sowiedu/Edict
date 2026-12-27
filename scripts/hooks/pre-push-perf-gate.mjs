#!/usr/bin/env node
// =============================================================================
// Pre-Push "100x Faster" Performance Gate Hook (Git + Antigravity + Claude Code)
// =============================================================================
// Before any `git push` containing runtime/compiler/codegen/contract/bootstrap
// code reaches origin, blocks once per HEAD SHA so the author/agent audits every
// changed hot path and pushes it as close to 100x faster as possible.
//
// If a speedup is found: commit it (new HEAD re-arms the gate automatically).
// If nothing worthwhile is left: run
//   npm run perf:signoff -- "<concise reason>"
// and push again (passes immediately for that exact HEAD SHA).
//
// Modes:
//   --git-hook               Called from .githooks/pre-push (reads push refs on stdin)
//   --signoff "<rationale>"  Sign off current HEAD after confirming nothing left
//   --status                 Print current gate status for HEAD
//   (no args, stdin JSON)    Antigravity / Claude Code PreToolUse hook on git push

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, "../..");
const ZERO_SHA = "0000000000000000000000000000000000000000";

const PERF_RELEVANT_PREFIXES = ["src/", "scripts/", "bootstrap/"];
const NON_PERF_SCRIPT_PREFIXES = [
    "scripts/hooks/",
    "scripts/check-",
    "scripts/sync-",
    "scripts/update-doc-stats",
    "scripts/generate-jsdoc",
    "scripts/snapshot-schema",
    "scripts/diff-schemas",
    "scripts/validate-examples",
];

function git(args, cwd) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (k !== "GIT_DIR" && k !== "GIT_WORK_TREE" && k !== "GIT_COMMON_DIR" && k !== "GIT_INDEX_FILE") {
            env[k] = v;
        }
    }
    return execFileSync("git", args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5000,
    }).trim();
}

function tryGit(args, cwd) {
    try {
        return git(args, cwd);
    } catch {
        return null;
    }
}

export function isPerfRelevantPath(filePath) {
    if (!PERF_RELEVANT_PREFIXES.some((p) => filePath.startsWith(p))) {
        return false;
    }
    if (NON_PERF_SCRIPT_PREFIXES.some((p) => filePath.startsWith(p))) {
        return false;
    }
    return true;
}

export function isGitPushCommand(cmd) {
    if (!cmd || typeof cmd !== "string") return false;
    // Match `git push` (with optional global git flags like -C dir, -c k=v)
    // Ignore delete-only pushes (`--delete`, `-d`, or `:ref` delete syntax without other refs)
    const pushMatch = /(?:^|[;&|()]\s*)git(?:\s+(?:-[A-Za-z]\s+\S+|--[a-z-]+=\S+|--[a-z-]+))*\s+push(?:\s|$)([^;&|\n]*)/.exec(cmd);
    if (!pushMatch) return false;
    const tail = pushMatch[1] || "";
    if (/(?:^|\s)(?:--delete|-d|--dry-run|-n)(?:\s|$)/.test(tail)) return false;
    return true;
}

function getStampPath(cwd) {
    const gitDir = tryGit(["rev-parse", "--git-dir"], cwd);
    if (!gitDir) return null;
    return resolve(cwd, gitDir, "edict-perf-gate-reviewed.json");
}

function readStamp(cwd) {
    const p = getStampPath(cwd);
    if (!p || !existsSync(p)) return null;
    try {
        return JSON.parse(readFileSync(p, "utf8"));
    } catch {
        return null;
    }
}

function resolvePushRange(cwd, baseRefOverride) {
    const head = tryGit(["rev-parse", "HEAD"], cwd);
    if (!head) return null;

    let base = baseRefOverride && baseRefOverride !== ZERO_SHA ? baseRefOverride : null;
    if (!base) {
        base =
            tryGit(["rev-parse", "@{upstream}"], cwd) ||
            tryGit(["rev-parse", "origin/main"], cwd) ||
            tryGit(["rev-parse", "HEAD~1"], cwd);
    }
    if (!base || base === head) {
        return { head, base: head, commits: [], perfFiles: [], allFiles: [] };
    }

    const commitLines = tryGit(["log", "--oneline", `${base}..${head}`], cwd);
    const commits = commitLines ? commitLines.split("\n").filter(Boolean) : [];
    const fileLines = tryGit(["diff", "--name-only", `${base}..${head}`], cwd);
    const allFiles = fileLines ? fileLines.split("\n").filter(Boolean) : [];
    const perfFiles = allFiles.filter(isPerfRelevantPath);

    return { head, base, commits, perfFiles, allFiles };
}

export function evaluateGate(cwd, baseRefOverride) {
    const info = resolvePushRange(cwd, baseRefOverride);
    if (!info) {
        return { allow: true, reason: "not a git repo or no HEAD" };
    }
    if (info.commits.length === 0) {
        return { allow: true, reason: "nothing new to push" };
    }
    if (info.perfFiles.length === 0) {
        return { allow: true, reason: "no performance-relevant code files changed", info };
    }
    const stamp = readStamp(cwd);
    if (stamp && stamp.sha === info.head && typeof stamp.rationale === "string" && stamp.rationale.trim().length > 0) {
        return { allow: true, reason: `signed off for ${info.head.slice(0, 7)}: ${stamp.rationale}`, info, stamp };
    }
    return { allow: false, info };
}

function formatBlockMessage(info) {
    const shortSha = info.head.slice(0, 7);
    const fileList = info.perfFiles.slice(0, 12).map((f) => `  - ${f}`).join("\n");
    const more = info.perfFiles.length > 12 ? `\n  ... (+${info.perfFiles.length - 12} more)` : "";
    const commitList = info.commits.slice(0, 8).map((c) => `  - ${c}`).join("\n");
    return [
        `100x PERFORMANCE GATE BLOCKED PUSH (HEAD ${shortSha}):`,
        `Before pushing, optimize every changed hot path as close to 100x faster as possible.`,
        ``,
        `Commits about to push:`,
        commitList,
        ``,
        `Changed code files:`,
        fileList + more,
        ``,
        `Audit checklist:`,
        `  1. Loops & scans: can byte/char loops become 8-byte i64 SWAR, WASM SIMD128 (v128), or word-parallel?`,
        `  2. Allocations & copies: can allocations become 0-alloc, single-slab, COW in-place, or bulk memory.copy?`,
        `  3. Boundary crossings: can JS<->WASM crossings be batched or eliminated via scratch-at-__heapStart?`,
        `  4. Codegen & algorithms: can calls be inlined/fused, bounds checks statically erased, or O(N^2) cut to O(N)/O(1)?`,
        ``,
        `Next step:`,
        `  - If ANY meaningful speedup remains: implement it, prove it with before/after benchmarks, commit, and push again (new HEAD re-arms this gate).`,
        `  - If NOTHING worthwhile is left for ${shortSha}: run`,
        `      npm run perf:signoff -- "<what you audited and why nothing worthwhile is left>"`,
        `    and re-run git push.`,
    ].join("\n");
}

function runSignoff(cwd, rationale) {
    const trimmed = (rationale || "").trim();
    if (trimmed.length < 8) {
        process.stderr.write(
            '❌ Provide a concrete rationale (>= 8 chars), e.g.:\n' +
            '   npm run perf:signoff -- "Audited changed hot paths; already single-alloc SWAR, no further win"\n',
        );
        process.exit(1);
    }
    const info = resolvePushRange(cwd);
    if (!info) {
        process.stderr.write("❌ Not inside a git repository.\n");
        process.exit(1);
    }
    const stampPath = getStampPath(cwd);
    const record = {
        sha: info.head,
        timestamp: new Date().toISOString(),
        rationale: trimmed,
        perfFiles: info.perfFiles,
    };
    writeFileSync(stampPath, JSON.stringify(record, null, 2) + "\n", "utf8");
    process.stdout.write(
        `✅ 100x performance gate signed off for HEAD ${info.head.slice(0, 7)} (${info.perfFiles.length} code file(s)).\n` +
        `   Rationale: ${trimmed}\n`,
    );
}

function runGitHook(cwd) {
    let stdin = "";
    try {
        stdin = readFileSync(0, "utf8");
    } catch {
        stdin = "";
    }
    const lines = stdin.split("\n").map((l) => l.trim()).filter(Boolean);
    let baseSha = null;
    if (lines.length > 0) {
        let onlyDeletes = true;
        for (const line of lines) {
            const parts = line.split(/\s+/);
            const localSha = parts[1];
            const remoteSha = parts[3];
            if (localSha && localSha !== ZERO_SHA) {
                onlyDeletes = false;
                if (remoteSha && remoteSha !== ZERO_SHA && !baseSha) {
                    baseSha = remoteSha;
                }
            }
        }
        if (onlyDeletes) process.exit(0);
    }

    const res = evaluateGate(cwd, baseSha);
    if (res.allow) {
        if (res.stamp) {
            process.stdout.write(`⚡ 100x perf gate: ${res.reason}\n`);
        }
        process.exit(0);
    }
    process.stderr.write("\n" + formatBlockMessage(res.info) + "\n\n");
    process.exit(1);
}

function runHookJson() {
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

    const cwd = payload.cwd || DEFAULT_REPO_ROOT;

    if (payload.hookEventName === "PreToolUse") {
        const cmd = payload.toolCall?.args?.CommandLine || "";
        if (!isGitPushCommand(cmd)) {
            process.stdout.write(JSON.stringify({ decision: "allow" }));
            return;
        }
        const res = evaluateGate(cwd);
        if (res.allow) {
            process.stdout.write(JSON.stringify({ decision: "allow" }));
            return;
        }
        process.stdout.write(JSON.stringify({
            decision: "deny",
            reason: formatBlockMessage(res.info),
        }));
        return;
    }

    if (payload.hook_event_name === "PreToolUse") {
        const cmd = payload.tool_input?.command || "";
        if (!isGitPushCommand(cmd)) {
            process.stdout.write("{}");
            return;
        }
        const res = evaluateGate(cwd);
        if (res.allow) {
            process.stdout.write("{}");
            return;
        }
        process.stdout.write(JSON.stringify({
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: formatBlockMessage(res.info),
            },
        }));
        return;
    }

    process.stdout.write("{}");
}

// Entrypoint (only when executed directly, not when imported by unit tests)
const invokedDirectly =
    typeof process.argv[1] === "string" &&
    resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    const args = process.argv.slice(2);
    const cwd = process.cwd();
    if (args[0] === "--git-hook") {
        runGitHook(cwd);
    } else if (args[0] === "--signoff") {
        runSignoff(cwd, args.slice(1).join(" "));
    } else if (args[0] === "--status") {
        const res = evaluateGate(cwd);
        if (res.allow) {
            process.stdout.write(`ALLOW: ${res.reason}\n`);
        } else {
            process.stdout.write(`BLOCK: HEAD ${res.info.head.slice(0, 7)} (${res.info.perfFiles.length} perf file(s))\n`);
            process.exit(1);
        }
    } else {
        runHookJson();
    }
}

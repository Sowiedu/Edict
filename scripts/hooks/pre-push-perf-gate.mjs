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

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, realpathSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, "../..");
const ZERO_SHA = "0000000000000000000000000000000000000000";
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const SIGNOFF_DIR_NAME = "edict-perf-gate-signoffs";
const LEGACY_STAMP_NAME = "edict-perf-gate-reviewed.json";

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

function gitRaw(args, cwd) {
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
    });
}

function git(args, cwd) {
    return gitRaw(args, cwd).trim();
}

function tryGit(args, cwd) {
    try {
        return git(args, cwd);
    } catch {
        return null;
    }
}

function writeFileAtomic(filePath, content) {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
    try {
        writeFileSync(tmpPath, content, "utf8");
        renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            unlinkSync(tmpPath);
        } catch {
            // ignore cleanup error
        }
        throw err;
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

export function getStampDir(cwd) {
    const commonDir =
        tryGit(["rev-parse", "--git-common-dir"], cwd) ||
        tryGit(["rev-parse", "--git-dir"], cwd);
    if (!commonDir) return null;
    return resolve(cwd, commonDir, SIGNOFF_DIR_NAME);
}

export function getStampPath(cwd, sha) {
    if (!sha || !SHA_RE.test(sha)) return null;
    const dir = getStampDir(cwd);
    if (!dir) return null;
    return resolve(dir, `${sha.toLowerCase()}.json`);
}

function readStampFile(filePath, expectedSha) {
    if (!filePath || !existsSync(filePath)) return null;
    try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        if (
            parsed &&
            parsed.sha === expectedSha &&
            typeof parsed.rationale === "string" &&
            parsed.rationale.trim().length > 0
        ) {
            return parsed;
        }
        return null;
    } catch {
        return null;
    }
}

function readStamp(cwd, sha) {
    const perCommit = readStampFile(getStampPath(cwd, sha), sha);
    if (perCommit) return perCommit;

    // Backwards-compatible fallback for pre-existing single-file stamps
    const gitDir = tryGit(["rev-parse", "--git-dir"], cwd);
    if (gitDir) {
        const legacyLocal = readStampFile(resolve(cwd, gitDir, LEGACY_STAMP_NAME), sha);
        if (legacyLocal) return legacyLocal;
    }
    const commonDir = tryGit(["rev-parse", "--git-common-dir"], cwd);
    if (commonDir) {
        const legacyCommon = readStampFile(resolve(cwd, commonDir, LEGACY_STAMP_NAME), sha);
        if (legacyCommon) return legacyCommon;
    }
    return null;
}

export function getUncommittedPerfFiles(cwd) {
    let raw;
    try {
        raw = gitRaw(["status", "--porcelain", "-z", "-uall"], cwd);
    } catch {
        return [];
    }
    if (!raw) return [];
    const entries = raw.split("\0");
    const files = new Set();
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || entry.length < 4) continue;
        const status = entry.slice(0, 2);
        const filePath = entry.slice(3);
        if (isPerfRelevantPath(filePath)) {
            files.add(filePath);
        }
        // Renames/copies in -z mode emit an extra NUL-separated source path; skip it
        // so the loop stays aligned and matches `git diff --name-only` destination paths.
        if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
            i++;
        }
    }
    return [...files].sort();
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
    const stamp = readStamp(cwd, info.head);
    if (stamp) {
        return { allow: true, reason: `signed off for ${info.head.slice(0, 7)}: ${stamp.rationale}`, info, stamp };
    }
    return { allow: false, info };
}

export function formatBlockMessage(info) {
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
    const stampPath = getStampPath(cwd, info.head);
    if (!stampPath) {
        process.stderr.write("❌ Could not resolve git common directory for sign-off stamp.\n");
        process.exit(1);
    }
    const record = {
        sha: info.head,
        timestamp: new Date().toISOString(),
        rationale: trimmed,
        perfFiles: info.perfFiles,
    };
    writeFileAtomic(stampPath, JSON.stringify(record, null, 2) + "\n");
    process.stdout.write(
        `✅ 100x performance gate signed off for HEAD ${info.head.slice(0, 7)} (${info.perfFiles.length} code file(s)).\n` +
        `   Rationale: ${trimmed}\n` +
        `   Applies across all worktrees for commit ${info.head.slice(0, 7)}.\n`,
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

function canonicalPath(p) {
    try {
        return realpathSync(p);
    } catch {
        return resolve(p);
    }
}

// Entrypoint (only when executed directly, not when imported by unit tests)
const invokedDirectly =
    typeof process.argv[1] === "string" &&
    canonicalPath(resolve(process.argv[1])) === canonicalPath(fileURLToPath(import.meta.url));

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
            const dirty = getUncommittedPerfFiles(cwd);
            if (dirty.length > 0) {
                const listed = dirty.slice(0, 12).map((f) => `  - ${f}`).join("\n");
                const more = dirty.length > 12 ? `\n  ... (+${dirty.length - 12} more)` : "";
                process.stdout.write(
                    `NOTE: ${dirty.length} uncommitted perf-relevant file(s) may arm the gate once committed:\n${listed}${more}\n`,
                );
            }
        } else {
            process.stdout.write(
                `BLOCK: HEAD ${res.info.head.slice(0, 7)} (${res.info.perfFiles.length} perf file(s))\n\n${formatBlockMessage(res.info)}\n`,
            );
            process.exit(1);
        }
    } else {
        runHookJson();
    }
}

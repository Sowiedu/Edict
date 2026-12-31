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
import { homedir } from "node:os";
import { resolve, dirname, isAbsolute } from "node:path";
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

function effectiveGitCwd(cwd, gitDir) {
    if (cwd && existsSync(cwd)) return cwd;
    if (gitDir && existsSync(gitDir)) return gitDir;
    return DEFAULT_REPO_ROOT;
}

function gitRaw(args, cwd, gitDir = null) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (k !== "GIT_DIR" && k !== "GIT_WORK_TREE" && k !== "GIT_COMMON_DIR" && k !== "GIT_INDEX_FILE") {
            env[k] = v;
        }
    }
    const fullArgs = gitDir ? ["--git-dir", gitDir, ...args] : args;
    return execFileSync("git", fullArgs, {
        cwd: gitDir ? effectiveGitCwd(cwd, gitDir) : cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5000,
    });
}

function git(args, cwd, gitDir = null) {
    return gitRaw(args, cwd, gitDir).trim();
}

function tryGit(args, cwd, gitDir = null) {
    try {
        return git(args, cwd, gitDir);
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

const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!"]);
const GIT_GLOBAL_VALUE_FLAGS = new Set(["-c", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const PUSH_VALUE_FLAGS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const REDIR_RE = /^(?:\d+)?(?:<<<|<<-|<<|>>|<>|[<>]&(?:-|\d+)|&>>|&>|[<>]&|[<>])/;
const SHELL_WORD_STOP_RE = /[ \t\r\n;&|()<>]/;

function readDollar(cmd, start) {
    const len = cmd.length;
    const next = cmd[start + 1];
    if (next === "(") {
        let i = start + 2;
        let depth = 1;
        while (i < len && depth > 0) {
            const c = cmd[i];
            if (c === "\\" && i + 1 < len) { i += 2; continue; }
            if (c === "'" || c === '"') {
                const q = c;
                i++;
                while (i < len && cmd[i] !== q) {
                    if (q === '"' && cmd[i] === "\\" && i + 1 < len) i += 2;
                    else i++;
                }
                if (i < len) i++;
                continue;
            }
            if (c === "(") depth++;
            else if (c === ")") depth--;
            i++;
        }
        return { part: { kind: "dynamic" }, next: i };
    }
    if (next === "{") {
        let i = start + 2;
        let depth = 1;
        while (i < len && depth > 0) {
            if (cmd[i] === "\\" && i + 1 < len) { i += 2; continue; }
            if (cmd[i] === "{") depth++;
            else if (cmd[i] === "}") depth--;
            i++;
        }
        const inner = depth === 0 ? cmd.slice(start + 2, i - 1) : "";
        return {
            part: /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) ? { kind: "var", name: inner } : { kind: "dynamic" },
            next: i,
        };
    }
    if (next && /[A-Za-z_]/.test(next)) {
        let i = start + 2;
        while (i < len && /[A-Za-z0-9_]/.test(cmd[i])) i++;
        return { part: { kind: "var", name: cmd.slice(start + 1, i) }, next: i };
    }
    if (next && /[?#*@$!0-9-]/.test(next)) {
        return { part: { kind: "dynamic" }, next: start + 2 };
    }
    return { part: { kind: "lit", text: "$", quoted: false }, next: start + 1 };
}

function skipBacktick(cmd, start) {
    let i = start + 1;
    while (i < cmd.length) {
        if (cmd[i] === "\\" && i + 1 < cmd.length) { i += 2; continue; }
        if (cmd[i] === "`") return i + 1;
        i++;
    }
    return cmd.length;
}

function lineContinuationLen(cmd, i) {
    if (cmd[i] !== "\\") return 0;
    if (cmd[i + 1] === "\n") return 2;
    if (cmd[i + 1] === "\r" && cmd[i + 2] === "\n") return 3;
    return 0;
}

function readWord(cmd, start) {
    const len = cmd.length;
    const parts = [];
    let i = start;
    let hadQuote = false;
    const pushLit = (text, quoted) => {
        if (!text) return;
        const last = parts[parts.length - 1];
        if (last && last.kind === "lit" && last.quoted === quoted) last.text += text;
        else parts.push({ kind: "lit", text, quoted });
    };

    while (i < len && !SHELL_WORD_STOP_RE.test(cmd[i])) {
        const ch = cmd[i];
        if (ch === "'") {
            hadQuote = true;
            const qStart = ++i;
            while (i < len && cmd[i] !== "'") i++;
            pushLit(cmd.slice(qStart, i), true);
            if (i < len) i++;
        } else if (ch === '"') {
            hadQuote = true;
            i++;
            while (i < len && cmd[i] !== '"') {
                const c = cmd[i];
                if (c === "\\") {
                    const cont = lineContinuationLen(cmd, i);
                    if (cont) {
                        i += cont;
                        continue;
                    }
                    const next = cmd[i + 1];
                    if (next === '"' || next === "\\" || next === "$" || next === "`") {
                        pushLit(next, true);
                        i += 2;
                    } else {
                        pushLit("\\", true);
                        i++;
                    }
                } else if (c === "$") {
                    const exp = readDollar(cmd, i);
                    parts.push(exp.part);
                    i = exp.next;
                } else if (c === "`") {
                    i = skipBacktick(cmd, i);
                    parts.push({ kind: "dynamic" });
                } else {
                    pushLit(c, true);
                    i++;
                }
            }
            if (i < len) i++;
        } else if (ch === "\\") {
            const cont = lineContinuationLen(cmd, i);
            if (cont) {
                i += cont;
            } else {
                if (i + 1 < len) pushLit(cmd[i + 1], true);
                i += i + 1 < len ? 2 : 1;
            }
        } else if (ch === "$" && cmd[i + 1] === "'") {
            hadQuote = true;
            i += 2;
            while (i < len && cmd[i] !== "'") {
                if (cmd[i] === "\\" && i + 1 < len) { pushLit(cmd[i + 1], true); i += 2; }
                else { pushLit(cmd[i], true); i++; }
            }
            if (i < len) i++;
        } else if (ch === "$") {
            const exp = readDollar(cmd, i);
            parts.push(exp.part);
            i = exp.next;
        } else if (ch === "`") {
            i = skipBacktick(cmd, i);
            parts.push({ kind: "dynamic" });
        } else {
            pushLit(ch, false);
            i++;
        }
    }
    if (parts.length === 0 && !hadQuote) {
        return { next: i, token: null };
    }
    return { next: i, token: { type: "word", parts } };
}

function skipHeredocBodies(cmd, start, pendingHeredocs) {
    let i = start;
    const len = cmd.length;
    for (const { delim, stripTabs } of pendingHeredocs) {
        while (i < len) {
            const nl = cmd.indexOf("\n", i);
            const lineEnd = nl === -1 ? len : nl;
            let line = cmd.slice(i, lineEnd);
            if (line.endsWith("\r")) line = line.slice(0, -1);
            if (stripTabs) line = line.replace(/^\t+/, "");
            i = nl === -1 ? len : nl + 1;
            if (line === delim) break;
        }
    }
    pendingHeredocs.length = 0;
    return i;
}

function tokenizeShell(cmd) {
    const tokens = [];
    const pendingHeredocs = [];
    let awaitingHeredoc = null;
    const len = cmd.length;
    let i = 0;

    while (i < len) {
        const ch = cmd[i];
        if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
        const cont = lineContinuationLen(cmd, i);
        if (cont) { i += cont; continue; }
        if (ch === "#") { while (i < len && cmd[i] !== "\n") i++; continue; }
        if (ch === "\n") {
            tokens.push({ type: "op", value: ch });
            i++;
            if (pendingHeredocs.length > 0) {
                i = skipHeredocBodies(cmd, i, pendingHeredocs);
            }
            continue;
        }
        if (ch === ";" || ch === "(" || ch === ")") {
            tokens.push({ type: "op", value: ch });
            i++;
            continue;
        }
        const redir = REDIR_RE.exec(cmd.slice(i));
        if (redir) {
            const op = redir[0];
            tokens.push({ type: "redir", needsTarget: !/[<>]&(?:-|\d+)$/.test(op) });
            if (/(?:^|\d)<<-?$/.test(op)) {
                awaitingHeredoc = { stripTabs: op.endsWith("-") };
            }
            i += op.length;
            continue;
        }
        if (ch === "&" || ch === "|") {
            const dbl = cmd[i + 1] === ch;
            tokens.push({ type: "op", value: dbl ? ch + ch : ch });
            i += dbl ? 2 : 1;
            continue;
        }
        const prev = i;
        const word = readWord(cmd, i);
        i = word.next > prev ? word.next : prev + 1;
        if (word.token) {
            if (awaitingHeredoc) {
                const delim = word.token.parts
                    .filter((p) => p.kind === "lit")
                    .map((p) => p.text)
                    .join("");
                if (delim) pendingHeredocs.push({ delim, stripTabs: awaitingHeredoc.stripTabs });
                awaitingHeredoc = null;
            }
            tokens.push(word.token);
        }
    }
    return tokens;
}

function evalParts(parts, state, expandTilde = false) {
    let out = "";
    for (const part of parts) {
        if (part.kind === "lit") out += part.text;
        else if (part.kind === "var") {
            if (state.vars.has(part.name)) {
                const v = state.vars.get(part.name);
                if (v === null) return null;
                out += v;
            } else if (part.name === "HOME") {
                out += homedir();
            } else if (part.name === "PWD") {
                if (state.cwd === null) return null;
                out += state.cwd;
            } else if (part.name === "OLDPWD") {
                if (state.prevCwd === null) return null;
                out += state.prevCwd;
            } else {
                return null;
            }
        } else return null;
    }
    const first = parts[0];
    if (expandTilde && first?.kind === "lit" && !first.quoted && (out === "~" || out.startsWith("~/") || out.startsWith("~\\"))) {
        out = out === "~" ? homedir() : resolve(homedir(), out.slice(2));
    }
    return out;
}

const evalWord = (word, state, expandTilde = false) => (word ? evalParts(word.parts, state, expandTilde) : null);
const wordPrefix = (word) => (word?.parts?.[0]?.kind === "lit" ? word.parts[0].text : "");

function parseAssignment(word, state) {
    const first = word?.parts?.[0];
    if (!first || first.kind !== "lit" || first.quoted) return null;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(first.text);
    if (!m) return null;
    const restParts = m[2] ? [{ kind: "lit", text: m[2], quoted: false }, ...word.parts.slice(1)] : word.parts.slice(1);
    return { name: m[1], value: evalParts(restParts, state, true) };
}

function resolveDir(currentCwd, rawDir) {
    if (rawDir === null) return null;
    if (rawDir === "") return currentCwd;
    if (isAbsolute(rawDir)) return resolve(rawDir);
    return currentCwd === null ? null : resolve(currentCwd, rawDir);
}

function isDeleteOrDryRunPush(pushWords, state) {
    const positional = [];
    let afterDash = false;
    let hasAllOrTags = false;

    for (let i = 0; i < pushWords.length; i++) {
        const arg = evalWord(pushWords[i], state);
        if (arg === null) {
            if (afterDash || !wordPrefix(pushWords[i]).startsWith("-")) positional.push("");
            continue;
        }
        if (!afterDash) {
            if (arg === "--") { afterDash = true; continue; }
            if (arg === "--delete" || arg === "-d" || arg === "--dry-run" || arg === "-n") return true;
            if (arg.startsWith("-") && !arg.startsWith("--") && !arg.startsWith("-o") && /^-[A-Za-z0-9]*[dn][A-Za-z0-9]*$/.test(arg)) {
                return true;
            }
            if (arg === "--all" || arg === "--branches" || arg === "--tags" || arg === "--mirror") {
                hasAllOrTags = true;
                continue;
            }
            if (PUSH_VALUE_FLAGS.has(arg)) { i++; continue; }
            if (arg.startsWith("-")) continue;
        }
        positional.push(arg);
    }

    return (
        !hasAllOrTags &&
        positional.length >= 2 &&
        positional.slice(1).every((r) => r.length > 1 && r.startsWith(":"))
    );
}

function parseGitPushTarget(words, startIdx, shellCwd, state, cmdEnv) {
    let gitCwd = shellCwd;
    let hasGitDir = cmdEnv.has("GIT_DIR") && cmdEnv.get("GIT_DIR") !== undefined;
    let gitDir = hasGitDir ? cmdEnv.get("GIT_DIR") : null;

    let i = startIdx;
    while (i < words.length) {
        const arg = evalWord(words[i], state);
        const prefix = wordPrefix(words[i]);
        if (arg === "--") { i++; break; }
        if (arg === "-C") {
            gitCwd = resolveDir(gitCwd, i + 1 < words.length ? evalWord(words[++i], state, true) : null);
            i++;
        } else if (prefix.startsWith("-C") && (arg === null || arg.length > 2)) {
            // Git rejects attached `-C<path>` as an unknown option before executing `push`.
            return null;
        } else if (arg === "--git-dir") {
            hasGitDir = true;
            gitDir = i + 1 < words.length ? evalWord(words[++i], state, true) : null;
            i++;
        } else if (prefix.startsWith("--git-dir=")) {
            hasGitDir = true;
            gitDir = arg === null ? null : arg.slice("--git-dir=".length);
            i++;
        } else if (arg && GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
            i += 2;
        } else if (prefix.startsWith("-")) {
            i++;
        } else {
            break;
        }
    }

    if (i >= words.length || evalWord(words[i], state) !== "push") return null;
    if (isDeleteOrDryRunPush(words.slice(i + 1), state)) return null;

    if (hasGitDir && gitDir !== "") {
        const resolvedGitDir = resolveDir(gitCwd, gitDir);
        return { cwd: gitCwd, gitDir: resolvedGitDir };
    }
    return { cwd: gitCwd };
}

function skipLeadingFlags(words, startIdx, state, flagRe) {
    let i = startIdx;
    while (i < words.length) {
        const a = evalWord(words[i], state);
        if (a === "--") return i + 1;
        if (a && flagRe.test(a)) { i++; continue; }
        break;
    }
    return i;
}

function cloneShellState(state) {
    return {
        cwd: state.cwd,
        prevCwd: state.prevCwd,
        dirStack: [...state.dirStack],
        vars: new Map(state.vars),
        exported: new Map(state.exported),
    };
}

export function extractGitPushTargets(cmd, baseCwd = DEFAULT_REPO_ROOT) {
    if (!cmd || typeof cmd !== "string") return [];

    const targets = [];
    const subshellStack = [];
    let state = {
        cwd: baseCwd ? resolve(baseCwd) : null,
        prevCwd: baseCwd ? resolve(baseCwd) : null,
        dirStack: [],
        vars: new Map(),
        exported: new Map(),
    };

    const runSimpleCommand = (segTokens, curState) => {
        const words = [];
        for (let i = 0; i < segTokens.length; i++) {
            if (segTokens[i].type === "redir") {
                if (segTokens[i].needsTarget && segTokens[i + 1]?.type === "word") i++;
            } else if (segTokens[i].type === "word") {
                words.push(segTokens[i]);
            }
        }
        let idx = 0;
        while (idx < words.length && SHELL_KEYWORDS.has(evalWord(words[idx], curState))) idx++;
        if (idx >= words.length) return;

        const assignments = [];
        while (idx < words.length) {
            const assign = parseAssignment(words[idx], curState);
            if (!assign) break;
            assignments.push(assign);
            idx++;
        }
        if (idx >= words.length) {
            for (const { name, value } of assignments) {
                curState.vars.set(name, value);
                if (curState.exported.has(name)) curState.exported.set(name, value);
            }
            return;
        }

        const cmdEnv = new Map(curState.exported);
        for (const { name, value } of assignments) cmdEnv.set(name, value);
        let effectiveCwd = curState.cwd;

        // Unwrap common prefix wrappers (`env`, `command`, `time`, `builtin`, `exec`, `nohup`, `nice`)
        while (idx < words.length) {
            const head = evalWord(words[idx], curState);
            if (head === "env") {
                idx++;
                while (idx < words.length) {
                    const a = evalWord(words[idx], curState);
                    const p = wordPrefix(words[idx]);
                    if (a === "--") { idx++; break; }
                    if (a === "-i" || a === "--ignore-environment" || a === "-") {
                        cmdEnv.clear();
                        idx++;
                    } else if (a === "-C" || a === "--chdir") {
                        effectiveCwd = resolveDir(effectiveCwd, idx + 1 < words.length ? evalWord(words[idx + 1], curState, true) : null);
                        idx += 2;
                    } else if (p.startsWith("--chdir=")) {
                        effectiveCwd = a === null ? null : resolveDir(effectiveCwd, a.slice("--chdir=".length));
                        idx++;
                    } else if (a === "-u" || a === "--unset") {
                        const name = idx + 1 < words.length ? evalWord(words[idx + 1], curState) : null;
                        if (name) cmdEnv.delete(name);
                        idx += 2;
                    } else if (p.startsWith("--unset=")) {
                        if (a !== null) cmdEnv.delete(a.slice("--unset=".length));
                        idx++;
                    } else if (a === "-S") {
                        idx += 2;
                    } else if (p.startsWith("-")) {
                        idx++;
                    } else {
                        const assign = parseAssignment(words[idx], curState);
                        if (!assign) break;
                        cmdEnv.set(assign.name, assign.value);
                        idx++;
                    }
                }
            } else if (head === "command") {
                idx++;
                let queryOnly = false;
                while (idx < words.length) {
                    const a = evalWord(words[idx], curState);
                    if (a === "--") { idx++; break; }
                    if (a === "-v" || a === "-V") { queryOnly = true; idx++; }
                    else if (a === "-p") idx++;
                    else break;
                }
                if (queryOnly) return;
            } else if (head === "time") {
                idx = skipLeadingFlags(words, idx + 1, curState, /^-p$/);
            } else if (head === "builtin" || head === "exec" || head === "nohup") {
                idx++;
            } else if (head === "nice") {
                idx++;
                while (idx < words.length) {
                    const a = evalWord(words[idx], curState);
                    if (a === "--") { idx++; break; }
                    if (a === "-n" || a === "--adjustment") { idx += 2; }
                    else if (a && (/^-n\d+$/.test(a) || /^-\d+$/.test(a) || a.startsWith("--adjustment="))) { idx++; }
                    else break;
                }
            } else {
                break;
            }
        }
        if (idx >= words.length) return;

        const cmdName = evalWord(words[idx], curState);
        if (!cmdName) return;

        if (cmdName === "export") {
            let unexport = false;
            let afterDash = false;
            for (let i = idx + 1; i < words.length; i++) {
                const a = evalWord(words[i], curState);
                if (!afterDash) {
                    if (a === "--") { afterDash = true; continue; }
                    if (a === "-n") { unexport = true; continue; }
                    if (a?.startsWith("-")) continue;
                }
                const assign = parseAssignment(words[i], curState);
                if (assign) {
                    curState.vars.set(assign.name, assign.value);
                    if (unexport) curState.exported.delete(assign.name);
                    else curState.exported.set(assign.name, assign.value);
                } else if (a) {
                    if (unexport) curState.exported.delete(a);
                    else curState.exported.set(a, curState.vars.has(a) ? curState.vars.get(a) : undefined);
                }
            }
        } else if (cmdName === "unset") {
            for (let i = idx + 1; i < words.length; i++) {
                const a = evalWord(words[i], curState);
                if (!a || a.startsWith("-")) continue;
                curState.vars.delete(a);
                curState.exported.delete(a);
            }
        } else if (cmdName === "cd") {
            const i = skipLeadingFlags(words, idx + 1, curState, /^-[LP@e]+$/);
            const rawArg = i >= words.length ? resolve(homedir()) : evalWord(words[i], curState, true);
            const next = rawArg === "-" ? curState.prevCwd : resolveDir(curState.cwd, rawArg);
            curState.prevCwd = curState.cwd;
            curState.cwd = next;
        } else if (cmdName === "pushd") {
            let noChange = false;
            let i = idx + 1;
            while (i < words.length) {
                const a = evalWord(words[i], curState);
                if (a === "--") { i++; break; }
                if (a === "-n") { noChange = true; i++; continue; }
                break;
            }
            if (i >= words.length) {
                if (!noChange && curState.dirStack.length > 0) {
                    const top = curState.dirStack.pop();
                    curState.dirStack.push(curState.cwd);
                    curState.prevCwd = curState.cwd;
                    curState.cwd = top;
                }
            } else {
                const next = resolveDir(curState.cwd, evalWord(words[i], curState, true));
                if (noChange) {
                    curState.dirStack.push(next);
                } else {
                    curState.dirStack.push(curState.cwd);
                    curState.prevCwd = curState.cwd;
                    curState.cwd = next;
                }
            }
        } else if (cmdName === "popd") {
            let noChange = false;
            for (let i = idx + 1; i < words.length; i++) {
                const a = evalWord(words[i], curState);
                if (a === "--") break;
                if (a === "-n") noChange = true;
            }
            if (curState.dirStack.length > 0) {
                const popped = curState.dirStack.pop();
                if (!noChange) {
                    curState.prevCwd = curState.cwd;
                    curState.cwd = popped;
                }
            }
        } else if (/^(?:.*[/\\])?git(?:\.exe)?$/i.test(cmdName)) {
            const target = parseGitPushTarget(words, idx + 1, effectiveCwd, curState, cmdEnv);
            if (target) targets.push(target);
        }
    };

    const rawTokens = tokenizeShell(cmd);
    const braceStack = [];
    let currentSegment = [];
    let prevOp = null;
    let orFallbackState = null;

    const flush = (nextOp) => {
        if (currentSegment.length === 0) return;

        // Detect standalone `{` / `}` group boundaries in command position.
        const seg = [...currentSegment];
        currentSegment = [];
        let openedBrace = false;
        while (seg.length > 0 && seg[0].type === "word" && evalWord(seg[0], state) === "{") {
            braceStack.push({ saved: cloneShellState(state), isolated: !openedBrace && prevOp === "|" });
            openedBrace = true;
            seg.shift();
        }
        let closingBraces = 0;
        while (seg.length > 0 && seg[seg.length - 1].type === "word" && evalWord(seg[seg.length - 1], state) === "}") {
            closingBraces++;
            seg.pop();
        }

        if (seg.length > 0) {
            const inOrFallback = !openedBrace && prevOp === "||" && orFallbackState !== null;
            const isolated = (!openedBrace && prevOp === "|") || (!closingBraces && (nextOp === "|" || nextOp === "&"));
            const baseState = inOrFallback ? cloneShellState(orFallbackState) : state;
            const beforeCmd = cloneShellState(baseState);
            const execState = isolated ? cloneShellState(baseState) : baseState;
            runSimpleCommand(seg, execState);
            if (!isolated && !inOrFallback) {
                orFallbackState = nextOp === "||" ? beforeCmd : null;
            } else if (nextOp !== "||") {
                orFallbackState = null;
            }
        }

        for (let b = 0; b < closingBraces; b++) {
            const frame = braceStack.pop();
            if (frame && (frame.isolated || nextOp === "|" || nextOp === "&")) {
                state = frame.saved;
            }
        }
    };

    for (const tok of rawTokens) {
        if (tok.type === "op") {
            flush(tok.value);
            if (tok.value === "(") {
                subshellStack.push(cloneShellState(state));
                orFallbackState = null;
            } else if (tok.value === ")" && subshellStack.length > 0) {
                state = subshellStack.pop();
                orFallbackState = null;
            }
            prevOp = tok.value;
        } else {
            currentSegment.push(tok);
        }
    }
    flush(null);

    return targets;
}

export function isGitPushCommand(cmd) {
    return extractGitPushTargets(cmd, DEFAULT_REPO_ROOT).length > 0;
}

export function getStampDir(cwd, gitDir = null) {
    const commonDir =
        tryGit(["rev-parse", "--git-common-dir"], cwd, gitDir) ||
        tryGit(["rev-parse", "--git-dir"], cwd, gitDir);
    if (!commonDir) return null;
    const base = gitDir ? effectiveGitCwd(cwd, gitDir) : cwd;
    return resolve(base, commonDir, SIGNOFF_DIR_NAME);
}

export function getStampPath(cwd, sha, gitDir = null) {
    if (!sha || !SHA_RE.test(sha)) return null;
    const dir = getStampDir(cwd, gitDir);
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

function readStamp(cwd, sha, gitDir = null) {
    const perCommit = readStampFile(getStampPath(cwd, sha, gitDir), sha);
    if (perCommit) return perCommit;

    // Backwards-compatible fallback for pre-existing single-file stamps
    const base = gitDir ? effectiveGitCwd(cwd, gitDir) : cwd;
    const resolvedGitDir = tryGit(["rev-parse", "--git-dir"], cwd, gitDir);
    if (resolvedGitDir) {
        const legacyLocal = readStampFile(resolve(base, resolvedGitDir, LEGACY_STAMP_NAME), sha);
        if (legacyLocal) return legacyLocal;
    }
    const commonDir = tryGit(["rev-parse", "--git-common-dir"], cwd, gitDir);
    if (commonDir) {
        const legacyCommon = readStampFile(resolve(base, commonDir, LEGACY_STAMP_NAME), sha);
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

function resolvePushRange(cwd, baseRefOverride, gitDir = null) {
    const head = tryGit(["rev-parse", "HEAD"], cwd, gitDir);
    if (!head) return null;

    let base = baseRefOverride && baseRefOverride !== ZERO_SHA ? baseRefOverride : null;
    if (!base) {
        base =
            tryGit(["rev-parse", "@{upstream}"], cwd, gitDir) ||
            tryGit(["rev-parse", "origin/main"], cwd, gitDir) ||
            tryGit(["rev-parse", "HEAD~1"], cwd, gitDir);
    }
    if (!base || base === head) {
        return { head, base: head, commits: [], perfFiles: [], allFiles: [] };
    }

    const commitLines = tryGit(["log", "--oneline", `${base}..${head}`], cwd, gitDir);
    const commits = commitLines ? commitLines.split("\n").filter(Boolean) : [];
    if (commits.length === 0) {
        return { head, base, commits: [], perfFiles: [], allFiles: [] };
    }
    // Use three-dot merge-base diff so commits that only landed on `base` (e.g. origin/main
    // advancing after this branch forked) are not blamed on the pushed branch. Fall back to
    // two-dot diff when there is no common ancestor (e.g. orphan branch).
    const fileLines =
        tryGit(["diff", "--name-only", `${base}...${head}`], cwd, gitDir) ??
        tryGit(["diff", "--name-only", `${base}..${head}`], cwd, gitDir);
    const allFiles = fileLines ? fileLines.split("\n").filter(Boolean) : [];
    const perfFiles = allFiles.filter(isPerfRelevantPath);

    return { head, base, commits, perfFiles, allFiles };
}

export function evaluateGate(cwd, baseRefOverride, gitDir = null) {
    const info = resolvePushRange(cwd, baseRefOverride, gitDir);
    if (!info) {
        return { allow: true, reason: "not a git repo or no HEAD" };
    }
    if (info.commits.length === 0) {
        return { allow: true, reason: "nothing new to push" };
    }
    if (info.perfFiles.length === 0) {
        return { allow: true, reason: "no performance-relevant code files changed", info };
    }
    const stamp = readStamp(cwd, info.head, gitDir);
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

function evaluatePushCommand(cmd, baseCwd) {
    const targets = extractGitPushTargets(cmd, baseCwd);
    if (targets.length === 0) {
        return { isPush: false, allow: true };
    }
    const seen = new Set();
    for (const target of targets) {
        const hasGitDir = "gitDir" in target;
        if (hasGitDir ? !target.gitDir : !target.cwd) continue;
        const key = hasGitDir ? `gitdir:${target.gitDir}` : `cwd:${target.cwd}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const res = evaluateGate(target.cwd, null, hasGitDir ? target.gitDir : null);
        if (!res.allow) {
            return { isPush: true, allow: false, info: res.info };
        }
    }
    return { isPush: true, allow: true };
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

    const defaultCwd = payload.cwd || process.cwd() || DEFAULT_REPO_ROOT;

    if (payload.hookEventName === "PreToolUse") {
        const cmd = payload.toolCall?.args?.CommandLine || "";
        const toolCwd = payload.toolCall?.args?.Cwd;
        const baseCwd =
            typeof toolCwd === "string" && toolCwd.trim() ? resolve(defaultCwd, toolCwd) : defaultCwd;
        const res = evaluatePushCommand(cmd, baseCwd);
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
        const res = evaluatePushCommand(cmd, defaultCwd);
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

#!/usr/bin/env node
// =============================================================================
// Ensure Linked Git Worktree Has Isolated Shallow-Symlinked node_modules
// =============================================================================
// Populates `<worktree>/node_modules/` as a real directory containing per-package
// symlinks to `<main>/node_modules/*` (with real `.bin/` and `@scope/` directories
// containing per-entry symlinks, and skipping transient caches like `.vitest-cache`
// and `.package-lock.json`).
//
// Why shallow symlinks instead of symlinking `node_modules` itself:
//   - Running `npm ci` or `npm install` in a linked worktree only unlinks the
//     worktree's package symlinks and never deletes or mutates the primary
//     checkout's `node_modules`.
//   - Each worktree gets its own `.vite` / `.vitest-cache` directories so
//     concurrent worktrees never race on build/test caches.
//   - Atomic staging directory + rename prevents races between concurrent hooks.
//
// Safe no-op in the primary checkout, when `node_modules` already exists, or when
// the primary checkout has no `node_modules` (for example, a fresh CI checkout).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MANAGED_MARKER = ".edict-worktree-linked";

const SKIP_ENTRIES = new Set([
    MANAGED_MARKER,
    ".package-lock.json",
    ".vite",
    ".vite-temp",
    ".vitest-cache",
    ".cache",
]);

function tryGit(args, cwd) {
    try {
        return execFileSync("git", args, {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
    } catch {
        return null;
    }
}

function symlinkEntry(src, dst) {
    let isDir = false;
    try {
        isDir = statSync(src).isDirectory();
    } catch {
        // Broken symlink in source; preserve link as file-type symlink
        isDir = false;
    }
    symlinkSync(src, dst, isDir ? "junction" : "file");
}

function populateShallowNodeModules(mainNm, stagingDir, stamp) {
    mkdirSync(stagingDir, { recursive: true });
    for (const entry of readdirSync(mainNm)) {
        if (SKIP_ENTRIES.has(entry)) continue;
        const src = join(mainNm, entry);
        const dst = join(stagingDir, entry);

        let srcIsDir = false;
        try {
            srcIsDir = statSync(src).isDirectory();
        } catch {
            continue;
        }

        if ((entry.startsWith("@") || entry === ".bin") && srcIsDir) {
            mkdirSync(dst, { recursive: true });
            for (const sub of readdirSync(src)) {
                symlinkEntry(join(src, sub), join(dst, sub));
            }
        } else {
            symlinkEntry(src, dst);
        }
    }
    writeFileSync(join(stagingDir, MANAGED_MARKER), `${stamp}\n`);
}

function computePrimaryStamp(mainNm) {
    const hash = createHash("sha256");
    hash.update(mainNm);
    const entries = readdirSync(mainNm).filter((e) => !SKIP_ENTRIES.has(e)).sort();
    for (const entry of entries) {
        hash.update("\0");
        hash.update(entry);
        if (entry.startsWith("@") || entry === ".bin") {
            const p = join(mainNm, entry);
            try {
                if (statSync(p).isDirectory()) {
                    for (const sub of readdirSync(p).sort()) {
                        hash.update("/");
                        hash.update(sub);
                    }
                }
            } catch {
                // ignore disappeared entry
            }
        }
    }
    return hash.digest("hex");
}

function readJsonIfExists(filePath) {
    if (!existsSync(filePath)) return null;
    try {
        return JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
        return null;
    }
}

function lockDepsEqual(a, b) {
    const ap = a?.packages;
    const bp = b?.packages;
    if (!ap || !bp || typeof ap !== "object" || typeof bp !== "object") return false;
    const normRoot = (r) => (r && typeof r === "object" ? { ...r, version: "" } : {});
    if (JSON.stringify(normRoot(ap[""])) !== JSON.stringify(normRoot(bp[""]))) return false;

    const aKeys = Object.keys(ap).filter((k) => k !== "").sort();
    const bKeys = Object.keys(bp).filter((k) => k !== "").sort();
    if (aKeys.length !== bKeys.length) return false;
    for (let i = 0; i < aKeys.length; i++) {
        const key = aKeys[i];
        if (key !== bKeys[i]) return false;
        if (JSON.stringify(ap[key]) !== JSON.stringify(bp[key])) return false;
    }
    return true;
}

function installedMatchesLock(wtLock, installedLock) {
    const wp = wtLock?.packages;
    const ip = installedLock?.packages;
    if (!wp || !ip || typeof wp !== "object" || typeof ip !== "object") return false;

    for (const [k, v] of Object.entries(wp)) {
        if (!k.startsWith("node_modules/")) continue;
        const iv = ip[k];
        if (!v?.optional && !iv) return false;
        if (iv && (iv.version !== v?.version || iv.integrity !== v?.integrity)) return false;
    }
    for (const k of Object.keys(ip)) {
        if (!k.startsWith("node_modules/")) continue;
        if (!wp[k]) return false;
    }
    return true;
}

function dependenciesMatchPrimary(wtRoot, mainRoot, mainNm) {
    const wtLockPath = join(wtRoot, "package-lock.json");
    const mainLockPath = join(mainRoot, "package-lock.json");
    const wtHasLock = existsSync(wtLockPath);
    const mainHasLock = existsSync(mainLockPath);

    if (wtHasLock !== mainHasLock) return false;
    if (!wtHasLock) return true;

    const wtLock = readJsonIfExists(wtLockPath);
    const mainLock = readJsonIfExists(mainLockPath);
    if (!wtLock || !mainLock || !lockDepsEqual(wtLock, mainLock)) {
        return false;
    }

    const installedLockPath = join(mainNm, ".package-lock.json");
    const installedLock = readJsonIfExists(installedLockPath);
    if (!installedLock || !installedMatchesLock(wtLock, installedLock)) {
        return false;
    }
    return true;
}

export function ensureWorktreeNodeModules(cwd = process.cwd()) {
    const wtRootRaw = tryGit(["rev-parse", "--show-toplevel"], cwd);
    if (!wtRootRaw) return { linked: false, reason: "not_git_repo" };

    const gitDirRaw = tryGit(["rev-parse", "--git-dir"], cwd);
    const commonDirRaw = tryGit(["rev-parse", "--git-common-dir"], cwd);
    if (!gitDirRaw || !commonDirRaw) return { linked: false, reason: "missing_git_dirs" };

    const gitDir = realpathSync(resolve(cwd, gitDirRaw));
    const commonDir = realpathSync(resolve(cwd, commonDirRaw));
    if (gitDir === commonDir) {
        return { linked: false, reason: "primary_worktree" };
    }

    const wtRoot = realpathSync(wtRootRaw);
    const target = join(wtRoot, "node_modules");
    const mainRoot = dirname(commonDir);
    const mainNm = join(mainRoot, "node_modules");
    const primaryReady = existsSync(mainNm) && statSync(mainNm).isDirectory();
    const depsMatch = primaryReady && dependenciesMatchPrimary(wtRoot, mainRoot, mainNm);
    const currentStamp = depsMatch ? computePrimaryStamp(mainNm) : null;

    // Leave any user-managed node_modules (directory or valid symlink without our marker) untouched.
    if (existsSync(target)) {
        const markerPath = join(target, MANAGED_MARKER);
        const isManaged = !lstatSync(target).isSymbolicLink() && existsSync(markerPath);
        if (!isManaged) {
            return { linked: false, reason: "already_exists" };
        }
        if (depsMatch && readFileSync(markerPath, "utf8").trim() === currentStamp) {
            return { linked: false, reason: "already_linked_up_to_date" };
        }
        rmSync(target, { recursive: true, force: true });
        if (!depsMatch) {
            return { linked: false, reason: "removed_stale_managed_links" };
        }
    }

    if (!primaryReady) {
        return { linked: false, reason: "primary_missing_node_modules" };
    }

    if (!depsMatch || !currentStamp) {
        return { linked: false, reason: "dependency_mismatch" };
    }

    // Remove a dangling symlink only after confirming the primary node_modules exists.
    try {
        if (lstatSync(target).isSymbolicLink()) {
            unlinkSync(target);
        }
    } catch {
        // target did not exist
    }

    const staging = join(
        wtRoot,
        `.node_modules.worktree-tmp.${process.pid}.${Math.random().toString(16).slice(2)}`,
    );
    try {
        populateShallowNodeModules(mainNm, staging, currentStamp);
        try {
            renameSync(staging, target);
            return { linked: true, target, source: mainNm };
        } catch {
            // Another concurrent hook invocation won the race and created target.
            return { linked: false, reason: "concurrent_winner" };
        }
    } finally {
        if (existsSync(staging)) {
            rmSync(staging, { recursive: true, force: true });
        }
    }
}

const invokedDirectly =
    typeof process.argv[1] === "string" &&
    resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    try {
        ensureWorktreeNodeModules(process.cwd());
    } catch {
        // Never break git checkout / hooks if linking cannot proceed
    }
    process.exit(0);
}

import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureCompilerWasmArtifacts } from "../../scripts/build-compiler-wasm.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ENSURE_NM_SCRIPT = resolve(REPO_ROOT, "scripts/hooks/ensure-worktree-node-modules.mjs");
const POST_CHECKOUT_HOOK = resolve(REPO_ROOT, ".githooks/post-checkout");
const GITIGNORE_PATH = resolve(REPO_ROOT, ".gitignore");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (!k.startsWith("GIT_")) env[k] = v;
    }
    env.GIT_CONFIG_GLOBAL = "/dev/null";
    env.GIT_CONFIG_SYSTEM = "/dev/null";
    return env;
}

function git(args: string[], cwd: string): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: cleanGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
    }).trim();
}

function gitCommit(cwd: string, message: string): string {
    return git(
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", message],
        cwd,
    );
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("fresh git worktree setup and .gitignore symlink handling (#291)", () => {
    it("ignores both node_modules directories and node_modules symlinks in .gitignore", () => {
        const repoDir = makeTempDir("edict-gitignore-");
        const externalNm = makeTempDir("edict-ext-nm-");
        writeFileSync(join(externalNm, "marker.txt"), "ok");

        git(["init"], repoDir);
        copyFileSync(GITIGNORE_PATH, join(repoDir, ".gitignore"));
        git(["add", ".gitignore"], repoDir);
        gitCommit(repoDir, "init");

        // Symlink node_modules from outside the repo: git must ignore it cleanly
        symlinkSync(externalNm, join(repoDir, "node_modules"));
        expect(lstatSync(join(repoDir, "node_modules")).isSymbolicLink()).toBe(true);
        expect(git(["status", "--porcelain"], repoDir)).toBe("");
    });

    it("automatically populates isolated shallow-symlinked node_modules on git worktree add and keeps primary node_modules safe under npm ci", () => {
        const sandbox = makeTempDir("edict-wt-hook-");
        const mainDir = join(sandbox, "main");
        const wtDir = join(sandbox, "wt-feature");
        mkdirSync(mainDir, { recursive: true });

        git(["init"], mainDir);
        copyFileSync(GITIGNORE_PATH, join(mainDir, ".gitignore"));
        mkdirSync(join(mainDir, "scripts/hooks"), { recursive: true });
        mkdirSync(join(mainDir, ".githooks"), { recursive: true });
        copyFileSync(ENSURE_NM_SCRIPT, join(mainDir, "scripts/hooks/ensure-worktree-node-modules.mjs"));
        copyFileSync(POST_CHECKOUT_HOOK, join(mainDir, ".githooks/post-checkout"));
        execFileSync("chmod", [
            "+x",
            join(mainDir, "scripts/hooks/ensure-worktree-node-modules.mjs"),
            join(mainDir, ".githooks/post-checkout"),
        ]);
        writeFileSync(join(mainDir, "package.json"), JSON.stringify({ name: "wt-test", version: "1.0.0" }));
        writeFileSync(
            join(mainDir, "package-lock.json"),
            JSON.stringify({ name: "wt-test", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "wt-test", version: "1.0.0" } } }),
        );

        git(["add", "."], mainDir);
        gitCommit(mainDir, "init");
        git(["config", "core.hooksPath", ".githooks"], mainDir);

        // Populate main checkout's node_modules (regular pkg, scoped pkg, .bin, and transient cache)
        mkdirSync(join(mainDir, "node_modules/fake-pkg"), { recursive: true });
        mkdirSync(join(mainDir, "node_modules/@scope/sub-pkg"), { recursive: true });
        mkdirSync(join(mainDir, "node_modules/.bin"), { recursive: true });
        mkdirSync(join(mainDir, "node_modules/.vitest-cache"), { recursive: true });
        writeFileSync(join(mainDir, "node_modules/fake-pkg/index.js"), "main-pkg");
        writeFileSync(join(mainDir, "node_modules/@scope/sub-pkg/index.js"), "scoped-pkg");
        writeFileSync(join(mainDir, "node_modules/.bin/tool"), "bin-tool");
        writeFileSync(join(mainDir, "node_modules/.vitest-cache/cached"), "cache");
        writeFileSync(
            join(mainDir, "node_modules/.package-lock.json"),
            JSON.stringify({ name: "wt-test", lockfileVersion: 3, packages: {} }),
        );

        // Creating a linked worktree fires .githooks/post-checkout automatically
        git(["worktree", "add", "-b", "feature-a", wtDir], mainDir);

        const wtNm = join(wtDir, "node_modules");
        // node_modules, @scope, and .bin are real directories (not symlinks to main), and caches are not shared
        expect(lstatSync(wtNm).isDirectory()).toBe(true);
        expect(lstatSync(wtNm).isSymbolicLink()).toBe(false);
        expect(lstatSync(join(wtNm, "@scope")).isSymbolicLink()).toBe(false);
        expect(lstatSync(join(wtNm, ".bin")).isSymbolicLink()).toBe(false);
        expect(existsSync(join(wtNm, ".vitest-cache"))).toBe(false);

        // Packages resolve to main checkout's node_modules
        expect(readFileSync(join(wtNm, "fake-pkg/index.js"), "utf8")).toBe("main-pkg");
        expect(readFileSync(join(wtNm, "@scope/sub-pkg/index.js"), "utf8")).toBe("scoped-pkg");
        expect(readFileSync(join(wtNm, ".bin/tool"), "utf8")).toBe("bin-tool");
        expect(git(["status", "--porcelain"], wtDir)).toBe("");

        // Running `npm ci` in the linked worktree must NEVER delete the primary checkout's dependencies
        execFileSync("npm", ["ci"], { cwd: wtDir, env: cleanGitEnv(), stdio: "pipe" });
        expect(existsSync(join(mainDir, "node_modules/fake-pkg/index.js"))).toBe(true);
        expect(existsSync(join(mainDir, "node_modules/@scope/sub-pkg/index.js"))).toBe(true);
        expect(existsSync(join(mainDir, "node_modules/.bin/tool"))).toBe(true);
    });

    it("preserves an existing node_modules directory, preserves a dangling symlink when main lacks node_modules, and repairs it when main has node_modules", () => {
        const sandbox = makeTempDir("edict-wt-edge-");
        const mainDir = join(sandbox, "main");
        const wtDir = join(sandbox, "wt-edge");
        mkdirSync(mainDir, { recursive: true });

        git(["init"], mainDir);
        copyFileSync(GITIGNORE_PATH, join(mainDir, ".gitignore"));
        git(["add", ".gitignore"], mainDir);
        gitCommit(mainDir, "init");

        mkdirSync(join(mainDir, "node_modules/pkg"), { recursive: true });
        writeFileSync(join(mainDir, "node_modules/pkg/source.txt"), "main");

        git(["worktree", "add", "-b", "edge", wtDir], mainDir);

        // 1. Existing real node_modules directory must not be overwritten
        const wtNm = join(wtDir, "node_modules");
        mkdirSync(wtNm, { recursive: true });
        writeFileSync(join(wtNm, "local.txt"), "custom");
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtDir, env: cleanGitEnv() });
        expect(lstatSync(wtNm).isSymbolicLink()).toBe(false);
        expect(readFileSync(join(wtNm, "local.txt"), "utf8")).toBe("custom");
        expect(existsSync(join(wtNm, "pkg"))).toBe(false);

        // 2. Dangling symlink must be replaced with shallow-linked node_modules when main has node_modules
        rmSync(wtNm, { recursive: true, force: true });
        symlinkSync(join(sandbox, "nonexistent-target"), wtNm);
        expect(lstatSync(wtNm).isSymbolicLink()).toBe(true);
        expect(existsSync(wtNm)).toBe(false);
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtDir, env: cleanGitEnv() });
        expect(existsSync(join(wtNm, "pkg/source.txt"))).toBe(true);
        expect(realpathSync(join(wtNm, "pkg"))).toBe(realpathSync(join(mainDir, "node_modules/pkg")));

        // 3. When main lacks node_modules, a dangling symlink in the worktree is left untouched
        rmSync(join(mainDir, "node_modules"), { recursive: true, force: true });
        rmSync(wtNm, { recursive: true, force: true });
        symlinkSync(join(sandbox, "offline-target"), wtNm);
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtDir, env: cleanGitEnv() });
        expect(lstatSync(wtNm).isSymbolicLink()).toBe(true);

        // 4. No-op in main worktree when node_modules is absent
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: mainDir, env: cleanGitEnv() });
        expect(existsSync(join(mainDir, "node_modules"))).toBe(false);
    });

    it("skips linking when the worktree lockfile requires different dependency versions than the primary checkout", () => {
        const sandbox = makeTempDir("edict-wt-lock-");
        const mainDir = join(sandbox, "main");
        const wtMismatch = join(sandbox, "wt-mismatch");
        const wtVersionBump = join(sandbox, "wt-bump");
        mkdirSync(mainDir, { recursive: true });

        git(["init"], mainDir);
        copyFileSync(GITIGNORE_PATH, join(mainDir, ".gitignore"));
        const baseLock = {
            name: "wt-test",
            version: "1.0.0",
            lockfileVersion: 3,
            packages: {
                "": { name: "wt-test", version: "1.0.0", dependencies: { depA: "^1.0.0" } },
                "node_modules/depA": { version: "1.0.0", integrity: "sha512-aaa" },
            },
        };
        writeFileSync(join(mainDir, "package-lock.json"), JSON.stringify(baseLock, null, 2));
        git(["add", "."], mainDir);
        gitCommit(mainDir, "init");

        mkdirSync(join(mainDir, "node_modules/depA"), { recursive: true });
        writeFileSync(join(mainDir, "node_modules/depA/index.js"), "v1");
        writeFileSync(
            join(mainDir, "node_modules/.package-lock.json"),
            JSON.stringify({
                name: "wt-test",
                lockfileVersion: 3,
                packages: {
                    "node_modules/depA": { version: "1.0.0", integrity: "sha512-aaa" },
                },
            }),
        );

        // Worktree with upgraded dependency version must NOT link stale primary node_modules
        git(["worktree", "add", "-b", "upgrade-dep", wtMismatch], mainDir);
        const upgradedLock = {
            ...baseLock,
            packages: {
                "": { name: "wt-test", version: "1.0.0", dependencies: { depA: "^2.0.0" } },
                "node_modules/depA": { version: "2.0.0", integrity: "sha512-bbb" },
            },
        };
        writeFileSync(join(wtMismatch, "package-lock.json"), JSON.stringify(upgradedLock, null, 2));
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtMismatch, env: cleanGitEnv() });
        expect(existsSync(join(wtMismatch, "node_modules"))).toBe(false);

        // Worktree with only a root package version bump (same dependencies) MUST still link cleanly
        git(["worktree", "add", "-b", "release-bump", wtVersionBump], mainDir);
        const bumpedLock = {
            ...baseLock,
            version: "2.0.0",
            packages: {
                ...baseLock.packages,
                "": { ...baseLock.packages[""], version: "2.0.0" },
            },
        };
        writeFileSync(join(wtVersionBump, "package-lock.json"), JSON.stringify(bumpedLock, null, 2));
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtVersionBump, env: cleanGitEnv() });
        expect(readFileSync(join(wtVersionBump, "node_modules/depA/index.js"), "utf8")).toBe("v1");

        // Switching that previously-linked worktree to a lockfile with v2 removes stale managed links
        writeFileSync(join(wtVersionBump, "package-lock.json"), JSON.stringify(upgradedLock, null, 2));
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtVersionBump, env: cleanGitEnv() });
        expect(existsSync(join(wtVersionBump, "node_modules"))).toBe(false);
        expect(existsSync(join(mainDir, "node_modules/depA/index.js"))).toBe(true);

        // When primary adds a new package and lockfiles match again, re-running refreshes managed links
        const expandedLock = {
            ...baseLock,
            packages: {
                ...baseLock.packages,
                "node_modules/depB": { version: "1.0.0", integrity: "sha512-ccc" },
            },
        };
        writeFileSync(join(wtVersionBump, "package-lock.json"), JSON.stringify(baseLock, null, 2));
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtVersionBump, env: cleanGitEnv() });
        expect(existsSync(join(wtVersionBump, "node_modules/depB"))).toBe(false);

        mkdirSync(join(mainDir, "node_modules/depB"), { recursive: true });
        writeFileSync(join(mainDir, "node_modules/depB/index.js"), "b-v1");
        writeFileSync(join(mainDir, "package-lock.json"), JSON.stringify(expandedLock, null, 2));
        writeFileSync(
            join(mainDir, "node_modules/.package-lock.json"),
            JSON.stringify({
                name: "wt-test",
                lockfileVersion: 3,
                packages: {
                    "node_modules/depA": { version: "1.0.0", integrity: "sha512-aaa" },
                    "node_modules/depB": { version: "1.0.0", integrity: "sha512-ccc" },
                },
            }),
        );
        writeFileSync(join(wtVersionBump, "package-lock.json"), JSON.stringify(expandedLock, null, 2));
        execFileSync("node", [ENSURE_NM_SCRIPT], { cwd: wtVersionBump, env: cleanGitEnv() });
        expect(readFileSync(join(wtVersionBump, "node_modules/depB/index.js"), "utf8")).toBe("b-v1");
    });

    it("builds dist/compiler.wasm and dist/wat-disassembler.wasm on demand and hits SHA-256 cache on rerun", () => {
        const freshDir = makeTempDir("edict-fresh-wasm-");
        symlinkSync(resolve(REPO_ROOT, "bootstrap"), join(freshDir, "bootstrap"));

        const first = ensureCompilerWasmArtifacts(freshDir, { force: false, quiet: true });
        expect(first.cached).toBe(false);
        expect(existsSync(first.compilerPath)).toBe(true);
        expect(existsSync(first.watPath)).toBe(true);
        expect(first.compilerBytes).toBeGreaterThan(100_000);
        expect(first.watBytes).toBeGreaterThan(10_000);

        const second = ensureCompilerWasmArtifacts(freshDir, { force: false, quiet: true });
        expect(second.cached).toBe(true);
        expect(second.compilerHash).toBe(first.compilerHash);
        expect(second.watHash).toBe(first.watHash);
    });
});

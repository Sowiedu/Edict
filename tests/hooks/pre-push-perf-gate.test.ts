import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
    isGitPushCommand,
    isPerfRelevantPath,
    evaluateGate,
    getStampPath,
    getUncommittedPerfFiles,
} from "../../scripts/hooks/pre-push-perf-gate.mjs";

const SCRIPT = resolve("scripts/hooks/pre-push-perf-gate.mjs");
const tempDirs: string[] = [];

function cleanGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (!k.startsWith("GIT_")) env[k] = v;
    }
    env.GIT_CONFIG_GLOBAL = "/dev/null";
    env.GIT_CONFIG_SYSTEM = "/dev/null";
    return env;
}

function mkTempGitRepo(): { repo: string; remote: string } {
    const base = mkdtempSync(join(tmpdir(), "edict-perf-gate-"));
    tempDirs.push(base);
    const remote = join(base, "origin.git");
    const repo = join(base, "work");
    mkdirSync(remote, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const env = cleanGitEnv();

    execFileSync("git", ["init", "--bare", remote], { env, stdio: "ignore" });
    execFileSync("git", ["init", "-b", "main", repo], { env, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, env });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, env });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo, env });
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo, env });

    writeFileSync(join(repo, "README.md"), "# test\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repo, env });
    execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repo, env, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repo, env, stdio: "ignore" });

    return { repo, remote };
}

function commitFile(repo: string, relPath: string, content: string, msg: string): string {
    const env = cleanGitEnv();
    const full = join(repo, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
    execFileSync("git", ["add", relPath], { cwd: repo, env });
    execFileSync("git", ["commit", "-m", msg], { cwd: repo, env, stdio: "ignore" });
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim();
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("pre-push-perf-gate hook", () => {
    it("detects git push commands accurately and ignores deletes/dry-runs/non-push commands", () => {
        expect(isGitPushCommand("git push")).toBe(true);
        expect(isGitPushCommand("git push origin main")).toBe(true);
        expect(isGitPushCommand("npm test && git push origin main")).toBe(true);
        expect(isGitPushCommand("git -C /tmp/repo push origin feat")).toBe(true);

        expect(isGitPushCommand("git status")).toBe(false);
        expect(isGitPushCommand("git push --delete origin old-branch")).toBe(false);
        expect(isGitPushCommand("git push -d origin old-branch")).toBe(false);
        expect(isGitPushCommand("git push --dry-run origin main")).toBe(false);
        expect(isGitPushCommand("echo 'git push'")).toBe(false);
    });

    it("classifies performance-relevant vs non-performance paths accurately", () => {
        expect(isPerfRelevantPath("src/codegen/ts-bridge.ts")).toBe(true);
        expect(isPerfRelevantPath("src/contracts/translate.ts")).toBe(true);
        expect(isPerfRelevantPath("scripts/build-self-hosted-compiler.ts")).toBe(true);
        expect(isPerfRelevantPath("bootstrap/compiler.edict.json")).toBe(true);

        expect(isPerfRelevantPath("README.md")).toBe(false);
        expect(isPerfRelevantPath("tests/codegen/foo.test.ts")).toBe(false);
        expect(isPerfRelevantPath("scripts/hooks/pre-push-perf-gate.mjs")).toBe(false);
        expect(isPerfRelevantPath("package.json")).toBe(false);
    });

    it("auto-allows docs/test-only pushes without blocking", () => {
        const { repo } = mkTempGitRepo();
        commitFile(repo, "README.md", "# updated\n", "docs: update readme");
        commitFile(repo, "tests/foo.test.ts", "export {};\n", "test: add unit test");

        const res = evaluateGate(repo);
        expect(res.allow).toBe(true);
    });

    it("blocks unreviewed code pushes in Antigravity, Claude Code, and git-hook modes, passes after signoff, and re-arms on new commit", () => {
        const { repo } = mkTempGitRepo();
        const env = cleanGitEnv();
        const sha1 = commitFile(repo, "src/codegen/hot.ts", "export const x = 1;\n", "perf: hot path v1");
        const baseSha = execFileSync("git", ["rev-parse", "origin/main"], { cwd: repo, env, encoding: "utf8" }).trim();

        // 1. Antigravity PreToolUse blocks git push
        const agyBlock = JSON.parse(
            execFileSync("node", [SCRIPT], {
                cwd: repo,
                env,
                input: JSON.stringify({
                    hookEventName: "PreToolUse",
                    cwd: repo,
                    toolCall: { args: { CommandLine: "git push origin main" } },
                }),
                encoding: "utf8",
            }),
        );
        expect(agyBlock.decision).toBe("deny");
        expect(agyBlock.reason).toContain("100x PERFORMANCE GATE BLOCKED PUSH");
        expect(agyBlock.reason).toContain("src/codegen/hot.ts");

        // 2. Claude Code PreToolUse blocks git push
        const claudeBlock = JSON.parse(
            execFileSync("node", [SCRIPT], {
                cwd: repo,
                env,
                input: JSON.stringify({
                    hook_event_name: "PreToolUse",
                    cwd: repo,
                    tool_input: { command: "git push origin main" },
                }),
                encoding: "utf8",
            }),
        );
        expect(claudeBlock.hookSpecificOutput.permissionDecision).toBe("deny");
        expect(claudeBlock.hookSpecificOutput.permissionDecisionReason).toContain("src/codegen/hot.ts");

        // 3. Git pre-push hook mode exits non-zero before signoff
        expect(() =>
            execFileSync("node", [SCRIPT, "--git-hook"], {
                cwd: repo,
                env,
                input: `refs/heads/main ${sha1} refs/heads/main ${baseSha}\n`,
                encoding: "utf8",
                stdio: ["pipe", "pipe", "pipe"],
            }),
        ).toThrow();

        // 4. Sign off HEAD
        execFileSync("node", [SCRIPT, "--signoff", "Audited src/codegen/hot.ts; single constant export, nothing left"], {
            cwd: repo,
            env,
            encoding: "utf8",
        });

        // 5. All three modes now allow push for sha1
        const agyAllow = JSON.parse(
            execFileSync("node", [SCRIPT], {
                cwd: repo,
                env,
                input: JSON.stringify({
                    hookEventName: "PreToolUse",
                    cwd: repo,
                    toolCall: { args: { CommandLine: "git push origin main" } },
                }),
                encoding: "utf8",
            }),
        );
        expect(agyAllow.decision).toBe("allow");

        const gitOut = execFileSync("node", [SCRIPT, "--git-hook"], {
            cwd: repo,
            env,
            input: `refs/heads/main ${sha1} refs/heads/main ${baseSha}\n`,
            encoding: "utf8",
        });
        expect(gitOut).toContain("signed off");

        // 6. A new commit re-arms the gate automatically
        commitFile(repo, "src/codegen/hot.ts", "export const x = 2;\n", "perf: hot path v2");
        expect(evaluateGate(repo).allow).toBe(false);
    });

    it("stores sign-off stamps per commit in the common git dir so sign-off holds across linked worktrees without clobbering", () => {
        const { repo } = mkTempGitRepo();
        const env = cleanGitEnv();
        const baseSha = execFileSync("git", ["rev-parse", "origin/main"], { cwd: repo, env, encoding: "utf8" }).trim();

        const wtA = join(repo, "..", "wt-a");
        const wtB = join(repo, "..", "wt-b");
        const wtOther = join(repo, "..", "wt-other");

        // Create branch A in worktree A with a perf-relevant commit
        execFileSync("git", ["worktree", "add", "-b", "feat-a", wtA, "origin/main"], { cwd: repo, env, stdio: "ignore" });
        const shaA = commitFile(wtA, "bootstrap/compiler.edict.json", "{\"v\":1}\n", "perf: compiler change A");

        // Check out the exact same commit shaA in worktree B (detached)
        execFileSync("git", ["worktree", "add", "--detach", wtB, shaA], { cwd: repo, env, stdio: "ignore" });

        // Both worktrees start blocked before sign-off
        expect(evaluateGate(wtA, baseSha).allow).toBe(false);
        expect(evaluateGate(wtB, baseSha).allow).toBe(false);

        // Sign off shaA in worktree A
        const signOut = execFileSync(
            "node",
            [SCRIPT, "--signoff", "Audited compiler lookup path in worktree A; no further win"],
            { cwd: wtA, env, encoding: "utf8" },
        );
        expect(signOut).toContain("Applies across all worktrees");

        // Stamp lives in common git dir and both worktrees resolve the exact same path
        const stampPathA = getStampPath(wtA, shaA);
        const stampPathB = getStampPath(wtB, shaA);
        expect(stampPathA).toBeTruthy();
        expect(stampPathB).toBe(stampPathA);
        expect(existsSync(stampPathA!)).toBe(true);

        // Worktree B now passes evaluateGate, --git-hook, and --status for shaA
        expect(evaluateGate(wtB, baseSha).allow).toBe(true);
        const gitOutB = execFileSync("node", [SCRIPT, "--git-hook"], {
            cwd: wtB,
            env,
            input: `refs/heads/feat-a ${shaA} refs/heads/feat-a ${baseSha}\n`,
            encoding: "utf8",
        });
        expect(gitOutB).toContain("signed off");

        const statusOutB = execFileSync("node", [SCRIPT, "--status"], {
            cwd: wtB,
            env,
            encoding: "utf8",
        });
        expect(statusOutB).toContain("ALLOW:");

        // Signing off a different commit shaOther in a third worktree must NOT clobber shaA
        execFileSync("git", ["worktree", "add", "-b", "feat-other", wtOther, "origin/main"], { cwd: repo, env, stdio: "ignore" });
        const shaOther = commitFile(wtOther, "src/codegen/other.ts", "export const y = 2;\n", "perf: other change");
        execFileSync(
            "node",
            [SCRIPT, "--signoff", "Audited other.ts in third worktree; nothing left"],
            { cwd: wtOther, env, encoding: "utf8" },
        );

        expect(evaluateGate(wtOther, baseSha).allow).toBe(true);
        expect(evaluateGate(wtB, baseSha).allow).toBe(true);
        expect(evaluateGate(wtA, baseSha).allow).toBe(true);
        expect(shaOther).not.toBe(shaA);
    });

    it("falls back to legacy per-worktree stamp file when present", () => {
        const { repo } = mkTempGitRepo();
        const env = cleanGitEnv();
        const sha = commitFile(repo, "src/codegen/legacy.ts", "export const z = 1;\n", "perf: legacy stamp test");
        const gitDir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd: repo, env, encoding: "utf8" }).trim();
        writeFileSync(
            resolve(repo, gitDir, "edict-perf-gate-reviewed.json"),
            JSON.stringify({ sha, rationale: "Legacy signoff rationale", perfFiles: ["src/codegen/legacy.ts"] }),
            "utf8",
        );

        const res = evaluateGate(repo);
        expect(res.allow).toBe(true);
        expect(res.reason).toContain("Legacy signoff rationale");
    });

    it("--status prints full actionable checklist when blocked and notes uncommitted perf files when allowed", () => {
        const { repo } = mkTempGitRepo();
        const env = cleanGitEnv();

        // Dirty perf file before commit -> ALLOW with NOTE
        mkdirSync(join(repo, "src/codegen"), { recursive: true });
        writeFileSync(join(repo, "src/codegen/dirty.ts"), "export const d = 1;\n", "utf8");
        writeFileSync(join(repo, "README.md"), "# dirty doc\n", "utf8");
        expect(getUncommittedPerfFiles(repo)).toEqual(["src/codegen/dirty.ts"]);

        const dirtyStatus = execFileSync("node", [SCRIPT, "--status"], { cwd: repo, env, encoding: "utf8" });
        expect(dirtyStatus).toContain("ALLOW:");
        expect(dirtyStatus).toContain("uncommitted perf-relevant file(s)");
        expect(dirtyStatus).toContain("src/codegen/dirty.ts");

        // Commit the perf file -> --status exits non-zero with full checklist & signoff command
        execFileSync("git", ["add", "src/codegen/dirty.ts"], { cwd: repo, env });
        execFileSync("git", ["commit", "-m", "perf: dirty.ts"], { cwd: repo, env, stdio: "ignore" });

        let blockedOutput = "";
        let failed = false;
        try {
            execFileSync("node", [SCRIPT, "--status"], { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        } catch (err) {
            failed = true;
            const e = err as { stdout?: string; stderr?: string };
            blockedOutput = `${e.stdout ?? ""}${e.stderr ?? ""}`;
        }
        expect(failed).toBe(true);
        expect(blockedOutput).toContain("BLOCK: HEAD");
        expect(blockedOutput).toContain("src/codegen/dirty.ts");
        expect(blockedOutput).toContain("npm run perf:signoff");

        // Invoking via a symlinked script path must still execute the CLI entrypoint
        const linkPath = join(repo, "..", "perf-gate-link.mjs");
        symlinkSync(SCRIPT, linkPath);
        let symlinkFailed = false;
        let symlinkOut = "";
        try {
            execFileSync("node", [linkPath, "--status"], { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        } catch (err) {
            symlinkFailed = true;
            const e = err as { stdout?: string; stderr?: string };
            symlinkOut = `${e.stdout ?? ""}${e.stderr ?? ""}`;
        }
        expect(symlinkFailed).toBe(true);
        expect(symlinkOut).toContain("BLOCK: HEAD");

        // Renaming a perf-relevant file to a non-perf path should NOT warn on the old source path
        execFileSync("git", ["mv", "src/codegen/dirty.ts", "README-moved.md"], { cwd: repo, env });
        expect(getUncommittedPerfFiles(repo)).toEqual([]);
    });
});

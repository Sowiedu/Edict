import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
    isGitPushCommand,
    isPerfRelevantPath,
    evaluateGate,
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
});

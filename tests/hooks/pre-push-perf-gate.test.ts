import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
    extractGitPushTargets,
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
        expect(isGitPushCommand("git push -nu origin main")).toBe(false);
        expect(isGitPushCommand("git push origin :old-branch")).toBe(false);
        expect(isGitPushCommand("echo 'git push'")).toBe(false);
        expect(isGitPushCommand("# git push origin main")).toBe(false);
        expect(isGitPushCommand("git commit -m 'fix git push hook'")).toBe(false);
    });

    it("resolves target directories across cd, pushd/popd, subshells, pipelines, git -C, git-dir, wrappers, and dynamic vars (#324)", () => {
        const base = resolve("/workspace/primary");
        const targets = (cmd: string) => extractGitPushTargets(cmd, base).map((t) => t.cwd);

        expect(targets("git push origin main")).toEqual([base]);
        expect(targets("git -C /tmp/wt push -u origin feat")).toEqual([resolve("/tmp/wt")]);
        // Git rejects attached `-C<path>` as an unknown option before executing `push`.
        expect(targets("git -C/tmp/wt push -u origin feat")).toEqual([]);
        expect(targets('git -C "/tmp/my wt" push -u origin feat')).toEqual([resolve("/tmp/my wt")]);
        expect(targets("git -C ../wt-a -C sub push")).toEqual([resolve(base, "../wt-a", "sub")]);
        expect(targets("git -C \\\n/tmp/wt-cont push")).toEqual([resolve("/tmp/wt-cont")]);
        expect(targets("cd ../wt-a && git push -u origin feat")).toEqual([resolve(base, "../wt-a")]);
        expect(targets('cd "/tmp/my wt" && npm test && git push')).toEqual([resolve("/tmp/my wt")]);
        expect(targets("cd /tmp/wt-a && git -C sub push")).toEqual([resolve("/tmp/wt-a/sub")]);
        expect(targets("cd /tmp/wt-a\ngit push -u origin feat")).toEqual([resolve("/tmp/wt-a")]);
        expect(targets("(cd /tmp/wt-a && git push) && git push")).toEqual([resolve("/tmp/wt-a"), base]);
        // Pipeline stages and background commands run in subshells and must not mutate parent cwd.
        expect(targets("cd /tmp/wt-pipe | cat; git push")).toEqual([base]);
        expect(targets("cd /tmp/wt-a && git push | cat")).toEqual([resolve("/tmp/wt-a")]);
        expect(targets("printf x | { cd /tmp/wt-grp; git push; }; git push")).toEqual([resolve("/tmp/wt-grp"), base]);
        expect(targets("cd /tmp/wt-bg & wait; git push")).toEqual([base]);
        // Failed `cd` followed by `|| git push` runs in the original cwd; `cd /wt || exit 1; git push` uses `/wt`.
        expect(targets("cd /missing || git push")).toEqual([base]);
        expect(targets("cd /tmp/wt-ok || exit 1; git push")).toEqual([resolve("/tmp/wt-ok")]);
        expect(targets("pushd /tmp/wt-a && git push && popd && git push")).toEqual([resolve("/tmp/wt-a"), base]);
        // `pushd -n` / `popd -n` modify the directory stack without changing cwd.
        expect(targets("pushd -n /tmp/wt-a && git push && popd -n && git push")).toEqual([base, base]);
        expect(targets("cd /tmp/wt-a && cd - && git push")).toEqual([base]);
        expect(targets("cd ~/wt-home && git push")).toEqual([resolve(homedir(), "wt-home")]);
        expect(targets('git -C "$PWD/../wt-pwd" push')).toEqual([resolve(base, "../wt-pwd")]);
        expect(targets('WT=/tmp/wt-var && cd "$WT" && git push')).toEqual([resolve("/tmp/wt-var")]);
        expect(targets('export WT=/tmp/wt-exp && cd "$WT" && git push')).toEqual([resolve("/tmp/wt-exp")]);
        expect(targets('cd "$UNKNOWN_WT" && git push')).toEqual([null]);
        expect(targets('git -C "$UNKNOWN_WT" push')).toEqual([null]);
        expect(targets('cd "$UNKNOWN_WT" && git -C /tmp/abs-wt push')).toEqual([resolve("/tmp/abs-wt")]);
        // `--work-tree` / `GIT_WORK_TREE` do not change which git repo `git push` publishes.
        expect(targets("GIT_WORK_TREE=/tmp/wt-env git -C /tmp/repo-a push")).toEqual([resolve("/tmp/repo-a")]);
        expect(extractGitPushTargets("git --git-dir=/tmp/one/.git --work-tree=/tmp/two push", base)).toEqual([
            { cwd: base, gitDir: resolve("/tmp/one/.git") },
        ]);
        expect(extractGitPushTargets("export GIT_DIR=/tmp/exp/.git && git -C /tmp/other push", base)).toEqual([
            { cwd: resolve("/tmp/other"), gitDir: resolve("/tmp/exp/.git") },
        ]);
        expect(extractGitPushTargets("export GIT_DIR; GIT_DIR=/tmp/exp2/.git; git push", base)).toEqual([
            { cwd: base, gitDir: resolve("/tmp/exp2/.git") },
        ]);
        expect(extractGitPushTargets('export GIT_DIR="$UNKNOWN_GD" && git push', base)).toEqual([
            { cwd: base, gitDir: null },
        ]);
        expect(extractGitPushTargets("git --git-dir=/tmp/repo/.git/worktrees/wt1 push", base)).toEqual([
            { cwd: base, gitDir: resolve("/tmp/repo/.git/worktrees/wt1") },
        ]);
        expect(targets("env FOO=1 git -C /tmp/wt-wrapped push 2>&1")).toEqual([resolve("/tmp/wt-wrapped")]);
        expect(targets("env --chdir /tmp/wt-chdir git push")).toEqual([resolve("/tmp/wt-chdir")]);
        expect(targets("env --chdir=/tmp/wt-chdir2 git push")).toEqual([resolve("/tmp/wt-chdir2")]);
        expect(targets("time -p nice -n5 git -C /tmp/wt-nice push")).toEqual([resolve("/tmp/wt-nice")]);
        expect(targets("git push --delete origin old && git -C /tmp/wt-real push origin feat")).toEqual([
            resolve("/tmp/wt-real"),
        ]);
        expect(targets("if true; then cd /tmp/wt-if && git push; fi")).toEqual([resolve("/tmp/wt-if")]);
        // `git push origin :` pushes matching branches (NOT a deletion).
        expect(targets("git push origin :")).toEqual([base]);
        expect(targets("git push origin :old-branch feat")).toEqual([base]);
        expect(targets("git push --tags origin :old-branch")).toEqual([base]);
        expect(targets("git push -o ci.skip origin :old-branch")).toEqual([]);
        // Heredoc bodies must not be interpreted as executable commands.
        expect(targets("cat <<'EOF'\ngit push origin main\nEOF")).toEqual([]);
        expect(targets("cat <<-EOF && git -C /tmp/wt-hd push\n\tgit push\n\tEOF")).toEqual([resolve("/tmp/wt-hd")]);
        // Non-ASCII whitespace (e.g. NBSP) must not hang the tokenizer.
        expect(targets("git\u00A0push")).toEqual([]);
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

    it("inspects the target linked worktree instead of the primary checkout for git -C and cd && git push (#324)", () => {
        const { repo } = mkTempGitRepo();
        const env = cleanGitEnv();

        // Advance origin/main with a perf-relevant commit, then leave the primary checkout
        // on a diverged older branch that has an unreviewed perf-relevant change.
        const forkSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim();
        commitFile(repo, "scripts/pre-push-ci.mjs", "export const ci = 1;\n", "fix(ci): update prepush");
        execFileSync("git", ["push", "origin", "main"], { cwd: repo, env, stdio: "ignore" });
        execFileSync("git", ["checkout", "-b", "old-primary-branch", forkSha], { cwd: repo, env, stdio: "ignore" });
        commitFile(repo, "src/codegen/old-primary.ts", "export const old = 1;\n", "feat: unreviewed primary change");

        // Linked worktree cut from origin/main with a workflow-only commit
        const wtWorkflow = join(repo, "..", "wt workflow");
        execFileSync("git", ["worktree", "add", "-b", "fix-workflow", wtWorkflow, "origin/main"], {
            cwd: repo,
            env,
            stdio: "ignore",
        });
        commitFile(wtWorkflow, ".github/workflows/release-please.yml", "name: release\n", "fix(ci): workflow only");

        // Linked worktree cut BEFORE origin/main's perf commit with a workflow-only commit (diverged from origin/main)
        const wtDiverged = join(repo, "..", "wt-diverged");
        execFileSync("git", ["worktree", "add", "-b", "fix-diverged", wtDiverged, forkSha], {
            cwd: repo,
            env,
            stdio: "ignore",
        });
        commitFile(wtDiverged, ".github/workflows/release-please.yml", "name: diverged\n", "fix(ci): diverged workflow only");

        // Linked worktree with an unreviewed perf-relevant commit
        const wtPerf = join(repo, "..", "wt-perf");
        execFileSync("git", ["worktree", "add", "-b", "feat-perf", wtPerf, "origin/main"], {
            cwd: repo,
            env,
            stdio: "ignore",
        });
        commitFile(wtPerf, "src/codegen/wt-hot.ts", "export const hot = 1;\n", "perf: worktree hot path");

        const runClaudeHook = (command: string) =>
            JSON.parse(
                execFileSync("node", [SCRIPT], {
                    cwd: repo,
                    env,
                    input: JSON.stringify({
                        hook_event_name: "PreToolUse",
                        cwd: repo,
                        tool_input: { command },
                    }),
                    encoding: "utf8",
                }),
            );

        const runAgyHook = (command: string) =>
            JSON.parse(
                execFileSync("node", [SCRIPT], {
                    cwd: repo,
                    env,
                    input: JSON.stringify({
                        hookEventName: "PreToolUse",
                        cwd: repo,
                        toolCall: { args: { CommandLine: command } },
                    }),
                    encoding: "utf8",
                }),
            );

        // 1. Workflow-only worktree must be ALLOWED via both `git -C` and `cd && git push`,
        //    even though primary checkout has unreviewed perf changes and paths contain spaces.
        expect(runClaudeHook(`git -C "${wtWorkflow}" push -u origin fix-workflow`)).toEqual({});
        expect(runClaudeHook(`cd "${wtWorkflow}" && git push -u origin fix-workflow`)).toEqual({});
        expect(runAgyHook(`git -C "${wtWorkflow}" push -u origin fix-workflow`).decision).toBe("allow");
        expect(runAgyHook(`cd "${wtWorkflow}" && git push -u origin fix-workflow`).decision).toBe("allow");

        // 2. Diverged workflow-only worktree must NOT blame perf commits that only exist on origin/main.
        expect(evaluateGate(wtDiverged).allow).toBe(true);
        expect(runClaudeHook(`git -C "${wtDiverged}" push -u origin fix-diverged`)).toEqual({});

        // 3. Worktree with an unreviewed perf commit must be BLOCKED citing the worktree's file,
        //    even when primary checkout is clean on origin/main.
        execFileSync("git", ["checkout", "main"], { cwd: repo, env, stdio: "ignore" });
        const blockedC = runClaudeHook(`git -C "${wtPerf}" push -u origin feat-perf`);
        expect(blockedC.hookSpecificOutput.permissionDecision).toBe("deny");
        expect(blockedC.hookSpecificOutput.permissionDecisionReason).toContain("src/codegen/wt-hot.ts");

        const blockedCd = runAgyHook(`cd "${wtPerf}" && git push -u origin feat-perf`);
        expect(blockedCd.decision).toBe("deny");
        expect(blockedCd.reason).toContain("src/codegen/wt-hot.ts");

        // Linked worktree `--git-dir` and `export GIT_DIR=...` must inspect that worktree's HEAD directly.
        const wtPerfGitDir = execFileSync("git", ["rev-parse", "--git-dir"], {
            cwd: wtPerf,
            env,
            encoding: "utf8",
        }).trim();
        const blockedGitDir = runClaudeHook(`git --git-dir="${wtPerfGitDir}" push -u origin feat-perf`);
        expect(blockedGitDir.hookSpecificOutput.permissionDecision).toBe("deny");
        expect(blockedGitDir.hookSpecificOutput.permissionDecisionReason).toContain("src/codegen/wt-hot.ts");

        const blockedExportGitDir = runClaudeHook(`export GIT_DIR="${wtPerfGitDir}" && git push -u origin feat-perf`);
        expect(blockedExportGitDir.hookSpecificOutput.permissionDecision).toBe("deny");
        expect(blockedExportGitDir.hookSpecificOutput.permissionDecisionReason).toContain("src/codegen/wt-hot.ts");

        // 4. Unresolved shell variable target defers to .githooks/pre-push instead of inspecting primary checkout.
        execFileSync("git", ["checkout", "old-primary-branch"], { cwd: repo, env, stdio: "ignore" });
        expect(runClaudeHook('cd "$UNSET_WORKTREE" && git push -u origin feat')).toEqual({});
        expect(runAgyHook('git -C "$UNSET_WORKTREE" push -u origin feat').decision).toBe("allow");
        expect(runClaudeHook('export GIT_DIR="$UNSET_GIT_DIR" && git push -u origin feat')).toEqual({});
    });
});

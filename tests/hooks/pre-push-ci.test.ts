import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { buildPrePushPlan, formatPerfGateNotice } from "../../scripts/pre-push-ci.mjs";

const PERF_GATE_SCRIPT = resolve("scripts/hooks/pre-push-perf-gate.mjs");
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

function mkTempGitRepo(): string {
    const base = makeTempDir("edict-prepush-ci-");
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
    return repo;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("scripts/pre-push-ci.mjs", () => {
    it("schedules build:compiler in phase 1 before build:browser and validate-examples in phase 2 (#311)", () => {
        const freshDir = makeTempDir("edict-fresh-wt-");
        const plan = buildPrePushPlan(freshDir, []);

        const p1Labels = plan.phase1.map((s) => s.label);
        const p2Labels = plan.phase2.map((s) => s.label);

        expect(p1Labels).toContain("tsc");
        expect(p1Labels).toContain("build:compiler");
        expect(p2Labels).not.toContain("build:compiler");
        expect(p2Labels).toContain("validate-examples");
        expect(p2Labels).toContain("build:browser");
        expect(p2Labels).toContain("build:quickjs");
    });

    it("rebuilds browser bundles when browser-full.bundle.js is missing or bootstrap/ changed, and skips when outputs exist and unrelated files changed", () => {
        const dir = makeTempDir("edict-dist-check-");
        mkdirSync(join(dir, "dist"), { recursive: true });
        writeFileSync(join(dir, "dist/browser.bundle.js"), "", "utf8");
        writeFileSync(join(dir, "dist/edict-quickjs-check.js"), "", "utf8");

        // Missing browser-full.bundle.js -> must still build browser
        expect(buildPrePushPlan(dir, ["README.md"]).needsBrowser).toBe(true);
        expect(buildPrePushPlan(dir, ["README.md"]).needsQuickjs).toBe(false);

        // Both bundles exist + unrelated change -> skip both
        writeFileSync(join(dir, "dist/browser-full.bundle.js"), "", "utf8");
        expect(buildPrePushPlan(dir, ["README.md"]).needsBrowser).toBe(false);
        expect(buildPrePushPlan(dir, ["README.md"]).needsQuickjs).toBe(false);

        // Bootstrap compiler change -> must rebuild browser (embeds dist/compiler.wasm)
        expect(buildPrePushPlan(dir, ["bootstrap/compiler.edict.json"]).needsBrowser).toBe(true);
    });

    it("reports pending, signed-off, and uncommitted performance gate status during ci:prepush (#313)", () => {
        const repo = mkTempGitRepo();
        const env = cleanGitEnv();

        // Suppressed when .githooks/pre-push already passed the gate
        expect(formatPerfGateNotice(repo, { EDICT_PREPUSH_PERF_GATE_PASSED: "1" })).toBeNull();

        // Uncommitted perf-relevant file -> informational notice
        mkdirSync(join(repo, "bootstrap"), { recursive: true });
        writeFileSync(join(repo, "bootstrap/compiler.edict.json"), "{}\n", "utf8");
        const dirtyNotice = formatPerfGateNotice(repo, {});
        expect(dirtyNotice).toContain("may arm after committing");
        expect(dirtyNotice).toContain("bootstrap/compiler.edict.json");

        // Committed perf-relevant file -> pending warning with commands
        execFileSync("git", ["add", "bootstrap/compiler.edict.json"], { cwd: repo, env });
        execFileSync("git", ["commit", "-m", "perf: edit compiler"], { cwd: repo, env, stdio: "ignore" });
        const pendingNotice = formatPerfGateNotice(repo, {});
        expect(pendingNotice).toContain("PENDING");
        expect(pendingNotice).toContain("bootstrap/compiler.edict.json");
        expect(pendingNotice).toContain("npm run perf:check");
        expect(pendingNotice).toContain("npm run perf:signoff");

        // After sign-off -> reports signed off
        execFileSync(
            "node",
            [PERF_GATE_SCRIPT, "--signoff", "Audited compiler.edict.json; no further win"],
            { cwd: repo, env, encoding: "utf8" },
        );
        const signedNotice = formatPerfGateNotice(repo, {});
        expect(signedNotice).toContain("perf-gate");
        expect(signedNotice).toContain("signed off");

        // Signed-off HEAD + new uncommitted perf edit -> reports BOTH sign-off and upcoming re-arm
        mkdirSync(join(repo, "src/codegen"), { recursive: true });
        writeFileSync(join(repo, "src/codegen/next.ts"), "export const n = 1;\n", "utf8");
        const signedDirtyNotice = formatPerfGateNotice(repo, {});
        expect(signedDirtyNotice).toContain("signed off");
        expect(signedDirtyNotice).toContain("may arm after committing");
        expect(signedDirtyNotice).toContain("src/codegen/next.ts");
    });
});

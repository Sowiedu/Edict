#!/usr/bin/env node
// =============================================================================
// Fast Local Pre-Push CI Runner
// =============================================================================
// Parallelizes independent static checks, skips unchanged browser/QuickJS
// bundle rebuilds (unless their sources changed or outputs are missing), uses
// the content-hashed Stage 2 compiler cache, and runs the full uninstrumented
// Vitest suite (~11-12s vs 51-84s serial ci:local with V8 --coverage).
//
// Full coverage + browser/QuickJS bundles still run via `npm run ci:local`
// and in GitHub Actions CI.

import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = process.cwd();

function getChangedFiles() {
    try {
        const base =
            execFileSync("git", ["rev-parse", "@{upstream}"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        const out = execFileSync("git", ["diff", "--name-only", `${base}..HEAD`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        return out ? out.split("\n").filter(Boolean) : [];
    } catch {
        return null; // Unknown upstream: run conservative full build
    }
}

function runCmd(label, cmd, args) {
    return new Promise((resolvePromise, rejectPromise) => {
        const t0 = performance.now();
        const child = spawn(cmd, args, {
            cwd: ROOT,
            stdio: ["ignore", "pipe", "pipe"],
            env: process.env,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.on("close", (code) => {
            const sec = ((performance.now() - t0) / 1000).toFixed(2);
            if (code === 0) {
                console.log(`  ✓ ${label} (${sec}s)`);
                resolvePromise();
            } else {
                process.stderr.write(`\n❌ ${label} failed (exit ${code}, ${sec}s):\n${stdout}${stderr}\n`);
                rejectPromise(new Error(`${label} failed with exit code ${code}`));
            }
        });
    });
}

function runInherited(label, cmd, args, env = process.env) {
    return new Promise((resolvePromise, rejectPromise) => {
        const t0 = performance.now();
        const child = spawn(cmd, args, {
            cwd: ROOT,
            stdio: "inherit",
            env,
        });
        child.on("close", (code) => {
            const sec = ((performance.now() - t0) / 1000).toFixed(2);
            if (code === 0) {
                console.log(`  ✓ ${label} (${sec}s)`);
                resolvePromise();
            } else {
                rejectPromise(new Error(`${label} failed with exit code ${code}`));
            }
        });
    });
}

async function main() {
    const tAll = performance.now();
    const changed = getChangedFiles();

    const needsBrowser =
        changed === null ||
        !existsSync(resolve(ROOT, "dist/browser.bundle.js")) ||
        changed.some((f) =>
            f.startsWith("src/browser") ||
            f === "src/check-browser.ts" ||
            f === "src/check-browser-full.ts" ||
            f === "scripts/build-browser.ts",
        );

    const needsQuickjs =
        changed === null ||
        !existsSync(resolve(ROOT, "dist/edict-quickjs-check.js")) ||
        changed.some((f) =>
            f.startsWith("src/quickjs/") ||
            f === "scripts/build-quickjs-bundle.ts",
        );

    // Phase 1: Parallel static checks + compilation
    await Promise.all([
        runCmd("typecheck", "npm", ["run", "typecheck"]),
        runCmd("check:jsdoc", "npm", ["run", "check:jsdoc"]),
        runCmd("sync-server-json", "npm", ["run", "sync-server-json"]),
        runCmd("tsc", "npx", ["tsc"]),
    ]);

    // Phase 2: Cached Stage 2 compiler check + conditional browser/QuickJS bundles + example validation in parallel
    const phase2 = [
        runCmd("build:compiler", "npm", ["run", "build:compiler"]),
        runCmd("validate-examples", "npm", ["run", "validate-examples"]),
    ];
    if (needsBrowser) phase2.push(runCmd("build:browser", "npm", ["run", "build:browser"]));
    if (needsQuickjs) phase2.push(runCmd("build:quickjs", "npm", ["run", "build:quickjs"]));
    await Promise.all(phase2);

    // Phase 3: Full Vitest suite (uninstrumented for speed & accurate microbenchmarks;
    // V8 --coverage runs in GitHub Actions CI and `npm run ci:local`).
    // Strip Git hook environment variables (GIT_DIR, GIT_WORK_TREE, etc.) that Git
    // exports when invoking .githooks/pre-push in a linked worktree, so tests creating
    // temporary git repositories never operate on the developer's real repo.
    const cleanTestEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
    );
    await runInherited("vitest (full suite)", "npx", ["vitest", "run", "--reporter=dot"], cleanTestEnv);

    const totalSec = ((performance.now() - tAll) / 1000).toFixed(2);
    console.log(`✅ Fast pre-push CI passed in ${totalSec}s.`);
}

main().catch((err) => {
    console.error(`❌ Pre-push CI failed: ${err.message}`);
    process.exit(1);
});

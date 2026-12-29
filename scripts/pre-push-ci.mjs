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
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateGate, getUncommittedPerfFiles } from "./hooks/pre-push-perf-gate.mjs";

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

export function buildPrePushPlan(root, changed) {
    const needsBrowser =
        changed === null ||
        !existsSync(resolve(root, "dist/browser.bundle.js")) ||
        !existsSync(resolve(root, "dist/browser-full.bundle.js")) ||
        changed.some((f) =>
            f.startsWith("src/browser") ||
            f === "src/check-browser.ts" ||
            f === "src/check-browser-full.ts" ||
            f === "scripts/build-browser.ts" ||
            f.startsWith("bootstrap/"),
        );

    const needsQuickjs =
        changed === null ||
        !existsSync(resolve(root, "dist/edict-quickjs-check.js")) ||
        changed.some((f) =>
            f.startsWith("src/quickjs/") ||
            f === "scripts/build-quickjs-bundle.ts",
        );

    // Phase 1: Parallel static checks, TypeScript emit, and Stage 2 compiler WASM build.
    // build:compiler reads bootstrap/* + src/* via tsx and writes dist/compiler.wasm +
    // dist/wat-disassembler.wasm, so running it in Phase 1 guarantees both dist/*.js and
    // dist/*.wasm exist before Phase 2 starts build:browser and validate-examples.
    const phase1 = [
        { label: "typecheck", cmd: "npm", args: ["run", "typecheck"] },
        { label: "check:jsdoc", cmd: "npm", args: ["run", "check:jsdoc"] },
        { label: "sync-server-json", cmd: "npm", args: ["run", "sync-server-json"] },
        { label: "tsc", cmd: "npx", args: ["tsc"] },
        { label: "build:compiler", cmd: "npm", args: ["run", "build:compiler"] },
    ];

    // Phase 2: Example validation and conditional browser/QuickJS bundles (all depend on Phase 1 outputs)
    const phase2 = [
        { label: "validate-examples", cmd: "npm", args: ["run", "validate-examples"] },
    ];
    if (needsBrowser) phase2.push({ label: "build:browser", cmd: "npm", args: ["run", "build:browser"] });
    if (needsQuickjs) phase2.push({ label: "build:quickjs", cmd: "npm", args: ["run", "build:quickjs"] });

    return { phase1, phase2, needsBrowser, needsQuickjs };
}

export function formatPerfGateNotice(root, env = process.env) {
    if (env.EDICT_PREPUSH_PERF_GATE_PASSED === "1") {
        return null;
    }
    const gate = evaluateGate(root);
    if (!gate.allow && gate.info) {
        const shortSha = gate.info.head.slice(0, 7);
        const fileList = gate.info.perfFiles.slice(0, 12).map((f) => `  - ${f}`).join("\n");
        const more = gate.info.perfFiles.length > 12 ? `\n  ... (+${gate.info.perfFiles.length - 12} more)` : "";
        return [
            `⚠ 100x perf gate PENDING for HEAD ${shortSha} (${gate.info.perfFiles.length} perf file(s)):`,
            fileList + more,
            `  git push will block until you audit these hot paths and run:`,
            `    npm run perf:check`,
            `    npm run perf:signoff -- "<what you audited and why nothing worthwhile is left>"`,
        ].join("\n");
    }
    const lines = [`  ✓ perf-gate (${gate.reason})`];
    const dirty = getUncommittedPerfFiles(root);
    if (dirty.length > 0) {
        const fileList = dirty.slice(0, 12).map((f) => `  - ${f}`).join("\n");
        const more = dirty.length > 12 ? `\n  ... (+${dirty.length - 12} more)` : "";
        lines.push(
            `ℹ 100x perf gate may arm after committing ${dirty.length} uncommitted perf file(s):`,
            fileList + more,
            `  Run \`npm run perf:check\` after committing.`,
        );
    }
    return lines.join("\n");
}

async function main() {
    const tAll = performance.now();
    const changed = getChangedFiles();
    const { phase1, phase2 } = buildPrePushPlan(ROOT, changed);

    // Phase 1: Parallel static checks + compilation + Stage 2 compiler WASM build
    await Promise.all(phase1.map((step) => runCmd(step.label, step.cmd, step.args)));

    // Phase 2: Example validation + conditional browser/QuickJS bundles in parallel
    await Promise.all(phase2.map((step) => runCmd(step.label, step.cmd, step.args)));

    // Phase 3: Full Vitest suite (uninstrumented for speed & accurate microbenchmarks;
    // V8 --coverage runs in GitHub Actions CI and `npm run ci:local`).
    // Strip Git hook environment variables (GIT_DIR, GIT_WORK_TREE, etc.) that Git
    // exports when invoking .githooks/pre-push in a linked worktree, so tests creating
    // temporary git repositories never operate on the developer's real repo.
    const cleanTestEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
    );
    await runInherited("vitest (full suite)", "npx", ["vitest", "run", "--reporter=dot"], cleanTestEnv);

    const perfNotice = formatPerfGateNotice(ROOT, process.env);
    if (perfNotice) {
        console.log(perfNotice);
    }

    const totalSec = ((performance.now() - tAll) / 1000).toFixed(2);
    console.log(`✅ Fast pre-push CI passed in ${totalSec}s.`);
}

function canonicalPath(p) {
    try {
        return realpathSync(p);
    } catch {
        return resolve(p);
    }
}

const invokedDirectly =
    typeof process.argv[1] === "string" &&
    canonicalPath(resolve(process.argv[1])) === canonicalPath(fileURLToPath(import.meta.url));

if (invokedDirectly) {
    main().catch((err) => {
        console.error(`❌ Pre-push CI failed: ${err.message}`);
        process.exit(1);
    });
}

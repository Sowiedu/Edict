// =============================================================================
// Build Browser Bundles - esbuild script for browser-compatible ESM
// =============================================================================
// Produces two bundles:
//   1. dist/browser.bundle.js       - lightweight (phases 1-3, lint, patch, compose)
//   2. dist/browser-full.bundle.js  - full pipeline (+ embedded Stage 2 compiler.wasm,
//                                     wat-disassembler.wasm, Z3 contracts, WASM execution)
//
// Usage: tsx scripts/build-browser.ts [--full-only]

import { build, type BuildResult, type Plugin } from "esbuild";
import { readFileSync, copyFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf-8")) as { version: string };
const fullOnly = process.argv.includes("--full-only");

function reportSize(result: BuildResult): void {
    const outputs = result.metafile!.outputs;
    for (const [file, info] of Object.entries(outputs)) {
        if (file.endsWith(".js")) {
            const sizeMB = info.bytes / 1048576;
            const display = sizeMB >= 1
                ? `${sizeMB.toFixed(1)} MB`
                : `${(info.bytes / 1024).toFixed(1)} KB`;
            console.log(`✓ ${file}: ${display}`);
        }
    }
}

function verifyNoNodeImports(bundlePath: string): void {
    const content = readFileSync(bundlePath, "utf-8");
    const lines = content.split("\n");
    const nodeImportLines = lines.filter(line => {
        if (line.length === 0 || line[0] === " " || line[0] === "\t") return false;
        const trimmed = line.trim();
        return (
            (trimmed.startsWith("import ") && trimmed.includes('"node:')) ||
            trimmed.includes('require("node:')
        );
    });
    if (nodeImportLines.length > 0) {
        console.error(`✗ ${bundlePath} contains ${nodeImportLines.length} Node.js imports - this is a bug!`);
        for (const line of nodeImportLines) console.error(`  → ${line.trim()}`);
        process.exit(1);
    } else {
        console.log(`✓ ${bundlePath}: no Node.js imports detected`);
    }
}

// ---------------------------------------------------------------------------
// Bundle 1: Lightweight browser (phases 1-3)
// ---------------------------------------------------------------------------
if (!fullOnly) {
    console.log("\n--- Building lightweight browser bundle ---");
    const lightResult = await build({
        entryPoints: ["dist/browser.js"],
        bundle: true,
        format: "esm",
        target: "es2022",
        outfile: "dist/browser.bundle.js",
        sourcemap: true,
        minify: false,
        treeShaking: true,
        metafile: true,
        banner: {
            js: `// edict-lang v${pkg.version} - browser bundle (phases 1-3, lint, patch, compose)\n// https://github.com/Sowiedu/Edict\n`,
        },
    });
    reportSize(lightResult);
    verifyNoNodeImports("dist/browser.bundle.js");
}

// ---------------------------------------------------------------------------
// Bundle 2: Full browser (phases 1-5 + embedded Stage 2 WASM + execution)
// ---------------------------------------------------------------------------
console.log("\n--- Building full browser bundle ---");

const compilerWasmPath = resolve("dist/compiler.wasm");
const watDisasmWasmPath = resolve("dist/wat-disassembler.wasm");
if (!existsSync(compilerWasmPath) || !existsSync(watDisasmWasmPath)) {
    throw new Error(
        "dist/compiler.wasm and dist/wat-disassembler.wasm must be built before build-browser.ts (run `npm run build:compiler`)",
    );
}
const compilerWasmBase64 = readFileSync(compilerWasmPath).toString("base64");
const watDisasmWasmBase64 = readFileSync(watDisasmWasmPath).toString("base64");

// Node modules that appear on dead code paths in the browser bundle.
const nodeModuleShim: Plugin = {
    name: "node-module-shim",
    setup(b) {
        const nodeModules = [
            "node:crypto",
            "node:child_process",
            "node:fs",
            "node:path",
            "node:worker_threads",
            "module",
        ];
        const filter = new RegExp(`^(${nodeModules.map(m => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`);
        b.onResolve({ filter }, args => ({
            path: args.path,
            namespace: "node-shim",
        }));
        b.onLoad({ filter: /.*/, namespace: "node-shim" }, () => ({
            contents: `export default new Proxy({}, { get: () => () => {} }); export const Worker = class {}; export const createHash = () => ({ update: () => ({ digest: () => "" }) }); export const createHmac = () => ({ update: () => ({ digest: () => "" }) }); export const readFileSync = () => ""; export const writeFileSync = () => {}; export const execFileSync = () => ""; export const resolve = (...args) => args[args.length - 1] || ""; export const relative = () => ""; export const isAbsolute = () => false; export const sep = "/"; export const register = () => {};`,
            loader: "js",
        }));
    },
};

// Virtual entry plugin that embeds Stage 2 `compiler.wasm` and pure-Edict
// `wat-disassembler.wasm` as Uint8Array bytes and preloads them automatically
// when WebAssembly is available in the host browser/worker runtime.
const embeddedStage2Entry: Plugin = {
    name: "embedded-stage2-wasm",
    setup(b) {
        b.onResolve({ filter: /^virtual:browser-full-entry$/ }, () => ({
            path: "virtual:browser-full-entry",
            namespace: "embedded-stage2",
        }));
        b.onLoad({ filter: /.*/, namespace: "embedded-stage2" }, () => ({
            resolveDir: resolve("dist"),
            loader: "js",
            contents: `
import { setCompilerWasmBytes, setWatDisassemblerWasmBytes } from "./browser-full.js";
export * from "./browser-full.js";

function __decodeBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

if (typeof WebAssembly !== "undefined" && typeof atob === "function") {
    setCompilerWasmBytes(__decodeBase64(${JSON.stringify(compilerWasmBase64)}));
    setWatDisassemblerWasmBytes(__decodeBase64(${JSON.stringify(watDisasmWasmBase64)}));
}
`,
        }));
    },
};

const fullResult = await build({
    entryPoints: ["virtual:browser-full-entry"],
    bundle: true,
    format: "esm",
    target: "es2022",
    outfile: "dist/browser-full.bundle.js",
    sourcemap: true,
    minify: false,
    treeShaking: true,
    metafile: true,
    plugins: [embeddedStage2Entry, nodeModuleShim],
    define: { global: "globalThis" },
    banner: {
        js: `// edict-lang v${pkg.version} - browser-full bundle (phases 1-5, embedded Stage 2 WASM compiler + WAT disassembler, Z3 contracts)\n// https://github.com/Sowiedu/Edict\n`,
    },
});
reportSize(fullResult);
verifyNoNodeImports("dist/browser-full.bundle.js");

// ---------------------------------------------------------------------------
// Copy Z3 WASM assets - required for contract verification in the browser
// ---------------------------------------------------------------------------
console.log("\n--- Copying Z3 assets ---");
const z3Dir = resolve("node_modules/z3-solver/build");
for (const file of ["z3-built.js", "z3-built.wasm"]) {
    const src = resolve(z3Dir, file);
    const dst = resolve("dist", file);
    if (existsSync(src)) {
        copyFileSync(src, dst);
        const sizeMB = readFileSync(dst).length / 1048576;
        const display = sizeMB >= 1
            ? `${sizeMB.toFixed(1)} MB`
            : `${(readFileSync(dst).length / 1024).toFixed(1)} KB`;
        console.log(`✓ dist/${file}: ${display}`);
    } else {
        console.warn(`⚠ ${src} not found - Z3 contract verification will not work in browser`);
    }
}

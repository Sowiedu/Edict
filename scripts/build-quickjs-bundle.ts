// =============================================================================
// Build QuickJS-Compatible Bundle - IIFE format for evaluation inside QuickJS
// =============================================================================
// Produces:
//   dist/edict-quickjs-check.js  - lightweight pure-JS check pipeline (phases 1-3)
//
// Note: dist/edict-quickjs-full.js was retired in v2.0.0 when the Stage 0
// TypeScript compiler backend was deleted (QuickJS has no WebAssembly engine).
// For standalone compilation use dist/compiler.wasm or dist/edict.wasm.
//
// QuickJS does not support ESM import, so we use IIFE format wrapping
// all exports in globalThis.Edict.
//
// Usage: tsx scripts/build-quickjs-bundle.ts

import { build, type Plugin } from "esbuild";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf-8")) as { version: string };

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
        const filter = new RegExp(
            `^(${nodeModules.map(m => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
        );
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

function reportSize(file: string, bytes: number): void {
    const sizeMB = bytes / 1048576;
    const display = sizeMB >= 1
        ? `${sizeMB.toFixed(1)} MB`
        : `${(bytes / 1024).toFixed(1)} KB`;
    console.log(`✓ ${file}: ${display}`);
}

console.log("\n--- Building QuickJS check-only bundle (IIFE) ---");
const checkResult = await build({
    entryPoints: ["dist/browser.js"],
    bundle: true,
    format: "iife",
    globalName: "Edict",
    target: "es2020",
    outfile: "dist/edict-quickjs-check.js",
    minify: false,
    treeShaking: true,
    metafile: true,
    plugins: [nodeModuleShim],
    banner: {
        js: `// edict-lang v${pkg.version} - QuickJS check bundle (phases 1-3)\n`,
    },
});
for (const [file, info] of Object.entries(checkResult.metafile!.outputs)) {
    if (file.endsWith(".js")) reportSize(file, info.bytes);
}

console.log("\n✓ QuickJS bundle script complete\n");

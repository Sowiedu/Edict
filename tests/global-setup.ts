// =============================================================================
// Vitest Global Setup - Ensure Stage 2 WASM Artifacts Exist in Fresh Worktrees
// =============================================================================
// Runs once per Vitest invocation before worker threads start. When `dist/compiler.wasm`
// and `dist/wat-disassembler.wasm` already exist and match the SHA-256 stamp of
// `bootstrap/`, this is a fast hash check (~10ms). In a fresh git worktree (or after
// editing `bootstrap/*.edict.json`), it builds both binaries via the pure self-hosted
// bootstrap chain so Stage 2 and WAT disassembler tests never fail or silently skip.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ensureCompilerWasmArtifacts } from "../scripts/build-compiler-wasm.js";

export function setup(): void {
    const rootDir = process.cwd();
    if (!existsSync(resolve(rootDir, "bootstrap/compiler.wasm"))) {
        return;
    }
    ensureCompilerWasmArtifacts(rootDir, { force: false, quiet: true });
}

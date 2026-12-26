# ADR 0001: Zero-TypeScript Self-Hosted Edict + WASI Preview 2 + Native AOT Binaries

- **Status:** Accepted (Milestone 1 in progress)
- **Date:** 2026-12-26
- **Deciders:** Patrick Probst

## Context

Edict's Stage 2 self-hosted compiler (`dist/compiler.wasm`, `469,378 B`) already compiles itself to an exact bit-for-bit fixed point (`Stage 2 === Stage 3`), and production apps like Mission Control have reached pure-logic saturation in Edict (63 modules, zero duplicate TS logic). However, ~83k lines of TypeScript remain in the Edict repository:

1. `scripts/build-self-hosted-compiler.ts` (~12.3k LOC) + `src/codegen/wasm-*-builtins.ts` (~39.9k LOC) still generate `bootstrap/compiler.edict.json` and bake in WASM builtin bodies from TypeScript.
2. `src/contracts/` (~20.3k LOC) still runs Tier-1 synchronous SMT (`sound-solver`), termination checking, `proven-safe` bounds/div erasure, and Z3 orchestration in TypeScript.
3. `src/codegen/self-hosted-compiler.ts` still calls TypeScript `expandCompact`, `migrateToLatest`, `precompileRegexNfaBytes`, and `disassembleWasmToWat` around Stage 2.
4. Compiler tools (`lint`, `patch`, `compose`, `incremental`, `ts-bridge`, `mcp`) still live in TypeScript.
5. Compiled Edict binaries currently require a Node/browser/Workers JS host for OS, filesystem, CLI, HTTP, and socket I/O.

## Decision

Move Edict to a **zero-TypeScript self-hosted compiler + WASI Preview 2 target + standalone native AOT binaries (via Wasmtime/Cranelift)** in four clean milestones:

1. **Milestone 1 - WASI Target, Native AOT Compilation, and Self-Contained Stage 2 Pre/Post Passes:**
   - Add first-class WASI I/O builtins (`stdout_write`, `stderr_write`, `stdin_read_all`, `cli_args`, `env_get`, `clock_now_ms`, `fs_read_file`, `fs_write_file`, `proc_exit`) with both Node host-adapter support and zero-JS `wasi_snapshot_preview1` / WASI Preview 2 codegen (`compileToWasi`, `compileToNativeAot` via `wasmtime compile`).
   - Move compact AST expansion, schema migration, and static regex NFA precompilation inside `dist/compiler.wasm`.
   - Implement a pure-Edict WASM-to-WAT disassembler module compiled by Stage 2.
2. **Milestone 2 - Native Verification Inside `dist/compiler.wasm`:**
   - Port Tier-1 synchronous QF-LIA/interval SMT (`sound-solver`), termination checking, and `proven-safe` bounds/div erasure into `dist/compiler.wasm` (keeping Z3 optional via a thin host oracle only for nonlinear/quantified obligations).
3. **Milestone 3 - Pure-Edict Tooling & Standalone WASI/Native Compiler Binary:**
   - Port `lint`, `patch`, `compose`, `incremental`, and bridge codegen into Edict WASM.
   - Ship a standalone WASI Preview 2 / Wasmtime AOT native `edict` binary (compiler + MCP stdio server) with zero Node.js or TypeScript runtime dependency.
4. **Milestone 4 - Cutover & TypeScript Compiler Retirement:**
   - Freeze modular `.edict.json` sources as the canonical compiler source tree bootstrapped directly by the previous `edict.wasm` release.
   - Retire the Stage 0 TypeScript compiler backend and TS builder scripts (~70k+ LOC deleted).

## Consequences

- Every Edict program gains direct native execution (`wasmtime run` / Cranelift AOT `.cwasm` native binaries) with OS/file/CLI/env/clock/HTTP capabilities and zero Node/JS/TS overhead.
- Edict becomes genuinely self-hosted end-to-end without TypeScript in its build or runtime loop.
- Existing Node/browser/Cloudflare Workers consumers remain supported via the thin JS/WASM bridge throughout the cutover.

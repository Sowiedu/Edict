# ADR 0001: Zero-TypeScript Self-Hosted Edict + WASI Preview 2 + Native AOT Binaries

- **Status:** Accepted (Milestones 1, 2, 3, 4a, and 4b shipped; Milestone 4c cutover pending Patrick's approval)
- **Date:** 2026-12-26
- **Deciders:** Patrick Probst

## Context

Edict's Stage 2 self-hosted compiler (`dist/compiler.wasm`) already compiled itself to an exact bit-for-bit fixed point (`Stage 2 === Stage 3`), and production apps like Mission Control reached pure-logic saturation in Edict (63 modules, zero duplicate TS logic). However, ~83k lines of TypeScript remained in the Edict repository:

1. `scripts/build-self-hosted-compiler.ts` (~12.3k LOC) + `src/codegen/wasm-*-builtins.ts` (~39.9k LOC) still generated `bootstrap/compiler.edict.json` and baked in WASM builtin bodies from TypeScript.
2. `src/contracts/` (~20.3k LOC) still ran Tier-1 synchronous SMT (`sound-solver`), termination checking, `proven-safe` bounds/div erasure, and Z3 orchestration in TypeScript.
3. `src/codegen/self-hosted-compiler.ts` still called TypeScript `expandCompact`, `migrateToLatest`, `precompileRegexNfaBytes`, and `disassembleWasmToWat` around Stage 2.
4. Compiler tools (`lint`, `patch`, `compose`, `incremental`, `ts-bridge`, `mcp`) still lived in TypeScript.
5. Compiled Edict binaries required a Node/browser/Workers JS host for OS, filesystem, CLI, HTTP, and socket I/O.

## Decision

Move Edict to a **zero-TypeScript self-hosted compiler + WASI Preview 2 target + standalone native AOT binaries (via Wasmtime/Cranelift)** in four milestones.

## Shipped Status & Verified Benchmarks

### Milestone 1 - WASI Target, Native AOT Compilation, and Self-Contained Stage 2 Pre/Post Passes (Shipped)

- **WASI Preview 1 & Cranelift AOT (`compileToWasi`, `compileToNativeAot`):** First-class WASI builtins (`stdout_write`, `stderr_write`, `stdin_read_all`, `cli_args`, `env_get`, `clock_now_ms`, `fs_read_file`, `fs_write_file`, `proc_exit`) with zero-JS `wasi_snapshot_preview1` codegen and native Cranelift AOT precompilation via `wasmtime compile -O opt-level=2`.
- **WASI Preview 2 HTTP Server & Outgoing Client (`src/codegen/wasi-http-component.ts`):** Pure WASI P2 `wasi:http/incoming-handler` (`wasmtime serve`) and `wasi:http/outgoing-handler` components, verified at **0.42 ms p50** live HTTP serve latency under `wasmtime serve`.
- **Self-contained Stage 2 pre/post passes:** Compact AST expansion, schema migration, and static regex NFA precompilation live inside `dist/compiler.wasm`.
- **Pure-Edict WASM-to-WAT disassembler (`bootstrap/wat-disassembler.edict.json`):** Compiles via Stage 2 to a **0-import** `52,003 B` WASM module exporting `disassemble_wasm` with exact parity against TypeScript `disassembleWasmToWat`.

### Milestone 2 - Native Verification & Persistent Trie Inside `dist/compiler.wasm` (Shipped)

- **Stage 2 === Stage 3 bit-for-bit fixed point:** `dist/compiler.wasm` (`554,835 B`, 4.7% smaller than Stage 0, `sha256=2fb368b4795753a9…`) compiles `bootstrap/compiler.edict.json` to an identical byte stream.
- **Native Tier-1 QF-IDL/interval SMT verifier & path-fact propagation:** Lives directly inside `dist/compiler.wasm` (including short-circuit `and`/`or`/`implies` LHS path-fact propagation), proving contracted examples such as `examples/fibonacci.edict.json` with zero Z3 or JS host calls.
- **16-way lazy radix hash trie for persistent `map_*`:** Delivers 41.9x faster 50k-op map workloads and **81.1 ms** unchecked WASI self-compile of `compiler.edict.json` (**62.5 ms** via unified `dist/edict.cwasm`).

### Milestone 3 - Pure-Edict Tooling & Standalone Zero-Node WASI/AOT Server (Shipped)

- **Pure-Edict AST tooling (`bootstrap/edict-tools.edict.json`):** Compiles via Stage 2 to a **0-import** `45,716 B` WASM module exporting `edict_lint`, `edict_patch`, and `edict_compose`.
- **Pure-Edict TypeScript/JS bridge generator (`bootstrap/edict-bridge-gen.edict.json`):** Compiles via Stage 2 to a **0-import** `67,217 B` WASM module exporting `emit_bridge` for both `default` and strict Cloudflare `workers` targets (zero Node `Buffer`, zero runtime `new WebAssembly.Module`).
- **Zero-Node WASI + Cranelift AOT MCP server:** Live JSON-RPC 2.0 stdio sessions run in **5.3-7.5 ms** end-to-end with zero Node.js or TypeScript runtime overhead.

### Milestones 4a & 4b - Unified Standalone Binary & CI-Enforced 7-Step Zero-TS Bootstrap Chain (Shipped)

- **Unified standalone zero-Node binary (`scripts/build-edict-cli.ts`, `npm run build:edict-cli`):** Statically links all 5 pure-Edict modules (`dist/compiler.wasm` on memory 0, `wat-disassembler` on memory 1, `edict-tools` on memory 2, `cli-mcp-handler` on memory 3, `edict-bridge-gen` on memory 4) plus a pure-WASM WASI Preview 1 runtime into:
  - `dist/edict.wasm` (`768,823 B`, **0 JS/host imports**, ONLY 5 `wasi_snapshot_preview1` imports: `args_get`, `args_sizes_get`, `fd_read`, `fd_write`, `proc_exit`; validated by `wasm-tools validate`).
  - `dist/edict.cwasm` (`2,293,160 B`, Cranelift AOT `opt-level=2` in **~71 ms**).
- **Complete CLI + 8-tool MCP workflow:**
  - CLI subcommands: `version`, `check`, `compile [--checked] [--raw-wasm] [--wat]`, `lint`, `patch`, `compose`, `bridge [--target default|workers]`, and `mcp`.
  - MCP tools (`edict mcp`): `edict_version`, `edict_validate`, `edict_check`, `edict_compile`, `edict_lint`, `edict_patch`, `edict_compose`, and `edict_emit_bridge`.
- **7-Step Zero-TS Bootstrap Chain (`scripts/verify-zero-ts-bootstrap.mjs`, `npm run verify:zero-ts-bootstrap`):** Runs in GitHub Actions CI on every push and PR right after `npm run build` (`< 1 s` total):
  1. `compiler.edict.json` -> bit-for-bit identical `dist/compiler.wasm` (`554,835 B`, ~62.5 ms).
  2. `wat-disassembler.edict.json` -> 0-import valid WASM exporting `disassemble_wasm` (`52,003 B`, ~11.8 ms).
  3. `edict-tools.edict.json` -> 0-import valid WASM exporting `edict_lint`, `edict_patch`, `edict_compose` (`45,716 B`, ~12.8 ms).
  4. `edict-bridge-gen.edict.json` -> 0-import valid WASM exporting `emit_bridge` (`67,217 B`, ~10.9 ms).
  5. `examples/fibonacci.edict.json` (full Stage 2 check + native SMT proof, no `--checked`) -> `fib(10) === 55` (`530 B`, ~4.7 ms).
  6. `edict.cwasm lint` (~3.8 ms) + `edict.cwasm bridge --target workers` (~4.1 ms, strict Workers compliance) on `examples/fibonacci.edict.json`.
  7. `edict.cwasm mcp` live JSON-RPC 2.0 session exercising all 8 tools including `edict_emit_bridge` (~6.8 ms).

### Remaining Decision - Milestone 4c: Stage 0 TypeScript Compiler Retirement (Pending Patrick's Approval)

Milestone 4c is intentionally held behind an explicit cutover decision from Patrick:

- **Scope of cutover:** Freeze the canonical `.edict.json` bootstrap sources (`bootstrap/compiler.edict.json`, `bootstrap/wat-disassembler.edict.json`, `bootstrap/edict-tools.edict.json`, `bootstrap/edict-bridge-gen.edict.json`) as the sole compiler source tree bootstrapped by the prior `edict.wasm` release, and delete the retired Stage 0 TypeScript compiler backend and builder scripts (~70k LOC).
- **Preconditions already met:** Exact Stage 2 === Stage 3 fixed point, native QF-IDL SMT verification, 0-import pure-Edict tooling + bridge generator, unified 8-tool WASI/AOT binary, and CI-enforced 7-step Zero-TS Bootstrap Chain.
- **Open call before deleting Stage 0:** Confirm whether to keep a thin optional Z3 host oracle for nonlinear/quantified contracts and whether to split `bootstrap/compiler.edict.json` into modular source files before retiring `scripts/build-self-hosted-compiler.ts`.

## Consequences

- Every Edict program gains direct native execution (`wasmtime run` / Cranelift AOT `.cwasm` native binaries) and WASI Preview 2 HTTP serving with zero Node/JS/TS runtime overhead.
- Edict is verified end-to-end as a self-hosted zero-TS toolchain on every CI run.
- Existing Node/browser/Cloudflare Workers consumers remain supported via the pure-Edict-generated TypeScript bridges (`edict bridge` / `edict_emit_bridge`) throughout the Milestone 4c cutover.

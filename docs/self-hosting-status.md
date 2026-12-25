# Self-Hosting Status — Edict Compiler in WASM

> Definitive status of WASM self-hosting: what works, what's shipped, and remaining limitations.

**Date**: 2026-12-25
**Parent issue**: [#81](https://github.com/Sowiedu/Edict/issues/81)
**Related**: [#134](https://github.com/Sowiedu/Edict/issues/134) (feasibility study), [#156](https://github.com/Sowiedu/Edict/issues/156) (check-only PoC), [#198](https://github.com/Sowiedu/Edict/issues/198) (binaryen replacement), [#200](https://github.com/Sowiedu/Edict/issues/200) (packaging), [#205](https://github.com/Sowiedu/Edict/issues/205)–[#208](https://github.com/Sowiedu/Edict/issues/208) (custom QF-LIA solver)

---

## Executive Summary

**Edict is now truly self-hosted in two ways:**

1. **Edict compiling Edict (v3 default self-hosted compiler):** [`bootstrap/compiler.edict.json`](../bootstrap/compiler.edict.json) is a self-hosted Edict compiler written in pure functional Edict JSON AST (237 definitions, 24,124 AST nodes, 1,604 KB) and shipped prebuilt as `dist/compiler.wasm` (**99,170 B**). Stage 0 (TypeScript) compiles it to `stage1.wasm` (106,184 B); `stage1.wasm` compiles itself to `stage2.wasm` (99,170 B); `stage2.wasm` compiles itself to `stage3.wasm` (99,170 B), reaching a **bit-for-bit identical fixed point (`stage2 === stage3`)** that is **6.6% smaller** than Stage 0 with **40/40 (100%) example parity**, **37/37 (100%) error-recovery corpus parity** (matching TypeScript error types across schema, resolver, type, complexity, effect, approval, and contract checks), and **0 disagreements** on differential fuzzing. **Stage 2 is now the default compiler backend for `compile()`** in Node.js (passing all 2,732 tests across 145 files; opt out via `{ backend: "typescript" }` or `EDICT_COMPILER=typescript`, with automatic TypeScript fallback for `emitWat`, `debugMode`, custom `maxMemoryPages`, and browser/QuickJS bundles). After checker and host optimizations (Baker-rerooting persistent V8 maps, fused `json_field_str`, inline 1-instruction WASM bitwise ops, O(callEdges) effect checking, and zero-disk/zero-parse in-process invocation), Stage 2 runs full check+compile on its own 24.1k-node AST in **56.0 ms** median (down from 117.3 ms, vs 45.4 ms for Stage 0 TypeScript) and Phase 5 codegen-only (`compile_checked`) in **28.8 ms** median. Highlights:
   - **Auto-derived O(1) builtin metadata table** generated directly from `ALL_BUILTINS` (zero drift)
   - **Full language parity (40/40 examples + 100% test suite):** closures with free-variable capture analysis, uniform `__env` ABI + `call_indirect` + Table/Element sections, all 5 WASM-native HOF builtins (`array_map`, `array_filter`, `array_reduce`, `array_find`, `array_sort`), 12 WASM-native array/string builtins + 4 schema-derived COW TCO helpers (`__array_push_cow`, `__array_set_cow`, `__array_pop_cow`, `__string_concat_cow`), inline 1-instruction bitwise ops, generic `Option`/`Result` match payload propagation, tuple element tracking, polymorphic `toString`, full 64-bit `Int64`, `Float`, multi-module arrays, and typed/inferred external imports
   - **Pure-Edict static analysis & diagnostics (37/37 corpus parity):** schema & duplicate-ID validation (`unsupported_schema_version`, `unknown_node_kind`, `missing_field`, `invalid_field_type`, `invalid_effect`, `conflicting_effects`, `invalid_operator`, `invalid_basic_type_name`, `duplicate_definition`), name resolution with pure-Edict Levenshtein suggestions (`undefined_reference`), bidirectional type checking (`type_mismatch`, `unit_mismatch`, `arity_mismatch`, `not_a_function`, record/enum/tool checks), complexity budgets, O(callEdges) multi-effect & approval propagation (`effect_in_pure`, `effect_violation`, `approval_propagation_missing`), and contract/precondition verification (`contract_failure`, `precondition_not_met`)
   - **Optimizing WASM codegen:** reachability DCE tree-shaking from `main`/`compile_checked`, constant folding, algebraic identities, strength reduction (`*2`/`*4`/`*8` -> `i32.shl`), constant-condition dead-branch elimination, automatic self-TCO with linear COW array/string reuse, geometric 2x `memory.grow` (`__alloc`), and value-based `__string_eq`
   - **High-performance runtime builtins:** WASM-native growable arrays & strings with COW linear reuse compiled by Stage 2 (1M array pushes in 1.79 ms vs JS 3.79 ms; 1M string appends in 3.87 ms vs JS 6.42 ms), persistent V8-backed Baker-rerooting maps (`map_*`), flat static string cache + ASCII fast-path string interning, persistent O(1) byte ropes (`bytes_*`), fused `json_field_str` handle traversal (`json_*`), and inline bitwise ops
2. **TypeScript compiler inside QuickJS-WASM:** The full TypeScript pipeline (phases 1–6) also runs inside a QuickJS sandbox via `EdictQuickJS.compileAndRun()`.

This was achieved through three key innovations:
1. **Pure-JS WASM encoder** (#198) — replaced binaryen, enabling WASM codegen without `WebAssembly` API
2. **Sound built-in Tier 1 SMT solver** — handles linear arithmetic, boolean logic, ITEs, and interval/sign proofs in ~0.3 ms uncached before falling back to Z3 for quantifiers/arrays
3. **Pure-JS WASM interpreter** — stack-based MVP + bulk-memory (`memory.copy`) interpreter enabling WASM execution without the `WebAssembly` API

The `EdictQuickJS` class provides three modes:
- **Check-only** (phases 1–3): schema validation, name resolution, type checking, effect checking in a **410.6 KB** bundle.
- **Full compile** (phases 1–5): check + WASM codegen + contract verification in a **1.1 MB** bundle.
- **Compile and run** (phases 1–6): full self-hosting loop — JSON AST → check → compile → execute, all inside QuickJS.

Available as `edict-lang/quickjs` sub-export (#200).

---

## What Works

| Pipeline Stage | Status | Notes |
|----------------|--------|-------|
| Schema validation (phase 1) | ✅ Works | Full structural + semantic validation |
| Name resolution (phase 2a) | ✅ Works | Levenshtein suggestions included |
| Type checking (phase 2b) | ✅ Works | Bidirectional type inference |
| Effect checking (phase 3) | ✅ Works | Call-graph propagation |
| Contract verification (phase 4) | ⚡ Partial | QF-LIA contracts via built-in solver (#208) — quantified/array contracts degrade to `undecidable_predicate` |
| WASM codegen (phase 5) | ✅ Works | Pure-JS WASM encoder — no binaryen dependency |
| **WASM execution (phase 6)** | ✅ **Works** | **Pure-JS WASM interpreter — no `WebAssembly` API needed** |
| Lint engine | ✅ Works | Included in check bundle |
| Patch engine | ✅ Works | Surgical AST patching by nodeId |
| Fragment composition | ✅ Works | Composable program fragments |
| Compact AST expansion | ✅ Works | Token-efficient format support |
| Schema migration | ✅ Works | Auto-upgrade older ASTs |

### End-to-End Execution Proof

Programs compiled and executed entirely inside QuickJS-WASM via `compileAndRun()`:

| Program | Expected | Actual | Status |
|---------|----------|--------|--------|
| arithmetic.edict.json | `main()` → 7 | 7 | ✅ |
| fibonacci.edict.json | `main()` → 55 | 55 | ✅ |
| hello.edict.json | prints "Hello, World!" | output captured | ✅ |
| constants.edict.json | `main()` → 85 | 85 | ✅ |
| closures.edict.json | `main()` → 11 | 11 (WASM-native arrays) | ✅ |

---

## Bundle Sizes

| Bundle | Format | Size | Contents |
|--------|--------|------|----------|
| **Check-only** | IIFE | **410.6 KB** | Phases 1–3: validate, resolve, typeCheck, effectCheck, lint, patch, compose |
| **Full (compile + run)** | IIFE | **1.1 MB** | Phases 1–6: check + WASM codegen + contract verification + WASM interpreter |
| Browser check-only | ESM | 383.0 KB | Same scope as IIFE check bundle |
| Browser full | ESM | 1.0 MB | Full pipeline with WASM encoder |

The IIFE bundles are built by `scripts/build-quickjs-bundle.ts`. Node.js modules are shimmed to empty stubs via esbuild. Z3 is excluded entirely.

### Dependency Size Breakdown (estimated)

| Dependency | Size | Self-hostable? |
|------------|------|----------------|
| QuickJS engine (WASM) | ~1 MB | ✅ Host runtime |
| Edict compiler JS (full) | 925 KB | ✅ IIFE bundle (includes QF-LIA solver + WASM interpreter) |
| Edict compiler JS (check-only) | 365.7 KB | ✅ IIFE bundle |
| Z3 solver (WASM) | ~5 MB | ❌ Not needed for QF-LIA; required only for quantified/array contracts |

---

## Performance

| Metric | QuickJS (WASM) | Native (Node.js) | Ratio |
|--------|---------------|-------------------|-------|
| QuickJS init | 9.3 ms | — | — |
| Bundle load | 30.6 ms | — | — |
| `checkBrowser(fibonacci)` | **2.3 ms** | **0.6 ms** | **3.7x** |

- 5 runs, median values
- Platform: darwin-arm64 (Apple Silicon), Node v22.14.0
- Test program: `fibonacci.edict.json` (~40 AST nodes, recursive with contracts)
- Native Node.js uses JIT compilation; QuickJS is a pure interpreter in WASM — 3.7x is excellent

### Memory Footprint

| Category | Count | Size |
|----------|-------|------|
| Memory allocated | 12,823 blocks | ~100 KB |
| Memory used | — | **683 KB** |
| Atoms (interned strings) | 2,075 | ~82 KB |
| Objects | 3,770 | ~181 KB |
| Bytecode functions | 437 | ~219 KB |

---

## Resolved Blockers

### 1. ~~Binaryen — top-level await + WebAssembly API~~ ✅ Resolved (#198)

Replaced with pure-JS WASM binary encoder. Edict codegen produces valid WASM MVP binaries without any native dependencies.

### 2. ~~Z3 — WebAssembly + Worker Threads~~ ✅ Resolved (#208)

Contract verification for QF-LIA (quantifier-free linear integer/boolean/real arithmetic) now runs via the built-in pure-JS solver. Full Z3 is only needed for quantified contracts (`forall`/`exists`) and array theory — these degrade gracefully to `undecidable_predicate` diagnostics.

### 3. ~~WASM Execution — No WebAssembly API~~ ✅ Resolved

A pure-JS WASM interpreter (`src/codegen/wasm-interpreter.ts`) parses and executes WASM binaries without the native `WebAssembly` API. The interpreter implements WASM MVP instructions including i32/i64 arithmetic, control flow, memory operations, function calls, and host import bridging.

### 4. Missing Web APIs → ✅ Mitigated

QuickJS lacks `TextEncoder` and `TextDecoder`. These are polyfilled with minimal UTF-8 implementations (~40 lines) injected at startup. Solved.

### 5. No ESM Support → ✅ Mitigated

QuickJS doesn't support `import`/`export`. Solved by using IIFE format bundles via esbuild.

---

## Known Limitations

### Interpreter Host Builtins

The WASM interpreter provides a minimal set of host builtins (`print`, `println`, basic arithmetic), while array and string builtins now compile directly into WASM (so `closures.edict.json` and array/string programs execute natively inside QuickJS). Programs using host-only builtins (e.g., `sha256`, `http_get`) will receive an `unimplemented host builtin` error.

### Contract Verification Scope

The built-in QF-LIA solver covers quantifier-free linear integer/boolean/real arithmetic — this handles 100% of current example program contracts (14/14). Quantified contracts (`forall`/`exists`) and array theory contracts degrade to `undecidable_predicate` diagnostics. Full Z3 is available in Node.js/browser environments.

### Interpreter Performance

The WASM interpreter is slower than native `WebAssembly.instantiate()` execution. For production use where performance matters, compile inside QuickJS and execute the WASM output in a runtime with native `WebAssembly` support.

---

## Files and Resources

| File | Purpose |
|------|---------|
| [`src/quickjs/edict-quickjs.ts`](../src/quickjs/edict-quickjs.ts) | `EdictQuickJS` class — check, compile, run, compileAndRun |
| [`src/codegen/wasm-interpreter.ts`](../src/codegen/wasm-interpreter.ts) | Pure-JS WASM interpreter |
| [`scripts/build-quickjs-bundle.ts`](../scripts/build-quickjs-bundle.ts) | esbuild script for IIFE bundles |
| [`tests/quickjs/quickjs-check.test.ts`](../tests/quickjs/quickjs-check.test.ts) | Integration tests (check + compile + run + contracts) |
| [`tests/codegen/wasm-interpreter.test.ts`](../tests/codegen/wasm-interpreter.test.ts) | WASM interpreter unit tests (32 tests) |
| [`docs/quickjs-feasibility-report.md`](quickjs-feasibility-report.md) | Original feasibility study results |
| [`dist/edict-quickjs-check.js`](../dist/edict-quickjs-check.js) | Pre-built check-only IIFE bundle (365.7 KB) |
| [`dist/edict-quickjs-full.js`](../dist/edict-quickjs-full.js) | Pre-built full IIFE bundle (925 KB) |

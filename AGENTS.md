# AGENTS.md

> Standard agent-facing entry point for AI agents working with this repository.

## Implementation plan review

Edict requires two passes before presenting an implementation plan. Follow
[the review checklist](.agent/workflows/review.md) first for correctness,
then for missed requirements and the effects of any fixes. This local rule
covers plans only. If slash commands or `notify_user` are unavailable,
read the checklist directly and present the reviewed plan in chat.

## What is Edict?

Edict is a programming language designed **exclusively for AI agents**. Programs are JSON ASTs — no text syntax, no parser. The compiler validates structure, resolves names, checks types and effects, verifies contracts via Z3, and compiles to WebAssembly.

## Quick Orientation

| Resource | Path | Purpose |
|----------|------|---------|
| README | [`README.md`](README.md) | Project overview, quick start, architecture |
| Feature Spec | [`FEATURE_SPEC.md`](FEATURE_SPEC.md) | Full language specification |
| Roadmap | [`ROADMAP.md`](ROADMAP.md) | Development plan and priorities |
| JSON Schema | [`schema/edict.schema.json`](schema/edict.schema.json) | AST schema (the spec for writing programs) |
| Examples | [`examples/`](examples/) | 44 example programs — see [`README`](examples/README.md) for difficulty tiers |
| Contributing | [`CONTRIBUTING.md`](CONTRIBUTING.md) | Setup, coding standards, PR workflow |
| Changelog | [`CHANGELOG.md`](CHANGELOG.md) | Version history |

## Agent Skills (deep-dive guides)

These are detailed skill files for agents that need to go deeper:

| Skill | Path | When to use |
|-------|------|-------------|
| **Compiler Dev** | [`.agent/skills/edict-compiler-dev/SKILL.md`](.agent/skills/edict-compiler-dev/SKILL.md) | Contributing to the compiler, adding features, fixing bugs |
| **Program Writer** | [`.agent/skills/edict-program-writer/SKILL.md`](.agent/skills/edict-program-writer/SKILL.md) | Writing Edict programs, using MCP tools, debugging errors |
| **Testing** | [`.agent/skills/edict-testing/SKILL.md`](.agent/skills/edict-testing/SKILL.md) | Writing tests, running the test suite, coverage patterns |

## MCP Server

Edict exposes its full compiler pipeline via [Model Context Protocol](https://modelcontextprotocol.io/):

```bash
npm run mcp       # stdio transport
npx edict-lang    # after npm install
```

**Tools**: `edict_schema`, `edict_version`, `edict_examples`, `edict_validate`, `edict_check`, `edict_compile`, `edict_run`, `edict_patch`, `edict_errors`, `edict_lint`, `edict_debug`, `edict_compose`, `edict_explain`, `edict_export`, `edict_import_skill`, `edict_generate_tests`, `edict_replay`, `edict_deploy`, `edict_invoke`, `edict_invoke_skill`, `edict_package`, `edict_support`, `edict_emit_bridge`

**Resources**: `edict://schema`, `edict://schema/minimal`, `edict://examples`, `edict://errors`, `edict://schema/patch`, `edict://guide`, `edict://support`

## The Agent Loop

1. Call `edict_schema` (or read `schema/edict.schema.json`) to learn the AST format
2. Write a program as a JSON AST conforming to the schema
3. Call `edict_check` — if errors come back, read the structured error, fix, resubmit
4. Call `edict_compile` to get WASM, then `edict_run` to execute

All errors are structured JSON with `nodeId`, expected/actual values, candidate suggestions, and counterexamples — designed for automated self-repair.

## Architecture

```
bootstrap/         # Pure-Edict self-hosted compiler sources + canonical seed binary
├── compiler.wasm               # Frozen self-hosting seed (558 KB) -> builds dist/compiler.wasm
├── compiler.edict.json         # Self-hosted Stage 2 compiler AST (compiles to dist/compiler.wasm)
├── wat-disassembler.edict.json # 0-import WASM-to-WAT disassembler (dist/wat-disassembler.wasm)
├── edict-tools.edict.json      # 0-import lint, patch, compose module
└── edict-bridge-gen.edict.json # 0-import TS/Workers bridge generator

src/
├── ast/           # AST node interfaces
├── validator/     # Phase 1: Schema validation
├── resolver/      # Phase 2a: Name resolution (Levenshtein suggestions)
├── checker/       # Phase 2b: Type checking (bidirectional)
├── effects/       # Phase 3: Effect checking (call-graph propagation)
├── contracts/     # Phase 4: Contract verification (Z3/SMT + Tier-1 solver)
├── codegen/       # Phase 5: Stage 2 WASM compiler driver, pure-Edict WAT disassembler, WASI/AOT linker, host adapters, runner
├── builtins/      # Builtin type metadata & host import factories
├── compact/       # Token-efficient compact AST format
├── compose/       # Composable program fragments
├── deploy/        # Edge deployment scaffolding (Cloudflare Workers)
├── incremental/   # Incremental checking (dependency graph + diff)
├── lint/          # Non-blocking quality warnings
├── patch/         # Surgical AST patching by nodeId
├── migration/     # Schema version migration (auto-upgrade older ASTs)
├── skills/        # Skill packaging and invocation
├── mcp/           # MCP server (tools + resources + prompts)
└── errors/        # Structured error types

dist/              # Built artifacts: compiler.wasm, wat-disassembler.wasm, edict.wasm, edict.cwasm
tests/             # Vitest suite covering all compiler phases, bootstrap chain, and WASI/AOT
examples/          # 44 example programs
schema/            # Auto-generated JSON Schema
```

## Build & Test

```bash
npm install        # install dependencies
npm run build      # compile TypeScript + regenerate schema
npm test           # run full test suite (vitest)
```

## Critical Rules

Read [`.agent/rules/criticalrules.md`](.agent/rules/criticalrules.md) before making changes. Key constraint: **Edict is for agents, not humans.** Never add text syntax, human-readable error messages, CLI for human use, pretty-printers, or IDE integrations.

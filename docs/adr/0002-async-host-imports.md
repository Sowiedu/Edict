# ADR-0002: Keep asynchronous HTTP in typed host imports

- **Status:** Accepted
- **Date:** 2026-12-27
- **Area:** MCP and WebAssembly bridges
- **Related:** [ADR 0001](0001-zero-ts-self-hosted-wasi-aot.md)

## Context

A conditional GET needs a request validator, response headers, a status code
and a deadline. The synchronous HTTP builtins expose only a string result.
The TypeScript bridge already supports promises through WebAssembly JavaScript
Promise Integration (JSPI), but the npm MCP tool omitted that option.

## Decision

Expose `asyncHostImports` through the npm MCP tool `edict_emit_bridge`.
The host chooses the endpoint and timeout. The Edict module receives a
typed response and decides how to use cached data. A named example can
include a companion host module alongside the compact AST.

## Consequences

Existing calls stay synchronous by default. Async handlers need a JSPI
runtime and an explicit binding. Returning a named example never executes
its host module. The standalone WASI bridge generator stays unchanged.

## Alternatives considered

Changing `httpGet` would break programs that expect a string result.
A dedicated cache builtin would hardcode a policy that varies by caller.

## Evidence

[Integration tests](../../tests/mcp/compact-examples.test.ts) compile the
compact AST and run the emitted bridge against a local HTTP server.

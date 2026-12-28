# ADR-0003: Lower string-literal dispatch to a length-bucketed table

- **Status:** Accepted
- **Date:** 2026-12-28
- **Area:** Stage 2 codegen (`bootstrap/compiler.edict.json`)

## Context

A `match` on a String, an `or` chain or `if / else if` chain of `x == "lit"`,
and `array_contains` over a literal String array each compiled to one
`string_eq` call per literal. Each literal cost about 21 to 25 bytes, and a
lookup ran in linear time with a full call per literal.

## Decision

A source-level rewrite runs before codegen. It turns a qualifying site into
one call to a shared lookup helper with the site's table and operand. The
helper returns a group index or -1. Match and if-chain sites then dispatch
with `br_table`.

- The helper has no name in the program. The rewrite records each lowered
  node in a side table keyed by the node itself, and codegen reads only that
  table. A user function, parameter, or let with any name, or an extra field
  on an input node, cannot reach or fake the lowering.
- Operands are compared as trees. A variable named `r.s` and the field
  access `r.s` are different operands.

- The table is one string literal: a mode byte (`chr(65 + group-index
  width)`), then one bucket per literal length from 0 to 127:
  `[len][count]`, followed by `count` entries of `[group bytes][text]`.
- The helper skips a whole bucket when the length differs and compares
  bytes only for candidates of the same length. For keys of 8 bytes or
  more it first compares the candidate's last 8 and first 8 bytes with
  the needle's, which it loads once per call, then compares the rest
  byte by byte from the end. Its body is 284 bytes.
- The helper is emitted only when a site uses it, and the rewrite runs only
  when the whole module gets smaller (break-even constant 291 bytes).
- Every other string keeps the offset it has without the rewrite. Tables
  are interned after all other strings, and a literal that the rewrite
  removes is still interned where it was, if other code uses it. The size
  estimate therefore matches the real output: a reference to a shared long
  literal never moves to a wider offset.
- Literals longer than 127 bytes, or that start with NUL, keep the old
  lowering. Match and `array_contains` sites with an identifier operand
  lower partially. A match keeps the old lowering when a long arm comes
  before a short one, because the short arms' literals would move. Other
  sites with a long literal keep the old lowering entirely.
- An `or` chain that mixes operands, or mixes `==` leaves with other
  conditions, lowers partially: each run of two or more `==` leaves on one
  operand becomes its own site.
- Match arms whose bodies are structurally identical (node IDs ignored)
  share one group, and only the first such arm keeps its body. Bodies over
  48 nodes are not compared and stay separate, so a 40-arm match whose arms
  all hold the same 12-addition body still emits 40 dispatch entries. The node IDs
  of dropped bodies count as removed, so a duplicate ID still fails the
  module as before.
- A literal that repeats inside one site is stored once, with the group of
  its first occurrence. The helper returns the first match, so the original
  semantics hold: the first match wins, and the operand is evaluated once.
- Sites that share literals are costed in source order. Each lowered site
  takes its uses off the literal counts, so the last site that uses a
  literal frees it, and a literal kept for a later site that then frees it
  is not interned. A site whose table equals an earlier site's table pays no
  table bytes, because the interned string is shared. A site is lowered when
  the module shrinks, even if its own data grows.
- A site can hold other sites, such as an outer `match` whose arms hold
  or-chains. The inner sites are rewritten after the outer site is costed,
  so the outer site takes its uses off the counts the inner sites left,
  not off the counts it saw when it was costed. Otherwise a literal that an
  inner site freed would be written again.

### Compile cost

The rewrite must not slow down compiles of ordinary modules, so it is built
to stay linear and to skip work early:

- A cheap upper bound on the possible savings runs first. A module whose
  bound is 291 bytes or less skips the rewrite and compiles as before.
- One pass collects literal counts and marks candidate functions. A function
  whose only candidates are `match` sites is rewritten only if one of them
  passes an optimistic size check (one result group, every literal freed).
- When an `if` chain or `or` chain is rejected, its inner links are not
  tried again. Retrying every tail made long rejected chains quadratic, and
  it rarely finds a site: in a 2,400-program fuzz run, 5 programs came out
  a little larger than with retries, and none grew past the old lowering.
- Per-site entry lists are arrays built in place by tail loops, and one
  fused pass computes the table size, the group count, and the freed
  literals. Building them is linear in the number of literals. Stage 2
  grows an array in place only in a tail loop that returns that array, so
  each list has its own loop: a loop that returns a record, ends with a
  push, or nests two pushes copies the array on every step. With such
  loops a 3,000-key `match` copied 207 MB and took 28 ms to compile, and a
  module with a 3,000-key `match` and a 3,000-literal `array_contains`
  ran out of memory.
- The rewritten AST still builds JSON arrays with `json_arr_push`, which
  copies the array on each push. The arms of a lowered `match` cost two
  such builds: 1.0 MB of copies at 300 keys, 8.8 MB at 1,200 keys.

## Consequences

From N=40, each extra literal costs L+1 bytes in an `or` chain or
`array_contains` site, and L+9 in a match or if-chain with its own result
(6 bytes of arm glue and 2 bytes of body). A match key that joins an
existing result group costs L+1. A repeated literal costs no table bytes.
Lookups at N=100 run 4 to 5 times faster. Modules below break-even compile
to the same bytes as before. The change adds 178 functions and 12 records to
the compiler source, which grows by 12.7% in AST nodes (12.1% in JSON
bytes) and slows the self-compile by about that much.

Three sites (`or`, `array_contains`, `match`) over the same 62 keys compile
to 2,332 bytes, against 3,682 bytes with the old lowering.

Compile work on the same input, counted in interpreter steps against main
(this change plus the map and `array_contains` fixes before it):
edict-bridge-gen +5.9%, edict-tools +4.0%, and wat-disassembler -2.1%. Synthetic modules that
are one big site cost more, because they are the ones that get rewritten: a
300-key `match` +56%, a 300-literal `or` chain +37%, and a 300-element
`array_contains` +20%. A 300-link `if` chain compiles 78% faster.

Steps grow linearly with the site size: a `match` over keys like `get_7`
at 300, 600, and 1,200 keys takes 21.6M, 41.7M, and 82.8M steps. The
bytes copied by `memory.copy` (1.0 MB, 2.8 MB, 8.8 MB) still grow with the
square of the arm count, from the two JSON array builds above. In V8 a
3,000-key `match` compiles in 10 ms (main: 5 ms) and a 3,000-literal
`array_contains` in 3 ms (main: 3 ms).

## Alternatives considered

- **A serial packed list, `[len][bytes]...`** (the first design). It was
  1.2 to 3.4 times slower than the old lowering, because each step depends
  on the previous length byte.
- **Byte compares only (the first helper, 220 bytes).** Keys of the same
  length that share a long suffix cost a full compare each: for 40 keys
  like `000_handler_common`, a hit on the last key took 11,157 interpreter
  steps (181 ns in V8) against 2,307 steps (48 ns) on main. The 8-byte end
  checks bring that to 1,783 steps (30 ns) and make hits on prefix-sharing
  keys like `get_7` 7 to 16% cheaper. They cost 64 bytes, so a site that
  saved less, such as a 40-literal if-chain that lowers only partly, keeps
  the old lowering.
- **Checks on the first and last byte only** (277 bytes). Misses got fast,
  but keys that share both ends still took a full compare.
- **New builtin or host import.** Rejected: it would widen the language
  surface, and pure modules must stay 0-import.
- **Thread the checker's types into codegen** instead of inferring operand
  types a second time. Rejected: the pure-Edict compiler gets only the AST,
  and its checker keeps no per-node types, so this needs a larger rewrite.
- **Retry every tail of a rejected chain.** It found slightly more sites, but
  it added 2.4% to the compile of edict-tools.

## Evidence

[tests/codegen/string-literal-dispatch.test.ts](../../tests/codegen/string-literal-dispatch.test.ts)
covers correctness, V8 and interpreter parity, and size bounds. A
differential fuzz run of 2,400 programs found 0 mismatches and no module
that grew. A second run of 1,550 programs, most with two to four sites over
shared literals, found the same against the `array_contains` fix alone.
A sweep of 512 nested modules (an outer `match` whose arms hold lowered
matches or or-chains) found none bigger than main. Before nested sites
took their counts after the inner sites, 28 of them grew, by up to 132 B.

## Known limits

These Stage 2 inference gaps showed up while reviewing this change and the
map and `array_contains` fixes before it. Each fails the same way on main.
They wait for a change that takes element types from the checker instead
of guessing them in Stage 2: a map is an untyped handle, and a guess from
one write or one lambda says nothing about the rest.

- `map_get` with a String default is typed Int. `==` between two such
  results compares addresses, and interpolation prints the address.
- `array_contains` does not see the element type of an array returned by
  an unannotated local lambda. A Float or Int64 element gives invalid
  wasm.
- A local lambda without a type annotation is called with i32 parameters
  and an i32 result, so a Float or Int64 parameter or scalar result also
  gives invalid wasm.
- A lambda parameter without a type annotation does not take its type
  from the array it walks. Where only the parameter decides, as in
  `array_map(map_values(m), (v) => "${v}?")` over String values, `v` is
  treated as Int and interpolated as a number.
- A match binding of an `Option<Float>` or `Option<Int64>`, and
  `array_map` over a Float or Int64 array, give invalid wasm when the
  result feeds `array_contains`.

# ADR-0004: Codegen asks its own inference first, Stage 2's checker second

- **Status:** Accepted
- **Date:** 2026-12-28
- **Area:** Stage 2 checker and codegen (`bootstrap/compiler.edict.json`)

## Context

Stage 2 codegen picks WASM types and element types with its own inference,
beside the checker. Where it does not know a type it answers `Int`, and
that guess caused the bugs that ADR-0003 lists. The checker knew the answer
in most of those places, and left other types unknown: generic builtin
results, local lambda calls, `map_get`, lambda parameters inside builtin
calls, and block and branch results.

The first version of this change deleted codegen's inference and read
every type from the checker. Four reviews found programs that then
returned other values than 2.3.0. The inference knew things the checker
did not, such as what a map holds after a write, and every gap was a
silent wrong value. That design is rejected below.

## Decision

Codegen keeps the 2.3.0 inference, unchanged. The Stage 2 checker types
every expression one time per compile and records each known type in a
table keyed by node id. Codegen asks the table only where its own
inference has no answer.

Both entry points run the checker: `main` (check and compile) reports its
errors, and `compile_checked` (`compile()`) runs it in record-only mode.

### The pick rule

For the type of an expression, codegen asks the 2.3.0 inference first.
That answer stands unless it is weak: `Int`, nothing, or a bare `Array`,
`Option`, `Result` or `Tuple`. For a weak answer, the table's type is used
only when all of these hold:

- It is fully known: no component is unknown.
- It is not `Float`, `Int64` or `Void`. The code that stored the value
  chose its width with the 2.3.0 inference, so a read with another width
  traps or returns garbage. The table may still say what a container
  holds.
- For a bare `Array`, `Option`, `Result` or `Tuple`, it is the same kind.
- The node is not a literal. A literal is typed from its value.

In every other case codegen does what 2.3.0 did. One function applies the
rule (`ty_pick`), from three places: the inference for an expression, the
scan that sizes capture slots, and the type of a value after its code is
emitted.

### Where the two sources can disagree

The 2.3.0 inference answers `Int` both for a value it knows is an `Int`
and for a value it knows nothing about. These are the sites:

- A name that is not a local with a recorded type.
- An element read (`array_get` and the like) from an array whose element
  type the inference does not know.
- A call of a local lambda, and a call through a callee that is not a
  plain function name.
- The result of a generic builtin.
- `map_get` whose default is not `Float` or `Int64`.
- A tuple field or record field the inference cannot find.
- `if`, `match` and array literals, typed from their first branch or
  element.

At all of them the rule above decides, the same way. The table wins when
it names a 32-bit type other than `Int`: a `String`, a `Bool`, a record,
a container with known contents. 2.3.0's `Int` wins when the table says
`Float`, `Int64` or `Void`. So the table can change how a 32-bit value is
treated (text compare instead of pointer compare, text instead of a
number in an interpolation, which enum a `match` reads), and never how
wide it is.

### Direct reads of the table

Three kinds of site read the table without the pick rule. Each one fixes
programs that 2.3.0 compiled to invalid WASM:

- **Function values.** A lambda and a call through a function value take
  `Float` and `Int64` parameter and result widths from the checked
  function type.
- **Pattern bindings.** The scan that sets up the names a `match` arm
  binds takes their recorded types.
- **`if` without `else` over `Void`.** It is `Option<Void>`.

### What the checker knows

- **Generic builtins.** A builtin unifies its type variables from the
  arguments and the expected type. A lambda passed to a builtin takes its
  parameter types from the builtin's signature.
- **Joins.** `if`, `match` and array literals join their branch or element
  types.
- **Unknown is per component.** `None` is `Opt:Any`, and a tuple holding
  it is `Tuple<Opt:Any,Float>`: the known parts stay known.
- **Function types.** The checker keeps `Fn(...)>R` for lambdas, also
  inside tuples, `Some`, `Ok` and `Err`. A named function's signature is
  built one time and stored in the table.
- **Pattern bindings.** Every name a `match` arm binds has a recorded type.
- **Aliases.** Each alias resolves one time, depth-first with an explicit
  stack, so an alias may name one defined after it. An alias that is still
  open when it is reached again is a cycle and stays a name.
- **`if` without `else`.** It is `Option<T>` of its branch, also over
  `Void`.
- **After an error.** The checker records the first error and goes on to
  the other definitions.

The checker does not track what a map holds. Codegen's own tracking of map
writes does that, as on 2.3.0.

### Type strings

A type is a string, so nothing a user writes may be read as syntax.

- **Type names.** One pass at entry renames every record, enum and alias
  whose name is not plain (letters, digits, `_`, not a builtin spelling)
  to a token `~n~`. Errors and the type dump translate back. A module
  with only plain names skips the pass.
- **Unit names.** A unit sits inside the type string (`Unit:Float:usd`).
  The one place that spells it escapes `,`, `>`, `|`, `)`, `"`, `\` and
  U+0001. Errors and the dump reverse it.
- **Reading.** The parsers read bytes (`string_byte_at`), because
  `string_charCodeAt` and `substring` walk from the start of the string.
  A tuple access cuts only its own field. One pass converts a spelling.

### Node ids

- **Ids are unique.** Two nodes with one id would share one type. Both
  entry points reject such input with `duplicate_id`; `main` already did.
- **Reserved ids.** The table keeps its own entries under keys that start
  with U+0001. A node whose id starts with that byte is neither recorded
  nor read, and compiles as on 2.3.0.

## The guarantee

`compile_no_types` is a debug export that compiles with the table
withheld. Two tests in `tests/checker/stage2-results-parity.test.ts` use
it over the corpus, the examples and the review programs: 3,371 modules
that 2.3.0 compiled to valid WASM.

- **Without the table, the bytes are 2.3.0's.** That holds for 3,363
  modules. The other 8 are in
  `tests/fixtures/stage2-no-types-exceptions.json`, each with its reason:
  hostile type names and alias chains, which are fixed outside the table.
- **The table changes the bytes of 219 modules.** The number is pinned in
  the test. For these, the results comparison with 2.3.0 is the check.

## Known limits

- **A type over 2,048 bytes is not read from the table.** That is about
  300 mixed tuple fields, or pairs nested 7 deep. The table has no answer
  for such a node, so it compiles as on 2.3.0. The checker still checks
  the full type.
- **Builtins that take a lambda are unreliable over `Float` and `Int64`
  arrays.** `array_map` and the others can return garbage or invalid WASM
  for such elements, also with typed lambdas. 2.3.0 did the same.
- **A lambda parameter without a type is 32-bit.** A `Float` or `Int64`
  argument gives invalid WASM. Neither checker infers a parameter type
  from a call site.
- **A lambda parameter over a map's values is typed `Int`.**
  `array_map(map_values(m), (v) => "${v}?")` over String values prints a
  pointer, as on 2.3.0.
- **A map with mixed value types is unsound.** A map that holds a String
  under one key and an Int under another type-checks, and each read
  compiles with the type its call site names. Both checkers accept this.
  The fix is a typed map, which is a language change.
- **An `Option` whose inner type is unknown where it is built.** For
  `let o = Some(None)`, the inner `match` takes the wrong arm or reads the
  payload as `Int`, as on 2.3.0. The same holds for `map_values` of a
  `Float` map that a lambda captures and reads.
- **`compile()` rejects a repeated node id.** 2.3.0 compiled a module
  array that reused ids. `compileMultiModule` is not affected: it gives
  every node a new id first.
- **Stage 2 accepts a `Void` function that ends in an `if` without
  `else`.** The TypeScript checker rejects it. 2.3.0 accepted it, so this
  stays.
- **`compile()` on input that fails `check()` can give different bytes
  than 2.3.0.** Typing stops at the first error in a definition.
- **Deep nesting has the depth limits of 2.3.0.** The compiler recurses
  per level, and the engine's stack ends it. A fresh V8 instance traps
  from about 300 levels of `Some` or of arrays. After V8 has optimized
  the compiler, `Some` compiles to about 670 levels and arrays to about
  1,010; deeper input fails as `invalid_json`. 2.3.0 has the same limits.
- **A nested `Some` costs more than on 2.3.0.** Its type grows with its
  depth, so the cost is not linear up to the 2,048-byte limit: 200 deep
  costs 23.47M steps against 7.21M.
- **Compile cost rises.** The checker now runs inside `compile()` and
  records a type per node. See the numbers below.

## Alternatives considered

- **Codegen reads only the checker's table.** This was the first version
  of this change. Rejected: every fact the inference knew had to be
  rebuilt in the checker (map values learned from writes, the enum of a
  `match`), and each gap changed the result of a program that 2.3.0
  compiled right. With the inference first, a module the table does not
  touch compiles to 2.3.0's bytes by construction.
- **Let the table set `Float` and `Int64` widths at every site.**
  Rejected: a read took the table's width while the write, in a lambda
  the inference typed, kept 32 bits. `array_reduce` over floats trapped
  or returned a wrong value where 2.3.0 was right.
- **Never use a table type that has `Float` or `Int64` anywhere inside.**
  Rejected: it turned programs that were invalid on 2.3.0 into valid ones
  with wrong results, and lost 32 fixes.
- **Extend codegen's own inference.** Rejected: a second type system that
  must agree with the checker on every construct.
- **A type table from the TypeScript checker.** Rejected: the compiler is
  self-hosted (ADR-0001) and must compile without TypeScript.
- **Escape type names at every printer and lookup.** Rejected: about 150
  places read a name, and one missed place is a silent miscompile.
- **Rename unit names with the type-name pass.** Rejected: finding them
  needs a walk over the whole module, which added 10% to self-compile.
- **Types as ids into a table of structures.** Rejected: every read is
  O(1), but it replaces every place that builds, compares or prints a
  type.
- **Key the table by module and id.** Rejected: two nodes with one id
  inside one module still collide.
- **Fold the duplicate-id check into the checker's walk.** Rejected: the
  checker visits expression nodes only, and the separate pass already ran
  in 2.3.0's `main`. Removing it changed compile time within noise.

## Evidence

Tests:

- `tests/checker/stage2-type-parity.test.ts`: Stage 2's types equal the
  TypeScript checker's per node, over more than 1,900 modules, and
  record-only mode records the same types as the full check.
- `tests/checker/stage2-results-parity.test.ts`: every example, corpus
  module and review program returns what it returned under 2.3.0, in V8
  and in the interpreter, and `main` and `compile_checked` give the same
  bytes. It also holds the two guarantee tests above. The 18 modules that
  2.3.0 compiled wrong are in
  `tests/fixtures/stage2-results-allowlist.json`, each with its reason.
  The review programs that 2.3.0 got wrong are in
  `tests/fixtures/stage2-review-results.json`, each with the old and the
  new value.
- `tests/codegen/checker-types-codegen.test.ts`: limits of 2.3.0 that the
  table fixes. Every test in it fails on 2.3.0.
- `tests/codegen/stage2-regressions.test.ts`: the programs from the first
  two reviews, from both entry points, and the cost bounds.
- `tests/checker/stage2-type-encoding.test.ts`: 200 random nested types
  over 19 hostile names, every component read back.

Compile cost in interpreter steps, 2.3.0 against this change:

| Program | Entry | 2.3.0 | Now |
|---|---|---|---|
| `edict-bridge-gen` | `main` | 191.46M | 210.45M (+10%) |
| `edict-tools` | `main` | 219.59M | 245.13M (+12%) |
| `wat-disassembler` | `main` | 208.02M | 233.30M (+12%) |
| `edict-bridge-gen` | `compile_checked` | 159.77M | 203.33M (+27%) |
| `edict-tools` | `compile_checked` | 179.92M | 235.02M (+31%) |
| `wat-disassembler` | `compile_checked` | 168.43M | 227.24M (+35%) |

Worst cases, from `main`, each with a bound in the regression test:

| Program | 2.3.0 | Now | Test bound |
|---|---|---|---|
| Lambdas nested 30 deep, user function | 5.78M | 6.76M | 11.6M |
| Lambdas nested 30 deep, `array_map` | 22.18M | 26.86M | 44.4M |
| Pairs nested 20 deep | 3.03M | 4.50M | 9.1M |
| Tuple of 300 fields, every field read | 745.33M | 63.88M | 190M |
| 200 aliases, each naming the next | 9.25M (rejects) | 16.61M | 33M |
| 20 aliases, each a pair of the next | 3.06M | 4.59M | 9.2M |
| Function with 300 parameters, named 300 times | 34.65M | 40.55M | 49M |
| `Some` nested 200 deep | 7.21M | 23.47M | 28M |
| Arrays nested 400 deep | 23.16M | 17.41M | 23.2M |

# ADR-0004: Codegen types come from Stage 2's checker

- **Status:** Accepted
- **Date:** 2026-12-28
- **Area:** Stage 2 checker and codegen (`bootstrap/compiler.edict.json`)

## Context

Stage 2 codegen picked WASM types and element types with its own inference,
beside the checker. It guessed where the checker already knew the answer,
and the guesses went wrong in the same places: a map is an untyped handle,
and one write or one lambda says nothing about the rest. ADR-0003 lists the
bugs this caused. The checker itself left many types unknown: generic
builtin results, local lambda calls, `map_get`, lambda parameters inside
builtin calls, and block and branch results.

## Decision

The Stage 2 checker types every expression once per compile and records
the type in a table keyed by node id. Codegen reads that table. Both entry
points run the checker: `main` (check and compile) reports its errors, and
`compile_checked` (`compile()`) runs it in record-only mode.

### What the checker knows

- **Generic builtins.** A builtin unifies its type variables from the
  arguments and the expected type. A lambda passed to a builtin takes its
  parameter types from the builtin's signature.
- **Joins.** `if`, `match` and array literals join their branch or element
  types.
- **Unknown is per component.** `None` is `Opt:Any`, and a tuple holding
  it is `Tuple<Opt:Any,Float>`: the known parts stay known.
- **Map values.** A map is an `Int` handle. For a map whose creation the
  checker sees, `map_set` joins the value type into it, so `map_values`
  and `map_get` know what comes out. `let`, `if`, `match` and blocks carry
  it along.
- **Function types.** The checker keeps `Fn(...)>R` for lambdas, also
  inside tuples, `Some`, `Ok` and `Err`, so a call through such a value has
  a result type.
- **Pattern bindings.** Every name a `match` arm binds has a recorded type.
- **Aliases.** Aliases resolve to a fixed point, so an alias may name one
  defined after it. The pass count is capped at the number of aliases,
  which also ends cyclic ones.
- **`if` without `else`.** It is `Option<T>` of its branch, also over
  `Void`.
- **After an error.** The checker records the first error and goes on to
  the other definitions.

### How codegen reads it

- `ty_of` looks a node up and converts the checker's spelling
  (`Arr:T`, `Tuple<A,B>`) to codegen's (`Array:T`, `Tuple:2:A:B`).
- A node without a type compiles as the 32-bit default. A node has no
  type when a type variable stays free, when an error came earlier in the
  same definition, or when its type is over the size limit below.
- Codegen still passes the type of a compiled value from a node to its
  parent. A tuple access uses that for its target, and falls back to its
  own table entry.
- A lambda and a call through a function value take `Float` and `Int64`
  widths from the checked function type. The scan that sizes a lambda's
  capture slots reads the pattern-binding types.
- `match` takes the enum from the variant names when the target's type
  does not name it. When no enum resolves, codegen reports
  `match_target_unknown`.
- Nodes that codegen creates itself have no entry: the string-literal
  dispatch rewrite (ADR-0003) types its own nodes, and a literal without
  an entry is typed from its value.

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

### Node ids are unique

Two nodes with one id would share one type. Both entry points reject such
input with `duplicate_id`; `main` already did.

## Known limits

- **A type over 2,048 bytes is not read from the table.** That is about
  300 mixed tuple fields, or pairs nested 7 deep. Such a type is always a
  heap value, so its node compiles as a 32-bit pointer, and every scalar
  read out of it has its own entry. The checker still checks the full
  type.
- **A map with mixed value types is unsound.** A map that holds a String
  under one key and an Int under another type-checks, and each read
  compiles with the type its call site names. A read that names the wrong
  type reinterprets the stored value. Both checkers accept this. The fix
  is a typed map, which is a language change.
- **Maps the checker does not see created are not tracked.** A map passed
  in as a parameter or returned from a function types each read from its
  call site.
- **`compile()` rejects a repeated node id.** 2.3.0 compiled a module
  array that reused ids. `compileMultiModule` is not affected: it gives
  every node a new id first.
- **Stage 2 accepts a `Void` function that ends in an `if` without
  `else`.** The TypeScript checker rejects it. 2.3.0 accepted it, so this
  stays.
- **`compile()` on input that fails `check()` can give different bytes
  than 2.3.0.** Typing stops at the first error in a definition.
- **Compile cost rises.** The checker now runs inside `compile()` and
  records a type per node. See the numbers below.

## Alternatives considered

- **Extend codegen's own inference.** Rejected: a second type system that
  must agree with the checker on every construct, and maps cannot be
  inferred locally at all.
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

## Evidence

Tests:

- `tests/checker/stage2-type-parity.test.ts`: Stage 2's types equal the
  TypeScript checker's per node, over more than 1,900 modules, and
  record-only mode records the same types as the full check.
- `tests/checker/stage2-results-parity.test.ts`: every example and corpus
  module returns what it returned under 2.3.0, in V8 and in the
  interpreter, and `main` and `compile_checked` give the same bytes. The
  23 modules that 2.3.0 compiled wrong are in
  `tests/fixtures/stage2-results-allowlist.json`, each with its reason.
- `tests/codegen/stage2-regressions.test.ts`: every program from the two
  reviews of this change, from both entry points, and the cost bounds.
- `tests/checker/stage2-type-encoding.test.ts`: 200 random nested types
  over 19 hostile names, every component read back.

Compile cost in interpreter steps, 2.3.0 against this change:

| Program | Entry | 2.3.0 | Now |
|---|---|---|---|
| `edict-bridge-gen` | `main` | 191.46M | 214.72M (+12%) |
| `edict-tools` | `main` | 219.59M | 244.84M (+12%) |
| `wat-disassembler` | `main` | 208.02M | 238.61M (+15%) |
| `edict-bridge-gen` | `compile_checked` | 159.77M | 207.60M (+30%) |
| `edict-tools` | `compile_checked` | 179.92M | 234.73M (+30%) |
| `wat-disassembler` | `compile_checked` | 168.43M | 232.56M (+38%) |

Worst cases, from `main`, each with a bound in the regression test:

| Program | 2.3.0 | Now | Test bound |
|---|---|---|---|
| Lambdas nested 30 deep, user function | 5.78M | 6.78M | 11.6M |
| Lambdas nested 30 deep, `array_map` | 22.18M | 14.10M | 44.4M |
| Pairs nested 20 deep | 3.03M | 6.93M | 9.1M |
| Tuple of 300 fields, every field read | 745.33M | 127.55M | 190M |

# ADR-0004: Codegen types come from Stage 2's checker

- **Status:** Accepted
- **Date:** 2026-12-28
- **Area:** Stage 2 checker and codegen (`bootstrap/compiler.edict.json`)

## Context

Stage 2 codegen picked WASM types and element types with its own inference
(`infer_expr_edict`, `scan_expr_edict` and 13 helpers). It ran beside the
checker and guessed where the checker already knew the answer. The guesses
went wrong in the same places again and again: a map is an untyped handle,
and a guess from one write or one lambda says nothing about the rest.
ADR-0003 lists the bugs this caused.

The Stage 2 checker itself left many types as `Any`: generic builtin
results, local lambda calls, `map_get`, lambda parameters inside builtin
calls, and block and branch results.

## Decision

1. The Stage 2 checker resolves those types and records the type of every
   expression node in one side table, keyed by node id.
   - A generic builtin unifies its type variables from the arguments and
     the expected type. The 29 generic signatures live in the builtin
     table.
   - A lambda passed to a builtin takes its parameter types from that
     builtin's signature.
   - `if`, `match` and array literals join their branch or element types.
2. The checker runs once per compile, before codegen, in both entry
   points. `main` (check and compile) reuses the same pass for its checks.
   `compile_checked` (`compile()`) runs it in record-only mode: it records
   types and reports nothing.
3. Codegen reads every type from that table through `ty_of`. The second
   inference is gone: `infer_expr_edict` and `scan_expr_edict` are now
   lookups in the table, and the 13 helpers behind them are deleted.
4. A node without a type compiles as the 32-bit default, as an unknown
   type did before. There is no fallback inference. A node has no type
   when a type variable stays free (no argument or expected type fixes
   it), or when a check error came earlier in the same definition. An
   error in one definition does not affect the others: the checker
   records the first error and goes on to check the remaining
   definitions.
5. Type aliases resolve to a fixed point, in the checker and in codegen:
   a pass over all aliases repeats until nothing changes, so an alias may
   name one that is defined after it, at any chain length. The pass count
   is capped at the number of aliases, which also ends cyclic aliases
   (`A = B`, `B = A`, `S = [S]`); `check()` rejects those.
6. An `if` without `else` is `Option<T>` of its branch, also when the
   branch is `Void`, as in TypeScript. Codegen keeps such an `if` a plain
   statement unless a value is wanted: a `let` value, a call argument, a
   `match` target, a tuple, array, record or constructor element, or the
   result of a function that returns an Option. There it builds
   `Some`/`None` with no payload, and `Some(x)` over it binds nothing.
   Statement `if`s keep their bytes. A `Void` function may still end in
   such an `if`: Stage 2 treats `Void` and `Option<Void>` as compatible,
   so it accepts what 2.3.0 accepted. The TypeScript checker rejects that
   function; this is the one place where Stage 2 accepts more.

Three small pieces stay outside the table, each for a stated reason:

- `sld_is_int` and `sld_is_if` give types to the nodes that the
  string-literal dispatch rewrite (ADR-0003) creates. Those nodes do not
  exist when the checker runs, so the table has no entry for them.
- `ty_of_node` types a literal that has no table entry from its own
  value. Codegen creates such literals (a lowered site's `0`, for
  example), and without a type `0` would count as a possible String.
- `acs_elem` takes the element type for `array_contains` from the
  needle's checker type when the array's type is partial, such as the
  `Arr:Any` that `map_values` returns.

A differential test (`tests/checker/stage2-type-parity.test.ts`) checks
that Stage 2's types equal the TypeScript checker's types per node, over a
corpus of 1,913 modules from the test suite and all examples. It also
checks that record-only mode records the same types as the full check.

## Type strings and type names

The checker spells types as strings: `Int`, `Arr:T`, `Opt:T`, `Res:A|B`,
`Tuple<A,B>`, `Fn(A)>R`, `Named:R`, and `Any` for unknown. Codegen has its
own spelling (`Array:T`, `Tuple:2:A:B`, bare record names). Type names are
any string, so a name can hold the delimiters (`Left,Right`, `a|b`), a
builtin spelling (`Int`, `Array`), or `Any` itself.

Decision: a type name never reaches a type string unless it is plain.

- At entry, after the AST is expanded and migrated, one pass renames every
  user type (record, enum, alias) whose name is not plain. Plain means
  letters, digits and `_`, not starting with a digit, and not a builtin
  spelling (`Int`, `Array`, `Any`, `Named`, `Fn` and the rest).
  `Option` and `Result` keep their names, because the TypeScript checker
  rejects records with those names. The pass rewrites the definitions and
  every reference: named types, record literals, enum constructors and
  import lists.
- The new name is a token `~n~`. The marker is one `~` more than the
  longest run of `~` in any string of the module, so no name, id or
  literal can contain it.
- Errors and the type dump translate tokens back to the original names.
  Inside an error, the original name is written as an escaped JSON string,
  so a name with a quote no longer breaks the error JSON.
- With plain names inside, both spellings parse by structure. The parsers
  (`t_end`, `t_list`, `edict_type_end`) skip a whole component, so nesting
  works at any depth. The old `string_contains(t, "Any")` and
  split-at-the-first-`|` reads are replaced by `t_has_any`, `t_res_ok` and
  `t_res_err`. `ty_partial` walks the codegen spelling.
- Unknown is the bare string `Any`. A user name only appears behind
  `Named:`, and `Any` is a reserved spelling, so the two cannot meet.

Cost: a module with only plain type names skips the pass, and type names
never reach the WASM bytes (renaming every type in 400 corpus modules gave
identical bytes). Such modules compile exactly as before.

Rejected: escaping names inside every printer and at every lookup key.
That touches about 150 places that read a name from the AST, and one
missed place is a silent miscompile. A rename at the source covers all of
them at once.

A unit name is free text too, and it sits inside the type string
(`Unit:Float:usd`). It is spelled in one place, so it is escaped there, not
renamed: `,`, `>`, `|`, `)`, `"`, `\` and U+0001 become U+0001 plus one
letter. Errors and the type dump reverse it, and an error writes the name
as escaped JSON. A name without those characters is spelled as written, so
`m/s` and `°C` cost one scan of the name and nothing else. A unit named
`a,b>` inside a tuple was parsed as two tuple fields before
(`type_mismatch expected String actual b`).

Rejected: renaming units with the type-name pass. Finding the unit types
needs a walk over the whole module, which added 10% to the compile of the
compiler itself (2,447M to 2,683M interpreter steps).

Unknown is per component. `None` is `Opt:Any`, and a tuple holding it is
`Tuple<Opt:Any,Float>`: the known parts stay known.

- A generic type variable binds to a type even when parts of it are
  unknown. A second binding of the same variable joins the two (`t_join`),
  so `Opt:Any` and then `Opt:Float` give `Opt:Float`.
- Codegen keeps an unknown top-level type partial (`Array`, `Option`), as
  before. Inside a tuple or a `Result`, an unknown part compiles as the
  32-bit default (`Int`, `Option:Int`, `__fn` for a function), as 2.3.0
  did. Before this, one unknown element dropped the whole tuple type, and
  a bare `Option` inside a tuple spelling read the next slot as its
  payload.
- `match` takes the enum from the variant name when the target's type
  does not name it: `Some`/`None` mean Option, `Ok`/`Err` mean Result, and
  any other name means the one user enum that has it. When no enum
  resolves, codegen reports `match_target_unknown`. It no longer falls
  back to tag 0, which is the `None` tag.

- A function type is not an entry that `ty_of` returns, but the checker
  still needs it to type what holds the function. It records `Fn(...)>R`
  under an internal key (U+0001 prefix), and tuples, `Some`, `Ok` and
  `Err` read it from there. So `(() => 2.25, () => -0.5).1()` is `Float`,
  not unknown.
- Codegen reads that key in two places, for widths only. A lambda declares
  a `Float` or `Int64` result when its checked type has one, and a call
  through a function value passes and returns `Float` and `Int64` as the
  callee's checked type says. Before, every lambda returned 32 bits and
  every such call passed 32-bit arguments, so a lambda that took or
  returned a `Float` was invalid WASM.
- The checker records the type of every name a `match` arm binds, under an
  internal key made from the arm's id and the name. The scan that sizes a
  lambda's capture slots reads it, for every field of the pattern. So a
  captured pattern binding is as wide as its field, also when only the
  checker knows the type of the match target.

`tests/checker/stage2-type-encoding.test.ts` is the round-trip property
test: 200 seeded random types, nested up to 5 deep, over 19 hostile names,
with every component read back through access, `unwrap`, `unwrapOk`,
`unwrapErr` and `array_get`.

## Cost of reading a type

A type is a string, and every read parses it. `string_charCodeAt` and
`substring` walk a string from its start, so a scan by character position
was quadratic: a tuple of 80 fields cost 931M interpreter steps where
2.3.0 needs 24M.

Decision: keep the string, and read it in bytes.

- The type-string helpers read with `string_byte_at` and
  `string_byte_length`, which are O(1), and cut with a byte slice. The
  delimiters are ASCII, so this is exact for any UTF-8 name.
- A tuple access walks to its field and cuts only that field.
- One pass (`tc_go`) turns the checker's spelling into codegen's.
- A type spelled in more than 2,048 bytes is not read from the table. A
  type that long is always a heap value, so its node compiles as a 32-bit
  pointer, and every scalar read out of it is a node with its own entry.
  A tuple access whose target has no type reads its own entry. The checker
  still checks with the full type. 2,048 bytes is about 300 mixed fields,
  or pairs nested 7 deep.

Bounds, in interpreter steps from `main`, each a test in
`tests/codegen/stage2-regressions.test.ts`:

| Program | 2.3.0 | Now | Test bound |
|---|---|---|---|
| Lambdas nested 30 deep, user function | 5.78M | under the bound | 11.6M (2x) |
| Lambdas nested 30 deep, `array_map` | 22.17M | under the bound | 44.4M (2x) |
| Pairs nested 20 deep | 3.03M | 6.93M | 9.1M (3x) |
| Tuple of 300 fields, every field read | 745.33M | 127.55M | 190M (a quarter) |

Rejected: types as ids into a table of structures. Every read becomes
O(1), but it replaces every place that builds, compares or prints a type.

## Map value types

A map is an `Int` handle to both checkers, and the language has no typed
map. Stage 2 still tracks the value type of a map whose creation it sees,
so `map_values` and `map_get` know what comes out. Codegen guesses
nothing; it reads the result types.

- `map_new()` starts a map with an unknown value type. `map_set(m, k, v)`
  joins `v`'s type into it, and `map_delete` keeps it. `let`, identifiers,
  `if`, `match` and blocks carry it to the next read.
- A write or a `map_get` default on a `let`-bound map also teaches that
  binding, so a later `map_values(m)` sees it.
- `map_values(m)` gets `Arr:V`; `map_get(m, k, d)` gets `V` when `d` does
  not fix the type.
- A map that receives two value types that do not join (`String` and
  `Int`) has an unknown value type, and each read takes its type from its
  own call site, as before.
- The tracking lives under internal keys in the checker's side table
  (prefixed with U+0001), so the recorded type of the handle stays `Int`,
  and errors and the type dump are unchanged.
- Not tracked: a map passed in as a parameter or returned from a
  function. Its reads type from the call site, as before.

## Node ids are unique

The table is keyed by node id, so two nodes with one id share one type.
With an `Int` and a `String` under the same id, codegen compiled one of
them with the other's type: two modules that reused the ids `n1` to `n15`
returned 40 where 2.3.0 returned 4.

Decision: both entry points reject input in which two nodes have the same
id, with `duplicate_id`. `main` already did. `compile_checked` now runs
the same check during its scan.

- The check covers one module and a module array alike, so no input
  reaches the table with a shared id. There is no wrong-code path.
- The multi-module pipeline (`compileMultiModule`) is not affected. Its
  merge step gives every node a new id before it calls `compile()`.
- `check()` rejects a duplicate id in one module, so `compile()` after
  `check()` never sees one.
- What changes: `compile()` or `compileWithSelfHosted()` called directly
  with a module array, or with unchecked input, that repeats an id. 2.3.0
  compiled it; this compiler rejects it.

Rejected: keying the table by module and id. It separates two modules of
an array, but two nodes with one id inside one module still collide, so a
wrong-code path stays. It also adds a module key to every lookup.

## The unsound case: a map with mixed value types

A map is an untyped handle. `map_get`, `map_values` and the other map
builtins type their value from the call site: the default argument, the
expected type, or a lambda annotation. Nothing ties two call sites on the
same map together.

A program that stores a String under one key and an Int under another,
then reads both, type-checks. Each read is compiled with the type its call
site names. A read that names the wrong type reinterprets the stored
value: an Int read of a String value gives the string's address, and a
String read of an Int value reads memory at that number. Both checkers
accept this program today. Fixing it needs a typed map, which is a
language change and out of scope here.

## Consequences

- The fixed bugs, each with a test that fails on 7d022c3
  (`tests/codegen/checker-types-codegen.test.ts`):
  - `map_get` with a String default compares and interpolates as text.
  - `array_contains` sees the element type of an array that an
    unannotated local lambda returns.
  - `array_contains` works when the array and the needle come from
    untyped parameters of nested lambdas.
- User modules that do not hit those bugs compile to the same bytes as
  before. Examples and the three bootstrap tools are byte-identical to
  7d022c3 in both entry points.
- `compile()` on a module that fails the checker can produce different
  bytes, because record-only typing stops at the first error in a
  function. Such input was never supported; `check()` rejects it.
- Compile cost rises. The checker now runs inside `compile()`, and it
  records a type for every node.

## Alternatives considered

- **Extend codegen's own inference.** Rejected. It is a second type system
  that has to agree with the checker on every construct. Each gap it had
  was a place where it disagreed, and maps cannot be inferred locally at
  all.
- **A type table from the TypeScript checker.** Rejected. The compiler is
  self-hosted (ADR-0001): `compiler.wasm` must compile a module without
  TypeScript. A TypeScript table would also give the WASM and native
  entry points different inputs.

## Evidence

Measured against 7d022c3 on 3,129 modules captured from the test suite,
the 72 example files and the three bootstrap tools, in both entry points.

- Examples and bootstrap tools: same bytes, same errors.
- Corpus, `main`: 4 modules change bytes, all TS-valid, all with the same
  results. Two drop an unneeded unbox (-2 B). Two move an unbox from
  `map_values` to its use site (same size).
- Corpus, `compile_checked`: those 4, plus 11 modules that `check()`
  rejects. Ten keep the same results. One, `[if true then 1.5 else y]`
  with `y` undefined, now gives invalid WASM: the `if` has no type after
  the error.
- Errors, all from the checker change: 15 messages keep the same error on
  the same node with a more precise type (14 `Fn` become `Fn(...)>R`, one
  `Named:Option` becomes `Opt:Any`). One module that `check()` accepts
  now compiles; two that it rejects now fail. The codegen change alters
  no error.
- Differential test: every node agrees, with no allowlist, and a module
  that `check()` accepts and Stage 2 rejects fails the test. Over 1,500
  modules that `check()` accepts give the same bytes from `main` and
  `compile_checked`.
- Compile cost, in interpreter steps for the three bootstrap tools and a
  300-arm String `match`, against 7d022c3 (bridge-gen, tools, disassembler,
  match):
  - `main`: +12%, +9%, +13%, +7%. The checker already ran here; it now
    records a type per node.
  - `compile_checked`: +23%, +19%, +27%, +13%. The checker now runs here
    too, once.
  - Commit A alone: `main` +10%, +8%, +10%, +5%; `compile_checked` +21%,
    +18%, +24%, +11%.

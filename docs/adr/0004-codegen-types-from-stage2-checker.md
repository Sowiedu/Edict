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

Two earlier versions of this change went too far. Five reviews showed
where:

- **The first deleted codegen's inference** and read every type from the
  checker. The inference knew things the checker did not, such as what a
  map holds after a write, and every gap was a silent wrong value.
- **The second kept the inference and let the table set widths** (`Float`,
  `Int64`, `Void`) at three kinds of site. One value passes many sites.
  Where one site took its width from the table and the next kept
  2.3.0's, the module was invalid WASM, and programs that 2.3.0 compiled
  right broke.

Both are rejected below.

## Decision

Codegen keeps the 2.3.0 inference, unchanged. The Stage 2 checker types
every expression one time per compile and records each known type in a
table keyed by node id. Codegen asks the table only where its own
inference has no answer, and only for how a 32-bit value is treated.

**The table never decides a width.** Every width, field offset and enum
tag is what 2.3.0 chose.

Both entry points run the checker: `main` (check and compile) reports its
errors, and `compile_checked` (`compile()`) runs it in record-only mode.

### The pick rule

For the type of an expression, codegen asks the 2.3.0 inference first.
That answer stands unless it is weak: `Int`, nothing, or a bare `Array`,
`Option`, `Result` or `Tuple`. For a weak answer, the table's type is used
only when all of these hold:

- It is fully known: no component is unknown.
- It is built only from `String`, `Bool` and `Int`, alone or inside
  `Array`, `Option`, `Result` and `Tuple`. A type with `Float`, `Int64`,
  `Void`, a record, an enum or a function anywhere inside is refused. A
  unit type counts as its base type.
- For a bare `Array`, `Option`, `Result` or `Tuple`, it is the same kind.
- The node is not a literal. A literal is typed from its value.

In every other case codegen does what 2.3.0 did. One function applies the
rule (`ty_pick`), from three places: the inference for an expression, the
scan that sizes capture slots, and the type of a value after its code is
emitted. One more function reads the table, to ask whether a value is
a tuple: `ty_unplaced`, in the next section.

A type is refused whole for one wide part, because the code that stored
the value chose every width in it with the 2.3.0 inference. In the
version before this rule, `Array<Float>` from the table made three review
programs invalid that 2.3.0 compiled right. Records and enums are refused
for the same reason: such a type decides field offsets and payload
widths. With an enum from the table, a `match` bound a payload as `f64`
while the code that built it kept `i32`.

### A read that codegen cannot place

Codegen loads a tuple field or a record field in one place. For a tuple
it knows, slot `i` is at offset `8 * i`. For a record it knows, the
offset comes from its own field table. For every other target it loads
offset 0 as a 32-bit value and calls the result `Int`. 2.3.0 did the
same.

The table refuses a tuple with a `Float`, an `Int64`, a record, an enum
or a function inside, so such a tuple stays unknown to codegen when the
inference does not know it either: for example behind `Some` and a
`match`. The table still named the type of the field. For
`Some((3, 1.5, "a"))` and `Some((4, 2.5, "b"))` matched to `t` and `u`,
`t.2 == u.2` loaded slot 0 of each tuple, and the table called those
bytes a String. The program returned 0 where 2.3.0 returned 1, and with
an `Int64` in place of the `Float` it trapped.

**A module with such a read is built without the table.** When codegen
meets the read while the table is in use, it stops with the marker
`\u0000ty`, the way `\u0000acs` stops a build. The driver
(`compile_module_ex3`) then builds the module again with an empty table.
The verdict is the same, and the bytes are those of `compile_no_types`:
2.3.0's.

The whole module loses the table, not the one node, because the value
travels. A `let`, an `if`, a `match`, a block, an operator, a lambda
that captures it: each has a node of its own that the table types as a
String. With the table, 7 of 14 such paths returned a different value
than 2.3.0 for a tuple with a `Float`, a record or a lambda inside, and
6 for a tuple with an `Int64`. Following the value from
node to node is a data-flow analysis across lambdas and calls. With no
such read in the module, no value of the module is loaded from an
unknown place, so every answer of the table is about bytes that are
what the checker says.

One such read is placed: field 0 of a value that the checker types as a
tuple. Slot 0 is at offset 0, where codegen loads. `ty_unplaced` asks the
table for that one fact. A record field with the name `0` does not
count: the checker's type of the target must be a tuple.

These are the reads in codegen, and why only this one stops the build:

- **Tuple field and record field** of a target codegen does not know:
  the read above.
- **Payload of an enum variant, `Some`, `Ok` or `Err` in a `match`.**
  The offset comes from the constructor that the pattern names, not from
  the type of the target. A wide payload loaded as 32 bits has a wide
  type, which the table refuses.
- **Array element** (`array_get`). The step is 4 bytes, or 8 where
  codegen knows a `Float` or `Int64` array. A wrong step needs a wide
  element, and the table refuses its type.
- **Map value** (`map_get`). A host call. The width comes from the
  default.
- **`unwrap`, `unwrapOr` and the like.** Host calls that return 32
  bits.
- **Length of an array or a String, the tag of a `match` target.**
  Offset 0 by definition.
- **Captures of a lambda.** Offsets and widths come from the capture
  list that the same scan wrote.
- **A lambda result, a `let`, an `if`, a `match`, a block.** They pass a
  value on and load nothing.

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
- A tuple field or record field the inference cannot find, where the
  table knows the target. Where it does not, see the section above.
- `if`, `match` and array literals, typed from their first branch or
  element.

At all of them the rule above decides, the same way. The table wins when
it names a `String`, a `Bool`, or a container of `String`, `Bool` and
`Int` with known contents. 2.3.0's answer wins in every other case. So
the table can change how a 32-bit value is treated (text compare instead
of pointer compare, text instead of a number in an interpolation), and
never how wide it is or where a field sits.

### String comparison

A comparison of two Strings calls a helper, and the scan must link the
helper before the code is emitted. The scan and the compile step use one
test: a side is a String by the pick rule. An earlier version of this
change asked only the 2.3.0 inference in the scan, so `<`, `>`, `<=` and
`>=` with a table-typed side called a helper that was not linked:
invalid WASM.

This is what changes against 2.3.0:

- **Both sides typed by the table.** For
  `map_get(m, "a", "") < map_get(m, "b", "")`, 2.3.0 typed both sides
  `Int` and compared the two addresses. Now the text is compared.
- **One side a String, the other untyped.** An ordered comparison was
  invalid WASM on 2.3.0. Now the text is compared.
- **Neither side typed.** Two values read from `map_values(m)` of an
  untyped map compare by address, as on 2.3.0. Neither checker types
  them.

### What the checker knows

- **Generic builtins.** A builtin unifies its type variables from the
  arguments and the expected type. A lambda passed to a builtin takes its
  parameter types from the builtin's signature.
- **Joins.** `if`, `match` and array literals join their branch or element
  types.
- **Unknown is per component.** `None` is `Opt:Any`, and a tuple holding
  it is `Tuple<Opt:Any,Float>`: the known parts stay known.
- **Function types.** The checker keeps `Fn(...)>R` for lambdas, also
  inside tuples, `Some`, `Ok` and `Err`. Each lambda is checked one time.
  A named function's signature is built one time and stored in the
  table.
- **Aliases.** Each alias resolves one time, depth-first with an explicit
  stack, so an alias may name one defined after it. An alias that is still
  open when it is reached again is a cycle and stays a name.
- **`if` without `else`.** It is `Option<T>` of its branch. Over `Void`
  it is `Void`, as in 2.3.0's check.
- **After an error.** The checker records the first error and goes on to
  the other definitions.

The checker does not track what a map holds. Codegen's own tracking of map
writes does that, as on 2.3.0.

### The verdict

`main` accepts every module that 2.3.0's `main` accepted. The checker now
infers more than 2.3.0's did, and with more types it finds errors that
2.3.0 never looked for: a recursive type alias is not equal to its own
expansion, and a unit value does not fit a value of no known type. So the
verdict has two steps:

1. The checker of this change, with everything it can infer. A module
   that passes is accepted.
2. After an error, the type check of 2.3.0 runs on the module as it came
   in. Where it finds no error, the module is accepted. Where it finds
   one too, the error of step 1 is reported.

Step 2 is 2.3.0's check, not a copy of its behavior. 2.3.0's type check
reaches 55 definitions. This change touched 32 of them, and each of those
is kept unchanged under the name `v230_<name>` (`V230_` for a record).
The other 23 are still byte-equal and are shared. One definition is new:
`v230_check` builds the four maps of the module and the environment with
2.3.0's own lines, on the module before type names are renamed, and
starts the check.

So `main` accepts a module when this checker or 2.3.0's accepts it. That
holds for every module, by construction, and not only for the shapes a
test names. `tests/checker/stage2-kept-check.test.ts` keeps it true: it
compares the 55 definitions with hashes of 2.3.0's, checks that a kept
definition reaches only kept or unchanged ones, and compares the builtin
signatures they read with 2.3.0's. A change to a shared definition fails
there.

A definition that fails step 1 is checked once more with fewer inferred
types: a generic builtin call has the result type that 2.3.0 gave it, and
a lambda parameter takes no type from the surrounding call (`plain` in
the checker environment). An earlier version of this change took the
verdict from that pass. It was not 2.3.0's check: a tuple field and a
call of a local lambda had a type in it, and a cyclic alias stayed a
name, so it rejected modules that 2.3.0 accepted. It no longer decides
anything. It fills the type table for the definition, and its error is
the one that is reported. Removing it changes the table of such a
definition, so that is a separate change.

`compile_checked` gives no verdict, as before.

Where the verdict of the whole of `main` can still differ from 2.3.0's:

- **The other checks** (schema version, duplicate ids, complexity,
  effects, contracts) run 2.3.0's definitions too: 102 of the 103 they
  reach are byte-equal. The one that differs, `v3_type_str`, spells a
  type: a function type and a tuple type in full, a unit name escaped.
  These checks run on the module after type names are renamed, with this
  change's environment. The contract verifier is the only one that reads
  a type, and it only asks whether a type is `Int`, `Bool`, `String`,
  `Any` or an array, which the spelling does not change. The answer
  differs for one input: a chain of three or more aliases in which each
  is defined after the one that names it. 2.3.0 did not resolve such a
  chain and rejected the module. Of 154 probes with a contract over an
  alias, 18 differ, and 2.3.0 rejected all 18.
- **The name list for suggestions** is empty in step 2. It only fills
  the `candidates` of an `undefined_reference`, and no error of step 2 is
  reported.
- **Codegen can still refuse a module.** The results test covers that:
  no entry point rejects any of the 4,191 modules that 2.3.0's `main`
  built.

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

### Node ids and table keys

A node id is free text, so no id may reach an entry that is not its own.

- **Ids are unique.** Two nodes with one id would share one type. Both
  entry points reject such input with `duplicate_id`; `main` already did.
- **Reserved keys.** The table keeps two kinds of entry of its own, under
  keys that start with U+0001: `\u0001f:<id>` is the function type of the
  lambda with that id, and `\u0001s:<name>` is the signature of a named
  function. Only the checker reads them.
- **A node whose id starts with U+0001 is neither recorded nor read,** at
  every writer and every reader. It compiles as on 2.3.0.
- **No entries for pattern bindings.** An earlier version recorded the
  type of each name a `match` arm binds, under a key built from the
  name, and an unrelated node could read it. Only the width sites read
  those entries, so they went with the widths.
- **The refused mark.** While a type is converted for codegen, U+0001
  stands for a refused part. A converted type that holds it is dropped.

## The guarantee

`compile_no_types` is a debug export that compiles with the table
withheld. Tests in `tests/checker/stage2-results-parity.test.ts` use it
over the examples, the corpus, the programs of seven reviews and 199
probes: 4,240 modules that 2.3.0 compiled to valid WASM.

- **Without the table, the bytes are 2.3.0's.** That holds for 4,232
  modules. The other 8 are in
  `tests/fixtures/stage2-no-types-exceptions.json`, each with its reason:
  hostile type names and alias chains, which are fixed outside the table.
- **The table changes the bytes of 392 modules.** The number is pinned in
  the test. For these, the results comparison with 2.3.0 is the check.
- **No entry point rejects a module that it built on 2.3.0.** 2.3.0's
  `main` built 4,345 of the 4,647 modules. There is no exception.
- **A module that 2.3.0 could not build and that runs now returns a
  written-down value.** 15 generated modules were invalid WASM from both
  entry points and run now, each with its known result.
- **A module that the check of 2.3.0 rejected and that `main` builds now
  returns the right value.** There are 10. The 6 alias chains and 2
  probes return it. `corpus#390` and its probe do not, and the test
  names both: see the two limits on whole-number literals below.

Where the 392 are:

| Set | Modules | Table changes the bytes | Result differs from 2.3.0 |
|---|---|---|---|
| Examples | 42 | 0 | 0 |
| Recorded test modules | 1,908 | 0 | 0 |
| Generated corpus | 303 | 12 | 6 |
| Review 3 | 16 | 0 | 0 |
| Review 4 | 1,102 | 191 | 185 |
| Review 5 | 92 | 64 | 3 |
| Literal probes | 36 | 0 | 0 |
| Review 7 | 587 | 85 | 29 |
| Review 8 | 154 | 40 | 19 |

The review programs were written to hit `map_get` with a String or Bool
default and Strings in untyped containers, which is why the table touches
so many of them. Every differing result is pinned with the old and the
new value. The programs of review 7 are recursive type aliases and unit
types: an earlier version of this change rejected 551 of them. The
programs of review 8 are a field read out of a value whose layout
codegen does not know, on every path to a use, and controls where the
table is right. Before that rule the table changed 11 more modules of
the older sets (363 of 4,493): each has such a read.

## Known limits

- **`map_get` has the type of its default. This is a change from 2.3.0.**
  2.3.0 read the result as an `Int` unless the default was a `Float` or
  an `Int64`. On a map of Ints, `map_get(m, k, "")` printed `5` on 2.3.0
  and is a bad String pointer now, and `map_get(m, k, false)` printed `5`
  and prints `true` now. Use a default of the value's type. A map whose
  values do not have the type of the default was never sound.
- **A map with mixed value types is unsound.** A map that holds a String
  under one key and an Int under another type-checks, and each read
  compiles with the type its call site names. Both checkers accept this.
  The fix is a typed map, which is a language change.
- **Two values of an untyped map compare by address.**
  `array_get(map_values(m), 0) == array_get(map_values(m), 1)` over
  String values compares the pointers, as on 2.3.0.
- **A lambda parameter over a map's values is typed `Int`.**
  `array_map(map_values(m), (v) => "${v}?")` over String values prints a
  pointer, as on 2.3.0.
- **Every width limit of 2.3.0 stays.** See the next section.
- **A whole-number literal is stored as an integer in a `Float` tuple
  slot and in a `Some`, `Ok` or `Err` payload.** JSON does not tell `5`
  from `5.0`. For `let t: (Float, Float) = (5, 10)`, `t.0 + t.1` returns
  garbage from both entry points, as on 2.3.0. In a tuple, annotate the
  literal as `Float`. A `let`, an array element, a record or enum field,
  an argument, a return value and an `if` branch convert the literal.
- **`main` builds some modules that the check of 2.3.0 rejected by
  mistake, and gives what `compile()` gave on 2.3.0.** 2.3.0 did not know
  the type of a tuple field, so `t.1 / 4` in a `Float` function was a
  `type_mismatch`, also in a correct program. It also rejected an `Err`
  of a `Result<Result<Int,Bool>,Float>`. Both false errors are gone.
  Where such a module also has a width fault of 2.3.0, `main` now gives
  what that fault gives: the wrong value of the tuple above
  (`corpus#390`), or invalid WASM (`review6/nesting/nestingv` and
  `nestingl`, and 9 generated modules).
- **`main` builds one module again that is invalid WASM.**
  `fn main() -> Float { match Some(1) { Some(x) => x, None => 2.5 } }`
  (`review4/intAsF`) has an `Int` where a `Float` is expected. This
  checker finds it and the TypeScript checker does too. 2.3.0's did not,
  so the module is accepted and the engine refuses it, as on 2.3.0.
- **One read that codegen cannot place switches the table off for the
  whole module.** Every result of the module is then 2.3.0's, the wrong
  ones too. `array_map(people, (p) => p.name)` with no type on `p` loads
  offset 0, so it is right only for the first field, as on 2.3.0. A
  `String` in a tuple next to a `Float`, reached through `Some` and
  `match`, prints as a number again unless it is field 0. One review
  program that was right is wrong again as on 2.3.0
  (`review7/gen/id-u1f`): its node id starts with the reserved
  character, so the table cannot say that the target is a tuple.
- **Such a read still loads offset 0.** For `Some((3, 1.5, "a"))` and
  `Some((4, 2.5, "a"))`, `t.2 == u.2` compares 3 with 4 and is false, as
  on 2.3.0
  (`tests/fixtures/stage2-regressions/unplaced-read-5-equal-strings.json`).
- **A module with such a read costs more to compile.** The build runs to
  the read, then starts again without the table: 31% to 35% more steps
  on five small programs from `main`, 10% from `compile()`. A module
  without one costs the same as before.
- **A module that both checkers reject costs more to reject.** 2.3.0's
  type check runs after this one: 1% to 11% more steps on seven rejected
  programs.
- **A type over 2,048 bytes is not read from the table.** That is about
  300 mixed tuple fields, or pairs nested 7 deep. The table has no answer
  for such a node, so it compiles as on 2.3.0. The checker still checks
  the full type.
- **An `Option` whose inner type is unknown where it is built.** For
  `let o = Some(None)`, the inner `match` takes the wrong arm or reads the
  payload as `Int`, as on 2.3.0.
- **`compile()` rejects a repeated node id.** 2.3.0 compiled a module
  array that reused ids. `compileMultiModule` is not affected: it gives
  every node a new id first.
- **Stage 2 accepts a `Void` function that ends in an `if` without
  `else`.** The TypeScript checker rejects it. 2.3.0 accepted it, so this
  stays.
- **`compile()` on input that fails `check()` can give different bytes
  than 2.3.0.** The table holds what the checker typed before the error.
- **Deep nesting has the depth limits of 2.3.0.** The compiler recurses
  per level, and the engine's stack ends it. A fresh V8 instance traps
  from about 300 levels of `Some` or of arrays. After V8 has optimized
  the compiler, `Some` compiles to about 670 levels and arrays to about
  1,010; deeper input fails as `invalid_json`. 2.3.0 has the same limits.
- **A nested `Some` costs more than on 2.3.0.** Its type grows with its
  depth, so the cost is not linear up to the 2,048-byte limit: 200 deep
  costs 23.55M steps against 7.21M.
- **Compile cost rises.** The checker now runs inside `compile()` and
  records a type per node. See the numbers below.

## Left for a second change

These programs were invalid WASM, trapped or returned garbage on 2.3.0,
and do the same now. Each needs a width from the checker, and a width
must have one source at every site that touches the value. An earlier
version of this change fixed them at three kinds of site and broke
programs that 2.3.0 compiled right.

- **First: convert a whole-number literal in a `Float` tuple slot and in
  a `Some`, `Ok` or `Err` payload,** as a `let`, an array, a record, an
  argument and a return value already do. Its tests are the probes
  `review6/lit/*` and `review6/c390/*`, and `corpus#390`.
- A `Float` or `Int64` `Err` payload of a `Result` whose `Ok` side is a
  `Result` (`review6/nesting/nestingv`, `nestingl`): invalid WASM.
- A whole-number literal passed to a local lambda with a `Float`
  parameter: invalid WASM.
- A `Float` or `Int64` through a lambda parameter without a type, a
  lambda result, or a capture.
- A `Float` or `Int64` payload of `Some`, `Ok` or `Err` whose type the
  inference does not know.
- A `match` binding of an `Option<Float>` or `Option<Int64>` that feeds
  `array_contains`, and `array_contains` over a `Float` or `Int64` array
  that an unannotated local lambda returns.
- Builtins that take a lambda, over `Float` and `Int64` arrays.
  `array_map` and the others can return garbage or invalid WASM for such
  elements, also with typed lambdas.
- `if` without `else` over `Void` used as a value.
- A record or an enum that only the checker knows.
- A tuple of a String and a wide value through a capture: both halves
  print as on 2.3.0.
- **Place the read.** A tuple slot is at `8 * i` whatever its fields
  are, and a record's offsets are in codegen's own field table. The
  checker's type of the target is enough to load the right bytes; the
  width of the loaded field is the part that needs this change.

The tests and fixtures for them are on the branch
`room/checker-types-widths-parked`.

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
- **Let the table set widths at three kinds of site** (function values,
  pattern bindings, `if` without `else` over `Void`) **and name wide
  contents of a container.** This was the second version. Rejected: it
  fixed programs that were invalid on 2.3.0, and two reviews found others
  that 2.3.0 compiled right and that became invalid WASM, because another
  site still used 2.3.0's width for the same value.
- **Take records and enums from the table.** Rejected: see the pick
  rule.
- **Give pattern bindings a key that nothing else can produce.** Not
  needed: with widths gone, nothing reads those entries, so they are
  deleted.
- **Decide the verdict per call site.** Each generic builtin call and
  each lambda was checked the 2.3.0 way where the precise way failed.
  Rejected: the table lost the types of nested generic builtin calls. A
  second pass per definition keeps them.
- **Take the verdict from that second pass,** and switch off in it each
  thing that this checker infers and 2.3.0's did not. This was the
  verdict rule until the seventh review. Rejected: it is as complete as
  the list of differences. It had two entries, and the review found three
  more (tuple fields, calls of a local lambda, cyclic aliases) in 551
  programs. Keeping 2.3.0's definitions needs no list.
- **Ask 2.3.0's check first, for every module.** Rejected: every compile
  would pay for two checks, and the modules that 2.3.0 rejected by
  mistake (alias chains, `t.1 / 4` on a `Float` tuple) would be rejected
  again.
- **Refuse the table's answer at the read only,** or also at a name
  bound to it. Rejected: see "A read that codegen cannot place". The
  value reaches other nodes through a `let`, an `if`, a `match`, a
  block, an operator and a captured name, and each of those reproduced
  the fault.
- **Switch the table off per function.** Rejected: a lambda returns the
  value to the function around it, and a function passes it to another
  through a parameter or a result whose type the inference does not
  know.
- **Track what a map holds in the checker,** so that `map_get` with a
  default of another type keeps 2.3.0's result. Rejected: a map is an
  untyped handle, and a guess from its writes says nothing about the
  rest.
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
  record-only mode records the same types as the full check. `if`
  without `else` over `Void` is the pinned exception: 20 modules that
  both 2.3.0's check and this one reject.
- `tests/checker/stage2-results-parity.test.ts`: every example, corpus
  module and review program returns what it returned under 2.3.0, in V8
  and in the interpreter, and `main` and `compile_checked` give the same
  bytes. It also holds the guarantee tests above, and the 50 probes of a
  whole-number literal where a `Float` or an `Int64` is declared
  (`review6/...`), each with its right value. The 13 modules that
  2.3.0 compiled wrong are in
  `tests/fixtures/stage2-results-allowlist.json`, each with its reason.
  The 236 review programs whose result differs from 2.3.0 are in
  `tests/fixtures/stage2-review-results.json`, each with the old and the
  new value.
- `tests/checker/stage2-kept-check.test.ts`: the type check of 2.3.0
  inside the compiler is 2.3.0's, definition by definition.
- `tests/codegen/checker-types-codegen.test.ts`: limits of 2.3.0 that the
  table fixes, and every binary operator over every pairing of an
  inferred, a table-typed and an untyped operand.
- `tests/codegen/stage2-regressions.test.ts`: the programs from the
  reviews, from both entry points, the reserved keys, the modules that
  2.3.0's check accepted, the read that codegen cannot place on 14 paths
  for four kinds of tuple, and the cost bounds.
- `tests/checker/stage2-type-encoding.test.ts`: 200 random nested types
  over 19 hostile names, every component read back.

Compile cost in interpreter steps, 2.3.0 against this change:

| Program | Entry | 2.3.0 | Now |
|---|---|---|---|
| `edict-bridge-gen` | `main` | 191.46M | 211.37M (+10%) |
| `edict-tools` | `main` | 219.59M | 246.15M (+12%) |
| `wat-disassembler` | `main` | 208.02M | 234.92M (+13%) |
| `edict-bridge-gen` | `compile_checked` | 159.77M | 204.25M (+28%) |
| `edict-tools` | `compile_checked` | 179.92M | 236.04M (+31%) |
| `wat-disassembler` | `compile_checked` | 168.43M | 228.87M (+36%) |
| The compiler itself | `main` | 2,165.34M | 2,548.54M (+18%) |
| The compiler itself | `compile_checked` | 1,774.82M | 2,487.28M (+40%) |

The compiler's own source is 5.6% bigger with the kept definitions of
2.3.0's check, which is 5 of the points in the last two rows. For any
other accepted module, the kept check costs nothing.

Worst cases, from `main`:

| Program | 2.3.0 | Now |
|---|---|---|
| Lambdas nested 30 deep, user function | 5.79M | 6.74M |
| Lambdas nested 30 deep, `array_map` | 22.20M | 27.19M |
| Pairs nested 20 deep | 3.03M | 4.52M |
| Tuple of 300 fields, every field read | 745.33M | 63.92M |
| 200 aliases, each naming the next | 9.27M (rejects) | 16.63M |
| 20 aliases, each a pair of the next | 3.06M | 4.59M |
| Function with 300 parameters, passed to a call 300 times | 34.65M | 40.60M |
| `Some` nested 200 deep | 7.21M | 23.55M |
| Arrays nested 400 deep | 23.16M | 17.42M |

The regression test bounds smaller inputs, and two shapes that one
change fixed share a module. The CI runner interprets about 1.8M steps a
second while the other test files run, and an empty module costs 3.24M
steps, so the sizes above cost the test file more than a minute there.

| Module in the test | 2.3.0 | Before the fix | Now | Test bound |
|---|---|---|---|---|
| Function with 100 parameters, named 100 times in an array | 6.35M | 14.29M | 7.76M | 9.3M |
| `Some` nested 50 deep and arrays nested 60 deep | 4.71M | 36.53M | 6.71M | 8.1M |
| 20 aliases, each a pair of the next, and 40 aliases, each naming the next | 4.31M (rejects) | traps | 7.30M | 11.0M |
| Lambdas nested 10 deep through a user function and 8 deep through `array_map` | 5.86M | 59.00M | 7.32M | 11.0M |
| Pairs nested 20 deep and a tuple of 30 fields, every field read | 6.14M | over 400M | 7.10M | 10.7M |

"Before the fix" is the compiler of the commit before the fix that the
bound guards; for `Some` and arrays that is the fix that reads type
strings in bytes. Each shape alone also exceeds its module's bound on
that compiler: next to a partner of size 1 it costs 14.50M steps or more
(lambdas through a user function), and the alias pairs trap.

The TypeScript checker records a type per expression only on request
(`recordExprTypes`), for the parity tests. With recording off, `check()`
costs what it cost on 2.3.0 (0.99x to 1.03x on four bootstrap modules).
With recording on for every call, it cost 1.48x to 1.83x.

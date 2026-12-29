# Changelog

## [2.4.0](https://github.com/Sowiedu/Edict/compare/v2.3.0...v2.4.0) (2026-12-29)


### Features

* **checker,bootstrap:** Stage 2 checker resolves the types it left as Any ([1515004](https://github.com/Sowiedu/Edict/commit/15150048d0ceef3206edc74870afee29ece3a215))
* **codegen,bootstrap:** Stage 2 codegen reads its types from the checker ([5f1fffd](https://github.com/Sowiedu/Edict/commit/5f1fffdf858e551d793bd1f12a14ee0b5e30bf11))


### Bug Fixes

* **checker,bootstrap:** accept every module that the check of 2.3.0 accepted ([83c72bd](https://github.com/Sowiedu/Edict/commit/83c72bd66983f3769fe26c81a039c05a49ebc7b9))
* **checker,bootstrap:** after an error, the verdict is 2.3.0's own type check ([8b28768](https://github.com/Sowiedu/Edict/commit/8b2876842d63719252e6b81d6810cc653124c57f))
* **checker,bootstrap:** check each lambda once ([f55af8c](https://github.com/Sowiedu/Edict/commit/f55af8ccb74e7374cea873ce65d318f10993d5f0))
* **checker,bootstrap:** escape grammar characters in a unit name ([ec2fbbb](https://github.com/Sowiedu/Edict/commit/ec2fbbb34e0e3462b4b7c4d72008266d4ad6bb74))
* **checker,bootstrap:** keep function types inside tuples and constructors ([5783fb9](https://github.com/Sowiedu/Edict/commit/5783fb939a6c0eab3cbeff965bd1e65756050463))
* **checker,bootstrap:** keep type names out of type-string syntax ([3501770](https://github.com/Sowiedu/Edict/commit/350177009e0142c148b2bd5d876855aac6c61973))
* **checker,bootstrap:** learn a map's value type from its writes ([402c9a7](https://github.com/Sowiedu/Edict/commit/402c9a7b070beb4c18c5a5f05f24a9111d352318))
* **checker,bootstrap:** no reader of the type table looks up a reserved key ([8ab2c48](https://github.com/Sowiedu/Edict/commit/8ab2c48778238646d8def7a775bdf2707bdac115))
* **checker,bootstrap:** resolve aliases to a fixed point and keep typing after an error ([2e92114](https://github.com/Sowiedu/Edict/commit/2e92114381504789eed216bae5a24ec03ff4c598))
* **checker,codegen,bootstrap:** keep every width that 2.3.0 chose ([0faae26](https://github.com/Sowiedu/Edict/commit/0faae260d471384eaaf1480a67ccdc1f0fbceb12))
* **checker,codegen,bootstrap:** keep Float and Int64 wide through lambdas ([b54bdb0](https://github.com/Sowiedu/Edict/commit/b54bdb0d8571e4df70aca05324cd2655c50b0f23))
* **checker,codegen,bootstrap:** keep known parts of partly unknown types ([c950986](https://github.com/Sowiedu/Edict/commit/c950986e1a3fed694c319d0a3549a334ca7b0609))
* **checker,codegen,bootstrap:** keep reserved node ids out of the type table ([a0ffc9a](https://github.com/Sowiedu/Edict/commit/a0ffc9ad284968c0e8554d810eefc7e9038a376e))
* **checker,codegen,bootstrap:** type an if without else over Void as Option&lt;Void&gt; ([e13b6aa](https://github.com/Sowiedu/Edict/commit/e13b6aaede7bcdc1a442f55289db3239421e6c76))
* **codegen,bootstrap:** a module with a read that codegen cannot place is built without the type table ([ad1ca0f](https://github.com/Sowiedu/Edict/commit/ad1ca0f09deb9175777454d8b2796080ae3857d4))
* **codegen,bootstrap:** link the string comparison when either operand is a String ([8f5b891](https://github.com/Sowiedu/Edict/commit/8f5b89112f0eea4abe9d01e5bcfecb6824dbbf59))
* **codegen,bootstrap:** reject duplicate node ids from compile() too ([d35d1a1](https://github.com/Sowiedu/Edict/commit/d35d1a15c9a6dbceebe8155e7af5f6a6431570e7))
* **codegen,bootstrap:** store a Float or Int64 payload of Some, Ok and Err at its width ([96ea8c7](https://github.com/Sowiedu/Edict/commit/96ea8c702ef8a410050864a9158a74bc4b428626))
* **codegen,checker,bootstrap:** ask the 2.3.0 inference first, the type table second ([d96a4fa](https://github.com/Sowiedu/Edict/commit/d96a4fa44f3c96c4d66a706bd5dd31eb51e36d49))
* **tests:** cut stage2-regressions from 331M to 36M interpreted steps ([0ecb546](https://github.com/Sowiedu/Edict/commit/0ecb5461a71a55e218d53c0af61df185a6ae5a93))
* **tests:** use per-thread CPU timing in remaining Round 16-21 microbenchmarks ([#318](https://github.com/Sowiedu/Edict/issues/318)) ([7f177cb](https://github.com/Sowiedu/Edict/commit/7f177cb55a02cc6c8c260b2335048fb773ff6702))
* **tooling:** order pre-push compiler build and share perf sign-off across worktrees ([#316](https://github.com/Sowiedu/Edict/issues/316)) ([d2f94b2](https://github.com/Sowiedu/Edict/commit/d2f94b2e1f90baf5870fd4443d6e9f74f44f464d))


### Performance Improvements

* **checker,bootstrap:** build a function's signature one time ([9d4b2bd](https://github.com/Sowiedu/Edict/commit/9d4b2bdbc86946db505ec7f74982512406e4ca9f))
* **checker,bootstrap:** the 2.3.0-way pass is a field of the checker environment ([470f2a3](https://github.com/Sowiedu/Edict/commit/470f2a3282f3cb2c23bb7998466d3380158b5780))
* **checker,codegen,bootstrap:** read type strings in bytes, one pass per conversion ([04534d2](https://github.com/Sowiedu/Edict/commit/04534d23e31f825c3b6e98ffb2509b1175c94e9b))
* **checker,codegen,bootstrap:** resolve each type alias one time ([5591275](https://github.com/Sowiedu/Edict/commit/55912756422eec01f57ede3167ce8938a36ec8a6))
* **checker:** record expression types on request only ([805d33f](https://github.com/Sowiedu/Edict/commit/805d33f06c8cf444ffc6b209a175102a4831c737))

## [2.3.0](https://github.com/Sowiedu/Edict/compare/v2.2.0...v2.3.0) (2026-12-28)


### Features

* **codegen,bootstrap:** pack string-literal dispatch into one table and lookup helper ([ccf0022](https://github.com/Sowiedu/Edict/commit/ccf0022776aca1947cab6ebc37fafe39a6830948))


### Bug Fixes

* **codegen,bootstrap:** compare String array elements by text in array_contains ([76ce034](https://github.com/Sowiedu/Edict/commit/76ce0345bfbf2728f918dc6901c2f239556a3c49))
* **codegen,bootstrap:** support Float and Int64 map values in Stage 2 ([88ba14a](https://github.com/Sowiedu/Edict/commit/88ba14af55e8c4d303f31b1763b150a822652667))
* **docs:** stop writing test counts into docs on every commit ([#310](https://github.com/Sowiedu/Edict/issues/310)) ([bf7491f](https://github.com/Sowiedu/Edict/commit/bf7491f2c9dd883d62ae8ba593517bba9a6589ae)), refs [#305](https://github.com/Sowiedu/Edict/issues/305)
* **test:** rebuild AOT and native test binaries when the compiler changes ([#309](https://github.com/Sowiedu/Edict/issues/309)) ([fa0f519](https://github.com/Sowiedu/Edict/commit/fa0f5197eed68fb7edaf5d2f9eac3d8d3da28840)), refs [#308](https://github.com/Sowiedu/Edict/issues/308)

## [2.2.0](https://github.com/Sowiedu/Edict/compare/v2.1.0...v2.2.0) (2026-12-27)


### Features

* **mcp:** fetch compact examples by name and generate async host bridges ([ba43336](https://github.com/Sowiedu/Edict/commit/ba43336ecd9780dc4bbb2502d65ac60b5fe6a273))

## [2.1.0](https://github.com/Sowiedu/Edict/compare/v2.0.0...v2.1.0) (2026-12-27)


### Features

* **codegen,bootstrap:** add WASM v128 SIMD builtins (5.9x-30x faster) and 16B SIMD string/bytes kernels in Stage 2 ([770d241](https://github.com/Sowiedu/Edict/commit/770d2410db13d1a7dde204ac4b3ced83e89e7247))
* **native:** add built-in WASM 2.0 to C11 LLVM native machine-code compiler and dist/edict-native CLI ([ac1f51e](https://github.com/Sowiedu/Edict/commit/ac1f51e2f2f8d8e790aeca2fb73866651ee9a9bf))
* **wasm:** add v128 SIMD 0xFD support to WASI linker, pure-Edict WAT disassembler, and JS interpreter ([c2c35f8](https://github.com/Sowiedu/Edict/commit/c2c35f8c4114e77dcb500b2b83f5bf4fcfa8e5ee))


### Bug Fixes

* **bootstrap:** remap 0xFD v128 SIMD memargs in multi-memory build-edict-cli linker ([116bd63](https://github.com/Sowiedu/Edict/commit/116bd635b3a0d7469916c5f47a15c281e2a164b0))
* **interpreter:** add multi-memory support and all 236 WASM 1.0 SIMD 0xFD opcodes with V8 parity ([6a0bbf0](https://github.com/Sowiedu/Edict/commit/6a0bbf0dc621a4ba9f29fd87e063876e2f805301))
* **native:** close all 8 WASM 2.0 and v128 SIMD spec parity gaps in wasm-to-c ([f46fb1c](https://github.com/Sowiedu/Edict/commit/f46fb1cbbd265c6ced639f31ef4b540086777c41))
* **tests:** use per-thread CPU timing for parallel microbenchmark assertions ([#303](https://github.com/Sowiedu/Edict/issues/303)) ([af3ab9e](https://github.com/Sowiedu/Edict/commit/af3ab9eb785c3211647bf8d44bb4be0e7faad851))
* **tooling:** support fresh git worktrees cleanly for hooks, symlinks, and tests ([#302](https://github.com/Sowiedu/Edict/issues/302)) ([40d2bb8](https://github.com/Sowiedu/Edict/commit/40d2bb8f676206d768bc02314e186c8b5f12d766))
* **wat:** complete all 236 WASM 1.0 SIMD 0xFD opcodes and fail closed on unknown SIMD ops ([e1f19d1](https://github.com/Sowiedu/Edict/commit/e1f19d12626747f8722a535b63f384d61b9bbe76))

## [2.0.0](https://github.com/Sowiedu/Edict/compare/v1.53.0...v2.0.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* Removed the legacy Stage 0 TypeScript compiler backend (src/ir/, Stage 0 codegen/builtin generators, TS wasm-disassembler, and TS AST builder scripts), the `backend: "typescript"` compile option, and `dist/edict-quickjs-full.js`. Edict now compiles purely via the self-hosted Stage 2 WASM compiler (`dist/compiler.wasm`, bootstrapped from `bootstrap/compiler.wasm` + `bootstrap/compiler.edict.json`), disassembles via pure-Edict `dist/wat-disassembler.wasm`, and builds standalone zero-Node WASI/AOT binaries (`dist/edict.wasm`).

### Features

* **bootstrap:** add native __debugMode and setCompilerWasmBytes to Stage 2 compiler ([9b75dce](https://github.com/Sowiedu/Edict/commit/9b75dce02991d5a3c8ea6b4e106fbb58ca8ac548))
* **codegen:** add pure-Edict wat-disassembler wrapper (2.09x faster) and shared wasm-constants ([dd2c7ab](https://github.com/Sowiedu/Edict/commit/dd2c7ab01821f00f6bdc2faaf64657af5b1a1189))
* retire Stage 0 TypeScript compiler backend and switch to pure self-hosted WASM bootstrap (ADR 0001 Milestone 4c) ([304ef92](https://github.com/Sowiedu/Edict/commit/304ef9248a5aed066cbcda97ed44c7ab8e14267f))
* **wasi:** compile WASI P1 and WASI P2 HTTP components purely via Stage 2 + static WASM linker (zero Stage 0) ([7abcb06](https://github.com/Sowiedu/Edict/commit/7abcb063abbce900eb430f2c0073880b70b95644))


### Performance Improvements

* **codegen:** skip __markExt/__releaseExt on non-ext exports and __enterAllocCall on zero-alloc pass-through Bytes (p26-1) ([1ca00da](https://github.com/Sowiedu/Edict/commit/1ca00da69dc4885264729a7db8d3ef2de3a07e8f))

## [1.53.0](https://github.com/Sowiedu/Edict/compare/v1.52.3...v1.53.0) (2026-12-26)


### Features

* **codegen,bootstrap:** add negative-handle zero-copy Bytes ABI (__get_ext_lens_ptr + sidecar bytes_length) in Stage 0 and Stage 2 ([14b888e](https://github.com/Sowiedu/Edict/commit/14b888e64c216f29c0b4391d1e378092a03004c4))


### Performance Improvements

* **codegen,bootstrap:** add zero-copy negative-handle Bytes pass-through to TS bridge and pure-Edict bridge-gen (p25-3, 3.35x faster) ([df3b59f](https://github.com/Sowiedu/Edict/commit/df3b59f541383f6b05ec354816dc63d6ce20a4fe))

## [1.52.3](https://github.com/Sowiedu/Edict/compare/v1.52.2...v1.52.3) (2026-12-26)


### Performance Improvements

* **codegen:** share single host-import runtime in loadBridge* and emit direct pure scalar exports (p24-1) ([55a7552](https://github.com/Sowiedu/Edict/commit/55a7552b9e751fc19355c1177c85bc912f1424ee))

## [1.52.2](https://github.com/Sowiedu/Edict/compare/v1.52.1...v1.52.2) (2026-12-26)


### Performance Improvements

* **codegen:** bring host-import __createBridgeRuntime to standalone fast-path parity (p23-1) ([24c24c7](https://github.com/Sowiedu/Edict/commit/24c24c79e144b849db713fe544f4ed9a93e1d55e))

## [1.52.1](https://github.com/Sowiedu/Edict/compare/v1.52.0...v1.52.1) (2026-12-26)


### Bug Fixes

* **ci:** guard round20 leaf-inline timing flake under CI and build dist/edict.wasm in publish-npm ([d34b178](https://github.com/Sowiedu/Edict/commit/d34b178882760b7aeed2782d8c1aa858960bad17))

## [1.52.0](https://github.com/Sowiedu/Edict/compare/v1.51.0...v1.52.0) (2026-12-26)


### Features

* **wasi,ci:** wire pure-Edict bridge-gen into unified edict.wasm (8th MCP tool) and add Zero-TS Bootstrap CI gate ([1799bcf](https://github.com/Sowiedu/Edict/commit/1799bcf7a691dd33050cd0a1a5bedcd097513b3e))

## [1.51.0](https://github.com/Sowiedu/Edict/compare/v1.50.0...v1.51.0) (2026-12-26)


### Features

* **bootstrap:** add zero-import pure-Edict WASM TS/JS bridge generator (default + workers) ([0aa4bc2](https://github.com/Sowiedu/Edict/commit/0aa4bc25024d6c41800fc47a6f068b7c91bcdab2))
* **wasi,bootstrap:** add unified zero-Node standalone edict CLI+MCP binary and zero-TS bootstrap verifier ([65a4957](https://github.com/Sowiedu/Edict/commit/65a49570a26db89a3e5c396e0797f45e2eac748c))


### Bug Fixes

* **bootstrap:** mirror short-circuit and/or/implies LHS path-fact propagation in Stage 2 native SMT ([aa433db](https://github.com/Sowiedu/Edict/commit/aa433db658831d86c518df15f813367b287320c3))
* **contracts:** propagate short-circuit and/or/implies LHS path facts into RHS across Z3, Tier-1 SMT, and proven-safe ([9a8c631](https://github.com/Sowiedu/Edict/commit/9a8c631c12a013e61d7e013ced60c56026ccdd89))


### Performance Improvements

* **codegen:** lower Node ASCII write cutoff to 12B, add single-slab Array&lt;String&gt;, and streamline small-output TS bridge exports ([788fa5a](https://github.com/Sowiedu/Edict/commit/788fa5aeaa8de5f1efb9205a989e5929f1a887d0))
* **codegen:** upgrade pure-WASM persistent map_* to 16-way lazy radix hash trie (41.9x faster 50k ops, 81ms WASI self-compile) ([2d0b229](https://github.com/Sowiedu/Edict/commit/2d0b229f19bf895d7d8f343ae80939c86de7a105))

## [1.50.0](https://github.com/Sowiedu/Edict/compare/v1.49.0...v1.50.0) (2026-12-26)


### Features

* **bootstrap:** add native Stage 2 QF-IDL/interval SMT verifier and hash-indexed checker optimizations ([982dddb](https://github.com/Sowiedu/Edict/commit/982dddbf9087c9a20e819634f9719887fdfe393a))
* **bootstrap:** add zero-import pure-Edict WASM AST tooling (lint, patch, compose) ([fcc867d](https://github.com/Sowiedu/Edict/commit/fcc867de4be66e2fb257ed23c84d95087b4a3bab))
* **wasi,mcp:** add standalone zero-Node WASI + Cranelift AOT MCP server ([4e6ad9e](https://github.com/Sowiedu/Edict/commit/4e6ad9ec651d394c31636f3016aa10b5064fcc88))
* **wasi:** add WASI Preview 2 HTTP server (wasmtime serve) and outgoing HTTP client components ([7d928ea](https://github.com/Sowiedu/Edict/commit/7d928ea5711ba1903fab6db2db22a11ae600bc72))

## [1.49.0](https://github.com/Sowiedu/Edict/compare/v1.48.0...v1.49.0) (2026-12-26)


### Features

* **bootstrap,wasi:** add Stage 2 short-circuit/inlining parity and zero-Node WASI self-hosted compiler ([71ad0b2](https://github.com/Sowiedu/Edict/commit/71ad0b2c3d6b3879ef314bc2cc62b106728e805f))


### Bug Fixes

* **contracts:** allow pure string/bytes predicates directly in branches without skipping contracts ([8fd0fec](https://github.com/Sowiedu/Edict/commit/8fd0fec9c0706731dcfea3adb0994b67b035e2b2))


### Performance Improvements

* **codegen:** add branchless ASCII writes, hoisted scratchLimit, and single-sync small-output decode to TS bridge ([074ffc1](https://github.com/Sowiedu/Edict/commit/074ffc167785aadc5eb4b4451c1f455b5d88389e))
* **codegen:** short-circuit boolean and/or, inline string_byte_length, raise pure scalar leaf-inline cap to 32 ([095bcbf](https://github.com/Sowiedu/Edict/commit/095bcbf47139da7a7508655a84cc820c06155c4a))

## [1.48.0](https://github.com/Sowiedu/Edict/compare/v1.47.1...v1.48.0) (2026-12-26)


### Features

* **bootstrap,resolver:** add pure-Edict WAT disassembler module and prefix/case builtin hint matching ([4ad63b5](https://github.com/Sowiedu/Edict/commit/4ad63b5b3e821010c7a3cecdbd261aea8be85275))
* **bootstrap:** move compact expansion, schema migration, and static regex NFA precompilation into Stage 2 ([29de23d](https://github.com/Sowiedu/Edict/commit/29de23d8088e47d85d75521bf5e74c68dba22be2))
* **wasi:** add WASI target, Cranelift AOT native compilation, and WASI I/O builtins ([5ab87d6](https://github.com/Sowiedu/Edict/commit/5ab87d665a44555d95f4de8cd9a4cf803544b258))


### Bug Fixes

* **deploy:** add WASI I/O host stubs to Workers scaffold and interleave round18 JSON benchmark ([33f7c96](https://github.com/Sowiedu/Edict/commit/33f7c9689f2a8dc2fa239215e77828a57798d580))


### Performance Improvements

* **ci:** speed up pre-push hook 3.5-5x via threaded vitest projects and cached Stage 2 build, install wasmtime in CI (Fixes [#290](https://github.com/Sowiedu/Edict/issues/290)) ([e7c3d01](https://github.com/Sowiedu/Edict/commit/e7c3d01d3191e28fa104bbf50d95a04d67a942d6))
* **contracts:** add zero-let Fast Pass A to termination prover (222x speedup on large recursive parsers) ([5331ab7](https://github.com/Sowiedu/Edict/commit/5331ab79305c09de4ed7d79104dc1a438616aaaa))

## [1.47.1](https://github.com/Sowiedu/Edict/compare/v1.47.0...v1.47.1) (2026-12-26)


### Bug Fixes

* **codegen:** support conditional/let TCO COW + read-only helpers, restore 4096-page default, fix shadowed builtins ([24f2da9](https://github.com/Sowiedu/Edict/commit/24f2da9e4b52d4ab7bd321f4a7d2e65dbe09cc31))
* **contracts:** support string_byte_length in pre/post contracts and UTF-8 upper bound &lt;= 4 * string_length ([270e657](https://github.com/Sowiedu/Edict/commit/270e6576d312dc9804201ab9628089bfb09445e3))


### Performance Improvements

* **bootstrap:** mirror conditional/let TCO COW, read-only user helpers, and 4096-page default in Stage 2 ([bcbca64](https://github.com/Sowiedu/Edict/commit/bcbca646b83fc76a5cc574b6c9842729d5b794ee))
* **bootstrap:** mirror N-ary string_concat fusion and tiny leaf-helper inlining in Stage 2 ([ee559e0](https://github.com/Sowiedu/Edict/commit/ee559e01993e1366925e7135841abbe72569b670))
* **codegen:** fix scalar-fn heap reset OOM, add zero-crossing scratch writes and single-slab Array&lt;Record&gt; packing ([42bf128](https://github.com/Sowiedu/Edict/commit/42bf128fc9e71fea2e06777c20b251ace4a3a2be))

## [1.47.0](https://github.com/Sowiedu/Edict/compare/v1.46.0...v1.47.0) (2026-12-26)


### Features

* **contracts:** model exact crypto builtin output lengths in Z3, Tier-1 SMT, and proven-safe ([9d11ea7](https://github.com/Sowiedu/Edict/commit/9d11ea76f8a8d8bd2188674be2828a66fce8a6ce))
* **crypto,bytes:** add zero-copy hmac_sha256_sign_str and constant-time bytes_ct_eq ([a1b1f5a](https://github.com/Sowiedu/Edict/commit/a1b1f5a7e3777add192c0cb210fe8013a2819955))


### Performance Improvements

* **ts-bridge:** lower non-Node ASCII write cutoff to 32 and raise autoResetHeap rewind threshold to 4096 ([6a652a1](https://github.com/Sowiedu/Edict/commit/6a652a18b6a0f99e29a9a2f22fe22c3c31dc819d))

## [1.46.0](https://github.com/Sowiedu/Edict/compare/v1.45.0...v1.46.0) (2026-12-26)


### Features

* **bootstrap:** wire string_byte_at and proven-safe erasure into Stage 2 compiler ([549ff57](https://github.com/Sowiedu/Edict/commit/549ff57c541121952a55e5fa86008898b39ecc34))


### Performance Improvements

* **bootstrap:** mirror Stage 0 TCO loop inlining, select, and hoisted COW in Stage 2 ([d567828](https://github.com/Sowiedu/Edict/commit/d567828e142f4cbd0113717769d82af7d0fbdd26))
* **ir,codegen,contracts:** fuse N-ary string_concat, inline leaf pure helpers, and erase proven string_byte_at checks ([46fb2a6](https://github.com/Sowiedu/Edict/commit/46fb2a6796e22e296ae5aa8962a4befd33e90467))
* **ts-bridge:** batch multi-string parameters into single WASM allocation ([f1b9009](https://github.com/Sowiedu/Edict/commit/f1b90095fa5d31f73dfc8223668d0067a7afb616))
* **wasm:** SWAR/bulk-copy string search & replace, add string_byte_at (p19-2a, p19-3a) ([28cf21b](https://github.com/Sowiedu/Edict/commit/28cf21bd5e1a0b97fc63c2df21f25ea5328dc0d1))

## [1.45.0](https://github.com/Sowiedu/Edict/compare/v1.44.0...v1.45.0) (2026-12-26)


### Features

* **checker,compact:** coerce compound whole-number Float literals and accept compact ty key ([4c331e3](https://github.com/Sowiedu/Edict/commit/4c331e38e43fefa04db64f91d8a63846394fe2e1))
* **codegen:** add target: 'workers' mode to generateTsBridge and edict_emit_bridge ([342724a](https://github.com/Sowiedu/Edict/commit/342724aac16de82dfaa987bd87ac64b47c29d3ee))
* **crypto:** add zero-import reusable HMAC-SHA256 key state and bytes_zero ([2961cb5](https://github.com/Sowiedu/Edict/commit/2961cb58358bc655c70d087c3a939df78b1789b5))


### Bug Fixes

* **codegen:** keep emitWat on Stage 2 via WASM disassembler and auto-run typeCheck on TS backend ([fd03b25](https://github.com/Sowiedu/Edict/commit/fd03b2597813ad1fa55c6c5f787d61802a19ad0f))
* **stage2,codegen:** remove 30-param COW cap, harden __alloc overflow, pass maxMemoryPages ([3df9a69](https://github.com/Sowiedu/Edict/commit/3df9a69e5006470501f6cea7e60de8985eb1b3ec))


### Performance Improvements

* **codegen:** add static literal interning, bulk Array&lt;Record&gt; encoding, and borrowed host Bytes views to TS bridge ([600bb0d](https://github.com/Sowiedu/Edict/commit/600bb0de31dd2851ffd06ed58991251f79f7cce6))
* **codegen:** inline hot TCO loop ops, skip unchanged params, and emit select ([961cb94](https://github.com/Sowiedu/Edict/commit/961cb94aca254c3afc7b9077eafb3e87bdb72d02))

## [1.44.0](https://github.com/Sowiedu/Edict/compare/v1.43.0...v1.44.0) (2026-12-26)


### Features

* **lint,checker:** warn on modules with zero exported functions (p18-4) ([b6734b9](https://github.com/Sowiedu/Edict/commit/b6734b9165fac3f87eabb206ba3ba025b5bd3444))


### Performance Improvements

* **codegen:** speed up pure-WASM JSON DOM parsing and key lookup (p18-2) ([f00bc1e](https://github.com/Sowiedu/Edict/commit/f00bc1e52f4708c2fd3bffb2df6bb9252979e72d))
* **regex:** lazy 0-match zero-copy replace, bulk repl copy, and unanchored literal/class+ fast-paths ([5cd4654](https://github.com/Sowiedu/Edict/commit/5cd4654a6b0b7c74f5621980642e143eb933a0ca))
* **ts-bridge:** fast __syncViews, inline ASCII __readString, tail-rewind skip, and pooled 8KB slab __readBytes (p18-1, p18-3) ([b43e653](https://github.com/Sowiedu/Edict/commit/b43e6533012c549112c21a5c059c225c2190b977))

## [1.43.0](https://github.com/Sowiedu/Edict/compare/v1.42.0...v1.43.0) (2026-12-26)


### Features

* **ir,bootstrap:** algebraic float_exp(a) * float_exp(b) -&gt; float_exp(a + b) product fusion (p17-3) ([7b011a2](https://github.com/Sowiedu/Edict/commit/7b011a2955e06c0f607aa3603271e1e9e5a9ef43))


### Bug Fixes

* **codegen,bootstrap:** wrap 10-byte SLEB128 i64.const in wasm-interpreter & rebuild Stage 2 compiler (369,806 B) ([f7c76f6](https://github.com/Sowiedu/Edict/commit/f7c76f6e273a92be05b999cfa206ff447a7c6028))


### Performance Improvements

* **codegen:** add 8-byte i64 SWAR ASCII string scanner to pure-WASM JSON builtins ([c4af06f](https://github.com/Sowiedu/Edict/commit/c4af06f6343237db5c171bbf776d0ec3997b0462))
* **ts-bridge:** zero-alloc Node Buffer utf8Write fast path in __writeString ([ca39322](https://github.com/Sowiedu/Edict/commit/ca39322a0cda58bf56f74db427e59a619114121b))

## [1.42.0](https://github.com/Sowiedu/Edict/compare/v1.41.0...v1.42.0) (2026-12-26)


### Features

* **bootstrap:** wire Round 16 builtins & Stage 2 float_pow constant-base fold (367,469 B fixed point) ([5ffc6f3](https://github.com/Sowiedu/Edict/commit/5ffc6f3c437d2339bf427f8ff2c138a0c9178e66))
* **wasm,ir,contracts:** add string_byte_length, strict SWAR base64 validator, and float_pow constant-base folding ([de11d9a](https://github.com/Sowiedu/Edict/commit/de11d9ac7cd173c68cfc1a8087b6e3fb57a61501))


### Performance Improvements

* **regex:** add zero-PikeVM anchored full-string fast-path and single-i64 saves copies ([797863e](https://github.com/Sowiedu/Edict/commit/797863e1b31739463e9d950b9b98544579c2e46b))
* **ts-bridge:** zero-alloc view sync and fast string marshaling (p16-3a) ([7cf49d4](https://github.com/Sowiedu/Edict/commit/7cf49d4ca4646e801e6d0a850b9f636c4eab9f35))

## [1.41.0](https://github.com/Sowiedu/Edict/compare/v1.40.0...v1.41.0) (2026-12-26)


### Features

* **bootstrap:** wire Round 15 float math & base64 validator into Stage 2 compiler (363,103 B fixed point) ([b0febd6](https://github.com/Sowiedu/Edict/commit/b0febd647fab7a79f5c335ffa76bf3ad18d58209))
* **regex:** 4-tier per-feature exec pruning and zero-alloc 0-match fast reject ([c3f8c4f](https://github.com/Sowiedu/Edict/commit/c3f8c4f565d7d6a61aa788f0eb770e283f75d761))
* **wasm:** add zero-import pure-WASM float_exp, float_log, float_pow, and bytes_is_valid_base64 (p15-2, p15-3b) ([fe4ceaf](https://github.com/Sowiedu/Edict/commit/fe4ceafaeeaeee30d9432ca98210b9a123441c5f))

## [1.40.0](https://github.com/Sowiedu/Edict/compare/v1.39.1...v1.40.0) (2026-12-26)


### Features

* **codegen:** add PREFIX_BOS_CLASS alternation prefix and static-NFA lean exec pruning ([4aa8025](https://github.com/Sowiedu/Edict/commit/4aa8025e58465f9ec014f1baed02f873c0f3529e))


### Bug Fixes

* **contracts:** sound Z3 and Tier-1 json_len(h) &gt;= 0 modeling on unmodeled handles ([111aa9d](https://github.com/Sowiedu/Edict/commit/111aa9da27897d860a49ee1be50baeaaa4533c82))

## [1.39.1](https://github.com/Sowiedu/Edict/compare/v1.39.0...v1.39.1) (2026-12-26)


### Bug Fixes

* **tests:** stabilize regex benchmark wall-clock ceilings on throttled CI runners ([d23cff4](https://github.com/Sowiedu/Edict/commit/d23cff4e2f8cee75b054ae4d2b12e91e55d2a2ab))

## [1.39.0](https://github.com/Sowiedu/Edict/compare/v1.38.0...v1.39.0) (2026-12-26)


### Features

* **diagnostics,lint:** detect swapped regexReplace args and dynamic regex patterns (p13-3) ([a2a4cec](https://github.com/Sowiedu/Edict/commit/a2a4cecafd02ddbeeea35a527d5eb6cf103faa25))


### Bug Fixes

* **contracts:** close Tier-1 SoundBuiltinSolver record postcondition and 3-var slicing gaps (p13-2) ([069eaad](https://github.com/Sowiedu/Edict/commit/069eaad54d97ee99539d2edf558e5cb4b37c5e76))


### Performance Improvements

* **regex:** 4-byte SWAR lazy dot-star fast-forward, alternation PREFIX_CLASS, and atomic greedy-class run-skip ([1cea792](https://github.com/Sowiedu/Edict/commit/1cea7923f311598690444a9c8e6b0640dfca8528))

## [1.38.0](https://github.com/Sowiedu/Edict/compare/v1.37.0...v1.38.0) (2026-12-26)


### Features

* **contracts,bootstrap:** expose contract_skipped_unmodeled_callsite_arg in verdict/coverage and rebuild Stage 2 compiler (314,991 B fixed point) ([2b4aff0](https://github.com/Sowiedu/Edict/commit/2b4aff044fd54245257095bf1188fb0b1b796217))


### Bug Fixes

* **contracts:** gate inlined callee postconditions on over-approx and fix unmodeled callsite arg diagnostics ([5b4d3b2](https://github.com/Sowiedu/Edict/commit/5b4d3b29f46d53a8ca12bf46bca675cb4a9258b2))


### Performance Improvements

* **regex:** skip leading word-boundary assertions in prefix analysis and add branchless CI/class SWAR ([fca6b4b](https://github.com/Sowiedu/Edict/commit/fca6b4b0dfa17e337818d88ec82f4fcec0785e8a))

## [1.37.0](https://github.com/Sowiedu/Edict/compare/v1.36.0...v1.37.0) (2026-12-26)


### Features

* **contracts,multi-module:** wire provenSafeNodes in compileMultiModule and add callee sort/postcondition & partial-and analysis ([a500075](https://github.com/Sowiedu/Edict/commit/a500075e8ffde5b580f50d46ae5ab3bbae38dcd9))
* **contracts:** callee postconditions in termination, &gt;=10x termination speedup, and sound partial and/or guards ([122f257](https://github.com/Sowiedu/Edict/commit/122f25779467fdfbdfcfc9a1f59506bea09492e9))


### Performance Improvements

* **regex:** non-ASCII UTF-8 literal prefixes, i64 save copy, and exact OP_ANY fast-forward ([97b95ba](https://github.com/Sowiedu/Edict/commit/97b95ba12bfde3f95ed191648c06503b11d0464a))

## [1.36.0](https://github.com/Sowiedu/Edict/compare/v1.35.0...v1.36.0) (2026-12-26)


### Features

* **contracts,codegen:** multi-byte Bytes bounds proofs, unchecked Stage 0 inlining, WAT load/store mnemonics, and Stage 2 provenSafeNodes prep ([fde5da6](https://github.com/Sowiedu/Edict/commit/fde5da6864df8d20a2830f7538ef5446ae5bec00))
* **self-hosted,codegen:** wire Stage 2 __provenSafe bounds erasure and route compile() through Stage 2 ([7fd8d37](https://github.com/Sowiedu/Edict/commit/7fd8d37829f97a36b0a8eac470b8bd5c1f0e4d1e))


### Bug Fixes

* **contracts:** preserve recursive callee postconditions and add sound Tier-1 UNSAT slicing ([52d4e5d](https://github.com/Sowiedu/Edict/commit/52d4e5d977dece336c724d0fb76d7ae341643a97))


### Performance Improvements

* **contracts:** skip Union-Find slicing on flat purely-linear conjunctions and relax CI coverage timing margin ([219b1dd](https://github.com/Sowiedu/Edict/commit/219b1dd6a5bd15082c1fc2facf462c28a4d086f7))
* **regex:** compact 4B NFA bytecode, dead pattern pruning & SWAR prefix skip ([b0f3988](https://github.com/Sowiedu/Edict/commit/b0f39882fa3eb7855856dbe630e811e05baaecfa))

## [1.35.0](https://github.com/Sowiedu/Edict/compare/v1.34.0...v1.35.0) (2026-12-26)


### Features

* **bytes,compact:** add 9 pure-WASM binary integer readers and compact ArrayType et key ([f0fbf7f](https://github.com/Sowiedu/Edict/commit/f0fbf7f4c108e649c169155512600cea247801f3))
* **codegen,self-hosted:** wire compile-time static regex NFAs, Bytes bounds erasure, and Round 9 Stage 2 parity ([0f5b185](https://github.com/Sowiedu/Edict/commit/0f5b18524ee1537d950ad907f5146bcd80e5cfb7))
* **contracts:** add Bytes SMT modeling, termination measures, and static bytes_byte_at bounds proofs ([d1dba43](https://github.com/Sowiedu/Edict/commit/d1dba433193ba5382a3b9e4bacacc68b90252ae3))
* **regex:** immutable static NFA blobs, *_nfa wrappers, and __regex_precompile_static ([1687faf](https://github.com/Sowiedu/Edict/commit/1687faf0035fe31cb65dcc92713dbee5a3b6b57c))

## [1.34.0](https://github.com/Sowiedu/Edict/compare/v1.33.0...v1.34.0) (2026-12-25)


### Features

* **bridge,ast,compact,multi-module:** JSPI AsyncBridge __inFlight guard and AST/compact/multi-module polish ([d1c8ff0](https://github.com/Sowiedu/Edict/commit/d1c8ff0bd9a0a8639cce9ac92383d489de148997))
* **stage2:** full Void & Bytes self-hosted parity and remove Stage 0 fallback ([208fe0b](https://github.com/Sowiedu/Edict/commit/208fe0b6e84bdd8ad899f1325bd3a53fa578fe2b))
* **stage2:** wire Round 8 Bytes stdlib, binary crypto, Void/Bytes parity, and inline UTF-8 regex into Stage 2 ([7dfc8c3](https://github.com/Sowiedu/Edict/commit/7dfc8c3e5a2573e8673edca5c546f2ffea62abea))
* **stdlib:** add zero-import pure-WASM Bytes stdlib and binary crypto builtins (p8-4) ([064f09b](https://github.com/Sowiedu/Edict/commit/064f09b0a536d61b24239102567bfc1ba1ed297e))


### Performance Improvements

* **regex:** zero-alloc inline UTF-8 PikeVM and position-independent NFA ([4ae1627](https://github.com/Sowiedu/Edict/commit/4ae1627e424e3af77822900588cb6117628c8efd))

## [1.33.0](https://github.com/Sowiedu/Edict/compare/v1.32.0...v1.33.0) (2026-12-25)


### Features

* **codegen:** upgrade TS bridge with WebAssembly.Module cache, Void/Bytes/paramNames, runtime dedup, and JSPI async host imports ([245aa63](https://github.com/Sowiedu/Edict/commit/245aa63f397e4801a2651bc638e91a7c6f10aad2))
* **compiler:** preserve typed external host imports and add Void, Bytes, and FunctionType.paramNames ([8e7b70a](https://github.com/Sowiedu/Edict/commit/8e7b70af3de48026c14ec5507cf024b5019e6170))
* **stage2,bytes:** wire multi-callee helper dedup into Stage 2 and register pure-WASM Bytes primitives ([0fb7142](https://github.com/Sowiedu/Edict/commit/0fb71425b27bc24bfb4717c6573340154b13d5ea))
* **wasm-regex:** deduplicate regex helpers, add ASCII/prefix fast-paths, and add multi-match/offset builtins ([e0656c7](https://github.com/Sowiedu/Edict/commit/e0656c7b037d9c670c5f0709bd941ea8d7eccfed))

## [1.32.0](https://github.com/Sowiedu/Edict/compare/v1.31.0...v1.32.0) (2026-12-25)


### Features

* **codegen,checker:** typed host effect adapters in TS bridge and Stage 2 match constructor soundness ([2f012b3](https://github.com/Sowiedu/Edict/commit/2f012b33ab0c3e6d1faaca11444a57ddbdcb6666))
* **codegen:** add pure-WASM hmac_hex_key and optional ISO-8601 seconds (p6-2, p6-3) ([49630de](https://github.com/Sowiedu/Edict/commit/49630dedc75185c50d9ebda700500dae4802952e))
* **codegen:** zero-import pure-WASM PikeVM regex builtins and regexCaptures ([1ea2f1b](https://github.com/Sowiedu/Edict/commit/1ea2f1b502774885e0a42796329ab82fdc05cb28))
* **stage2,resolver:** wire Round 6 pure-WASM regex/crypto builtins into Stage 2 and resolve local import types ([df9f83a](https://github.com/Sowiedu/Edict/commit/df9f83a23b8c16bbf11e909ddaab7ec261bdb95f))


### Bug Fixes

* **checker,contracts:** enforce match constructor soundness, model array/record/helper contracts, and decompose termination guards ([718ceb7](https://github.com/Sowiedu/Edict/commit/718ceb70b45f63d3fbbdeccc1e1aee20e66a5f11))

## [1.31.0](https://github.com/Sowiedu/Edict/compare/v1.30.0...v1.31.0) (2026-12-25)


### Features

* **codegen:** add pure-WASM structured JSON DOM builders and node serializer (p5-7) ([7d15f5e](https://github.com/Sowiedu/Edict/commit/7d15f5efb5d85ac1218eabebca54f9b15836c2f3))
* **codegen:** add zero-import WASM datetime_parse_iso, string_split, uri_encode, sha256, md5, hmac ([57ce55e](https://github.com/Sowiedu/Edict/commit/57ce55e3e46959d691cb48142e73d9733c1b1046))
* **contracts:** add Tier-1 nonlinear/separable UNSAT passes and Array&lt;Record&gt; contract coverage (p5-4, p5-5) ([2aabe2c](https://github.com/Sowiedu/Edict/commit/2aabe2cf8141c77c21f649444b404b19407b8fbd))
* **stage2,json,crypto:** wire Round 5 zero-import WASM builtins and JSON DOM builders into Stage 2 ([1cfd446](https://github.com/Sowiedu/Edict/commit/1cfd4467a48ae4fe4137c9d91f5c6a566c236a18))


### Bug Fixes

* **compact,stage2,multi-module:** prototype-safe compactAst, Stage 2 Float match & malformed guard, __string_cmp tree-shake, shared types (p5-1, p5-2, p5-6) ([9117acc](https://github.com/Sowiedu/Edict/commit/9117acc184ac8fea67b3b6757442f5d22cca9abd))

## [1.30.0](https://github.com/Sowiedu/Edict/compare/v1.29.0...v1.30.0) (2026-12-25)


### Features

* **codegen,builtins:** add zero-import WASM string-to-number parsing and 64-bit float math builtins (p4-3) ([98e1766](https://github.com/Sowiedu/Edict/commit/98e1766a155f8be3dd5dd95e0600d924bbc92ba9))
* **codegen:** convert all 15 JSON builtins to zero-import pure-WASM generators (p4-2) ([ff6cbf8](https://github.com/Sowiedu/Edict/commit/ff6cbf864b3099baa9232537df91d61b5d4b1dfb))
* **contracts:** assume record invariants, translate numeric/rounding builtins, and upgrade Tier-1 SMT (p4-4, p4-5) ([19194cc](https://github.com/Sowiedu/Edict/commit/19194cc0416e64578e556da124fce16a748dcfb7))
* **multi-module,bridge,checker:** module-private scoping, embedded WASM bridge, and bidirectional Float coercion (p4-1, p4-6, p4-7) ([154c391](https://github.com/Sowiedu/Edict/commit/154c391dd34977b55a5d310c18d0318d3c061d0c))
* **stage2,checker:** wire Round 4 WASM JSON & parsing builtins into Stage 2 and unpack Option/Result match bindings ([5c7a0c9](https://github.com/Sowiedu/Edict/commit/5c7a0c9bc4b31393e9201a69664de99e41e74939))


### Bug Fixes

* **codegen:** lexicographical String &lt;, &lt;=, &gt;, &gt;= in Stage 0 & Stage 2 and TsBridgeOptions.interfaceName alias ([98828f8](https://github.com/Sowiedu/Edict/commit/98828f8447c5aac3e0d47412aa810faf60ef7ecb))
* **codegen:** support typed i64/f64 payloads in Option and Result match bindings ([fbc0d53](https://github.com/Sowiedu/Edict/commit/fbc0d5393f538e7234be10bbe92ffaa794479cbb))
* **contracts:** support result.&lt;field&gt; in record-returning function postconditions (p4-9) ([b98a2f9](https://github.com/Sowiedu/Edict/commit/b98a2f9a72befcd33085bf5c9b948a855363de15))

## [1.29.0](https://github.com/Sowiedu/Edict/compare/v1.28.0...v1.29.0) (2026-12-25)


### Features

* **codegen,builtins:** move Round 3 pure builtins to zero-import WASM-native generators (p3-5, p3-8 b/c/d) ([47b2ad0](https://github.com/Sowiedu/Edict/commit/47b2ad0ad2ccc1ba423fa684ea7d4f910db3e0c4))
* **codegen,ir,bridge:** add zero-import 64-bit scalar arrays and fix Int64 record/tuple/enum codegen (p3-3, p3-4) ([88c3ac5](https://github.com/Sowiedu/Edict/commit/88c3ac59a0f96fa0ba3c469bcbcc7f46792d6243))
* **stage2,codegen,multi-module:** wire Round 3 WASM builtins, fix encoder stack overflow, export compileMultiModule ([cd7d33d](https://github.com/Sowiedu/Edict/commit/cd7d33db17341df56358c3a2e40586ddbc467a97))


### Bug Fixes

* **contracts:** typed record fields, mixed (Int,String) coverage, and Tier-1 SMT upgrades (p3-2, p3-6, p3-7) ([7e4483f](https://github.com/Sowiedu/Edict/commit/7e4483f373d6cc8c5b1b7be447b1fc0a28c43938))
* **stage2,multi-module:** float coercion, 64-bit arrays, array_get type prop, and pure linking (p3-1, p3-3, p3-4, p3-8a) ([0318a2b](https://github.com/Sowiedu/Edict/commit/0318a2bc42b526b548fe7851468dad12c15583af))


### Performance Improvements

* **hooks:** use fast vitest list in update-doc-stats.sh and scope example regex ([f2dc93a](https://github.com/Sowiedu/Edict/commit/f2dc93abf5407361467b43d8188ed90429c0eb02)), refs [#262](https://github.com/Sowiedu/Edict/issues/262)

## [1.28.0](https://github.com/Sowiedu/Edict/compare/v1.27.0...v1.28.0) (2026-12-25)


### Features

* **bootstrap,api:** emit __abi_hash in Stage 2, wire public exports, and sync docs/server.json ([212fe6f](https://github.com/Sowiedu/Edict/commit/212fe6fa0d7833ae18657c695658e7e8b0c25dcb))
* **bootstrap,codegen:** synchronous Tier-1 SMT verification in checkAndCompileWithSelfHosted and WASM-native array_sortBy ([ad686d2](https://github.com/Sowiedu/Edict/commit/ad686d2d41ede3b723e9bfa7b8da3189ae6e2dbe))
* **bootstrap,codegen:** verify Stage 2 contracts via Tier 1 SMT and add WASM-native array_sortBy ([c18f04a](https://github.com/Sowiedu/Edict/commit/c18f04a6301a9a523fffc4839428c1b4a1525a3f))
* **bootstrap,deploy:** wire 16 Round 2 WASM-native builtins into Stage 2 and add datetime_format_tz scaffold ([2a24024](https://github.com/Sowiedu/Edict/commit/2a240244b6188552a3b4c9fd30d2d340d7684073))
* **bridge,compact,checker,datetime:** oxlint-clean fast TS bridge with loadBridgeSync, compact bare keys, Float literal coercion, and datetime_format_tz ([7e75334](https://github.com/Sowiedu/Edict/commit/7e7533482e60f03f8d187e7e7afd015c0f8ca067))
* **builtins:** add financial/time-series aggregation builtins, fix BUG-2/3/7, and housekeeping cleanups ([381e44d](https://github.com/Sowiedu/Edict/commit/381e44d844a834c9b2cdc1fe768462bc8a5ed975))
* **builtins:** add financial/time-series aggregation builtins, fix json/jsdoc/scaffold bugs, and clean up docs/tests ([bb53a9a](https://github.com/Sowiedu/Edict/commit/bb53a9a303d8328ff5e8f6d81f8dae3960907398))
* **codegen,builtins:** move 13 string/math builtins to WASM-native and add string_contains_ci + string_glob_match ([0a54073](https://github.com/Sowiedu/Edict/commit/0a54073a3443f4ddc53dc963bf92c3000f540297))
* **codegen,compact,patch,mcp:** add ABI drift guard, edict_emit_bridge, compactAst, and upsert/delete_def patches ([8d807a2](https://github.com/Sowiedu/Edict/commit/8d807a2678581d5ddbee89911bc8395c169f9b5c))
* **codegen,compact,patch,mcp:** add ABI manifest + __abi_hash drift guard, edict_emit_bridge, compactAst, upsert_def, and codegen cleanup ([f9aed81](https://github.com/Sowiedu/Edict/commit/f9aed8159e8c5e3bc4b5013212b0c48784af31ce))
* **codegen:** add 15 WASM-native string & math builtins (p2-4, p2-8 [#2](https://github.com/Sowiedu/Edict/issues/2)) ([40ff7e2](https://github.com/Sowiedu/Edict/commit/40ff7e21f684cbec587d552f9bdcd255b8f6e50b))
* **contracts:** model Int64 params, Array&lt;T&gt; length, and abstract let-bound scalars with modular postconditions ([723ffc0](https://github.com/Sowiedu/Edict/commit/723ffc0f3dbc2a6c5c3019b1434b8cd6ae294720))
* **p2-6..p2-8:** oxlint-clean fast TS bridge, compact bare-child keys, Float literal coercion, datetime_format_tz ([e9fc6fa](https://github.com/Sowiedu/Edict/commit/e9fc6fa4c8a315edf635e30c54263bdb9ab2a8db))


### Bug Fixes

* **contracts,browser,replay:** fix Z3 worker false-proof cache bug, unsound browser solver, browser builtins, replay serialization, and deduplicate contract/SHA-256 helpers ([3c05daf](https://github.com/Sowiedu/Edict/commit/3c05daf2563fa6af004387e137c28169972c8f3b))
* **contracts,browser,replay:** fix Z3 worker soundness, callsite non-bool, browser coverage/builtins, replay, and contract cleanups ([9eabf47](https://github.com/Sowiedu/Edict/commit/9eabf472629e69f2f918c6949b8150645cd1ebfb))
* **contracts:** model Int64, Array length, and abstract unmodeled let-scalars in Z3/SMT (p2-1..p2-3) ([1b89bb0](https://github.com/Sowiedu/Edict/commit/1b89bb0c4496bae7c27d1e79a07be9d9c3637e0e))

## [1.27.0](https://github.com/Sowiedu/Edict/compare/v1.26.0...v1.27.0) (2026-12-25)


### Features

* **bootstrap:** fail closed on Stage 2 contracts, add clean ABI, multi-export, __alloc, and WASM strings ([ea74875](https://github.com/Sowiedu/Edict/commit/ea7487580b683b3a44e64fdda55c5f4989ea4a33))
* **bootstrap:** Stage 2 fail-closed contract soundness, clean ABI trampolines, multi-export, and WASM-native strings ([4325ff8](https://github.com/Sowiedu/Edict/commit/4325ff8554ba5cbf1470b6a45e5465c9fd7de344))
* **codegen,compact:** add zero-dep TS bridge generator and deterministic auto-IDs ([ef984a5](https://github.com/Sowiedu/Edict/commit/ef984a537081a2a09fd61f6310854b86bbe44205))
* **codegen,compact:** add zero-dependency TS bridge generator and compact AST auto-ID assignment ([d60c32e](https://github.com/Sowiedu/Edict/commit/d60c32ed4774fc1b91e0899a4371607e3b432902))
* **codegen:** add proof-guided bounds-check elimination for array_get ([3de28aa](https://github.com/Sowiedu/Edict/commit/3de28aa04f1cfe674351cd6d63f8700f52f61b9b))
* **codegen:** add WASM-native substring, intToString, and string_charCodeAt generators ([0283df6](https://github.com/Sowiedu/Edict/commit/0283df61e4b5f5db9a923990409506ade119f597))
* **codegen:** add WASM-native substring, intToString, and string_charCodeAt generators ([abac1b9](https://github.com/Sowiedu/Edict/commit/abac1b9161ee32cb580af126be1a4823a126e5a5))
* **codegen:** clean __env-free WASM export ABI, multi-export, and __alloc export ([941fcc9](https://github.com/Sowiedu/Edict/commit/941fcc9f07b4ca67befe529c9237cfa82fc88d7c))
* **codegen:** clean WASM export ABI, multi-function exports, and __alloc export ([33f8cf2](https://github.com/Sowiedu/Edict/commit/33f8cf29d874e27cba8c37df43e4d6eabb14e873))
* **codegen:** wire WASM-native string builtins and tree-shake unused host imports ([c7fb3fd](https://github.com/Sowiedu/Edict/commit/c7fb3fdf3121f2f9636da0f57ec5a2e3bbfd8fe0))
* **contracts,codegen:** add automatic proof-guided array bounds-check and div-zero erasure ([a8a025f](https://github.com/Sowiedu/Edict/commit/a8a025fb1068bee7bb56afc41198c7187e2af390))
* **contracts,lint:** add automatic termination proofs, record invariants, vacuous-contract lint, and fix approval-gates example ([00c7475](https://github.com/Sowiedu/Edict/commit/00c747527ff06954f62265323d76b8fc45d47792))
* **contracts,lint:** add static termination proofs, record invariants, vacuous-contract lint, and fix approval-gates example ([135a6f3](https://github.com/Sowiedu/Edict/commit/135a6f38963e0b2064d3f8e468977cd1d96bc84b))
* **contracts:** add cryptographic VerificationVerdict trust certificate ([3e7f6b4](https://github.com/Sowiedu/Edict/commit/3e7f6b4c192fe79d45ce33e2bfacbf335f50d312))
* **contracts:** add tamper-evident verification verdict and trust certificate ([866760d](https://github.com/Sowiedu/Edict/commit/866760d1b2986f3b38664b4d5c33ff804f73da68))
* **pipeline:** wire verification verdict, termination proofs, record invariants, bounds-check erasure, and Stage 2 compact ASTs ([23c32e7](https://github.com/Sowiedu/Edict/commit/23c32e71aed2341eca486a66dbdcd2efc3a2a47a))


### Bug Fixes

* **contracts,lint:** fix negative contract coverage, add partial param Z3 modeling, and gate missing_contract lint ([fa6207e](https://github.com/Sowiedu/Edict/commit/fa6207e09869bd13e02b8d78d54110f54d797286))
* **contracts,lint:** fix negative contract coverage, add partial Z3/enum/string-len modeling, and silence unverifiable missing_contract lint ([fe1d49f](https://github.com/Sowiedu/Edict/commit/fe1d49f5719a047344c2f94b9e480afe0ece139c))

## [1.26.0](https://github.com/Sowiedu/Edict/compare/v1.25.0...v1.26.0) (2026-12-25)


### Features

* **bootstrap:** add full static checking to self-hosted compiler (37/37 parity) ([d12d695](https://github.com/Sowiedu/Edict/commit/d12d6951523ae2654d67c8ff3e1f00be009ab4c0))
* **bootstrap:** optimize v3 self-hosted checker, add COW TCO reuse, and close codegen parity gaps ([5649e7d](https://github.com/Sowiedu/Edict/commit/5649e7d73b6b6c1bfc89dbe958abb0c8f9a2a75e))
* **codegen:** make self-hosted Stage 2 WASM the default compiler backend ([c1b2e25](https://github.com/Sowiedu/Edict/commit/c1b2e25a0ccee437eff1f17931f4f5ba13fd9a0a))


### Bug Fixes

* **ir:** fix 32-bit mul folding, trap preservation, and add differential fuzzing ([9c72d5f](https://github.com/Sowiedu/Edict/commit/9c72d5fb564d7fad131b16df208c94e2afa5c5dc))


### Performance Improvements

* **codegen:** compile array and string builtins to WASM with COW reuse ([a4dd072](https://github.com/Sowiedu/Edict/commit/a4dd0722c2a36bfac17f0ec5066a82d7276e1d0c))
* **contracts:** add sound Tier 1 SMT solver and persistent warm Z3 worker ([7f689f1](https://github.com/Sowiedu/Edict/commit/7f689f1988c000999bb459a2be92bd932ace5b6d))
* **incremental:** cache checked modules for sub-millisecond single-function edits ([81cf134](https://github.com/Sowiedu/Edict/commit/81cf13455a03053c99f24df2fa79ba3a6d82e943))
* **runtime:** add Baker-rerooting maps, cached static string reads, fused json_field_str, and inline bitwise ops ([381bfa8](https://github.com/Sowiedu/Edict/commit/381bfa8d0dd037f281273d9e583bd86e8a741443))

## [1.25.0](https://github.com/Sowiedu/Edict/compare/v1.24.1...v1.25.0) (2026-12-25)


### Features

* **bootstrap:** v2 optimizing self-hosted compiler with 40/40 example parity ([3af0d23](https://github.com/Sowiedu/Edict/commit/3af0d23f3fcbd4c5645fd445e7233de20d2eaf17))


### Performance Improvements

* **runtime:** 32-way persistent HAMT maps, cached memory views, and geometric memory.grow ([1212e64](https://github.com/Sowiedu/Edict/commit/1212e6414efa263b2383f2cb4e56835a57eaab74))

## [1.24.1](https://github.com/Sowiedu/Edict/compare/v1.24.0...v1.24.1) (2026-12-25)


### Bug Fixes

* **pkg:** normalize bin path and repository url in package.json ([993ccd4](https://github.com/Sowiedu/Edict/commit/993ccd4a6dc82192b73b544fbc63e6f4cae4422e))

## [1.24.0](https://github.com/Sowiedu/Edict/compare/v1.23.3...v1.24.0) (2026-12-25)


### Features

* **bootstrap:** add self-hosted Edict compiler with fixed-point verification ([94a9db0](https://github.com/Sowiedu/Edict/commit/94a9db0c375d42a8d869d53fa0eeb0c1f062f7e9))
* **builtins:** add structured json, map, bytes, bitwise, and char builtins ([a1a84c6](https://github.com/Sowiedu/Edict/commit/a1a84c6287a03be20608c41e98c0a32c473af232))
* **codegen:** add dynamic memory growth, self-TCO, and string value equality ([2a0f20c](https://github.com/Sowiedu/Edict/commit/2a0f20c8759eebfc934222ec1f5d66d165f2872f))

## [1.23.3](https://github.com/Sowiedu/Edict/compare/v1.23.2...v1.23.3) (2026-12-16)


### ⚠ Requirements

* Node.js 22.12 or newer is now required. Node.js 20 reached end of life in April 2026 ([609e051](https://github.com/Sowiedu/Edict/commit/609e051))

### Bug Fixes

* **deps:** update @modelcontextprotocol/sdk, zod, and the MCP server's HTTP dependencies past published security advisories ([78078f8](https://github.com/Sowiedu/Edict/commit/78078f8))
* **deps:** move Docker image to Node 24.24.0 for the 9 Dec 2026 security release ([05375f0](https://github.com/Sowiedu/Edict/commit/05375f0e0f116add3826c97947216978d7051d6b))
* **deps:** move Docker image to patched Node for CVE-2026-111497 ([cace202](https://github.com/Sowiedu/Edict/commit/cace202067923384926d9acfa757897cb3106307))
* **mcp:** restore lost tool descriptions and keep server.json in sync ([c178bd5](https://github.com/Sowiedu/Edict/commit/c178bd5f8b62dbe6bd57f6c4ab334b09dab55372))
* **scripts:** make update-doc-stats read the vitest JSON report ([7eb206d](https://github.com/Sowiedu/Edict/commit/7eb206d086c08e8f6de94152942c78f2b21d099d))

## [1.23.2](https://github.com/Sowiedu/Edict/compare/v1.23.1...v1.23.2) (2026-04-15)


### Bug Fixes

* add quickjs-emscripten to devDependencies for CI typecheck ([afc41ee](https://github.com/Sowiedu/Edict/commit/afc41eec32698957e5da4336dffff52f3ea3c312))
* add quickjs-emscripten to devDependencies for CI typecheck ([17069e2](https://github.com/Sowiedu/Edict/commit/17069e29fb0a1591e69c1b0908c5028bbf306bbd))

## [1.23.1](https://github.com/Sowiedu/Edict/compare/v1.23.0...v1.23.1) (2026-03-29)


### Bug Fixes

* sync server.json version to match package.json (1.22.1 → 1.23.0) ([a33796c](https://github.com/Sowiedu/Edict/commit/a33796ca36d1bb7f1f8df31a4bc572ad3854a14e))

## [1.23.0](https://github.com/Sowiedu/Edict/compare/v1.22.1...v1.23.0) (2026-03-20)


### Features

* **errors:** add edict_explain hint to missing_field responses ([2b94f7c](https://github.com/Sowiedu/Edict/commit/2b94f7cd51a0b933598ed3df90dc424d9ed6fc11))
* polymorphic containers — type_var unification for Array&lt;T&gt;, Option&lt;T&gt;, Result&lt;T,E&gt; ([c813f0e](https://github.com/Sowiedu/Edict/commit/c813f0eccbdbbf8dd3bee03c67ac8299358de2f4))

## [1.22.1](https://github.com/Sowiedu/Edict/compare/v1.22.0...v1.22.1) (2026-03-20)


### Bug Fixes

* guard compileAndRun tests with skipIf and fix CI build order ([c236fb6](https://github.com/Sowiedu/Edict/commit/c236fb6f752342d42cd4af5b28591d9416230ecf))

## [1.22.0](https://github.com/Sowiedu/Edict/compare/v1.21.0...v1.22.0) (2026-03-19)


### Features

* **contracts:** add pure-JS QF-LIA solver for self-hosting ([#206](https://github.com/Sowiedu/Edict/issues/206)) ([0bb539f](https://github.com/Sowiedu/Edict/commit/0bb539fe1b12bce7f5e6d19c228b3f38387e140b))
* **contracts:** extract SolverContext interface from Z3 coupling ([#205](https://github.com/Sowiedu/Edict/issues/205)) ([ebd6d4b](https://github.com/Sowiedu/Edict/commit/ebd6d4b9d85b0639e33cddbe896731bfe4fd3970))
* **mcp:** add Smithery sandbox support for registry listing ([4b903fa](https://github.com/Sowiedu/Edict/commit/4b903fa6c07c45231f21d2213a0483aba2fd5ec6))
* pure-JS WASM interpreter for QuickJS self-hosted execution ([#81](https://github.com/Sowiedu/Edict/issues/81)) ([8a5ebb8](https://github.com/Sowiedu/Edict/commit/8a5ebb8fc1eac8a16f3b6805d0bcb064fdb407cd))
* **quickjs:** integrate built-in QF-LIA solver into QuickJS bundle ([#208](https://github.com/Sowiedu/Edict/issues/208)) ([5c6df0f](https://github.com/Sowiedu/Edict/commit/5c6df0f401ffce40dd59aa361d1ca77a4b858f3b))

## [1.21.0](https://github.com/Sowiedu/Edict/compare/v1.20.0...v1.21.0) (2026-03-18)


### Features

* batch Priority 1 quick wins ([#186](https://github.com/Sowiedu/Edict/issues/186), [#187](https://github.com/Sowiedu/Edict/issues/187), [#188](https://github.com/Sowiedu/Edict/issues/188), [#189](https://github.com/Sowiedu/Edict/issues/189)) ([623b6d2](https://github.com/Sowiedu/Edict/commit/623b6d2debf42d03a4b80ebfa9193009bbe1c7b2))
* **compact:** default returnType to Int and arm pattern to wildcard ([91616a8](https://github.com/Sowiedu/Edict/commit/91616a8563c1f3c8098d9be74334689a937cb5bf))
* **errors:** add proper StructuredError variants for deploy errors ([#193](https://github.com/Sowiedu/Edict/issues/193)) ([526a002](https://github.com/Sowiedu/Edict/commit/526a002a7c7067a7ac492328d4d01092d8756582))
* **quickjs:** add bundleSource option for fs-free environments ([c056b4d](https://github.com/Sowiedu/Edict/commit/c056b4d35d8f07427ab88156a5c53bad1df00721))
* **quickjs:** add EdictQuickJS self-hosting PoC with integration tests ([#156](https://github.com/Sowiedu/Edict/issues/156)) ([75c4443](https://github.com/Sowiedu/Edict/commit/75c44431574c6d0e009c5848d5332256e18cdd99))
* **quickjs:** package EdictQuickJS as distributable sub-export ([#200](https://github.com/Sowiedu/Edict/issues/200)) ([51aecad](https://github.com/Sowiedu/Edict/commit/51aecad200b5b2fea506167fb8f124a7391614f4))
* replace binaryen with pure-JS WASM binary encoder ([#198](https://github.com/Sowiedu/Edict/issues/198)) ([132f331](https://github.com/Sowiedu/Edict/commit/132f3310ab5a485a22e464458e901da031b5f629))


### Bug Fixes

* remove as-any casts in codegen, contracts — fix Int64 match dead code ([d1e2a1b](https://github.com/Sowiedu/Edict/commit/d1e2a1bed4efcabbed9d4c6c6196cf4e4d400d8b))
* **test:** add missing returnType to if-without-else pipeline test ([c341c51](https://github.com/Sowiedu/Edict/commit/c341c517d499ce8a9083f17194b19c5f790e776a))

## [1.20.0](https://github.com/Sowiedu/Edict/compare/v1.19.0...v1.20.0) (2026-03-16)


### Features

* add edict_invoke MCP tool for remote WASM service invocation ([#158](https://github.com/Sowiedu/Edict/issues/158)) ([b5475f7](https://github.com/Sowiedu/Edict/commit/b5475f7ca38841130c9df905837469aa36927394))
* add Miniflare integration test for edge deployment pipeline ([#160](https://github.com/Sowiedu/Edict/issues/160)) ([d76410a](https://github.com/Sowiedu/Edict/commit/d76410a9bee1446bcd704b4e6d2fcdefb1bbf99e))
* **codegen:** add DenoHostAdapter for Deno Deploy edge runtime ([#159](https://github.com/Sowiedu/Edict/issues/159)) ([d254079](https://github.com/Sowiedu/Edict/commit/d2540797d85ad96c0f60afcbff3c19480b617ad4))
* **deploy:** wire up Cloudflare Workers API deployment ([a7b0fef](https://github.com/Sowiedu/Edict/commit/a7b0fef2b46dd9f96edaaf5833d8b239c9e9af7e)), closes [#165](https://github.com/Sowiedu/Edict/issues/165)
* **mcp:** agent bootstrap guide for MCP-first onboarding ([#179](https://github.com/Sowiedu/Edict/issues/179)) ([b493a14](https://github.com/Sowiedu/Edict/commit/b493a145f9726e935913ff1503bc62e8dd546370)), closes [#178](https://github.com/Sowiedu/Edict/issues/178)
* **skills:** add SkillMemory adapter with keyword search and execution ([#157](https://github.com/Sowiedu/Edict/issues/157)) ([8e8d554](https://github.com/Sowiedu/Edict/commit/8e8d5545d2bec626912508f42a4f0772f2fcec01))


### Bug Fixes

* **tests:** increase skill-lifecycle per-test timeout to 30s ([888b9cf](https://github.com/Sowiedu/Edict/commit/888b9cffabfcb2c11115a149971017092ac4fb60))

## [1.19.0](https://github.com/Sowiedu/Edict/compare/v1.18.0...v1.19.0) (2026-03-14)


### Features

* **mcp:** bundle schema snippet with edict_examples response ([#175](https://github.com/Sowiedu/Edict/issues/175)) ([0bf02d8](https://github.com/Sowiedu/Edict/commit/0bf02d8476d090c11a90ef91d92842a1ce39baf4))

## [1.18.0](https://github.com/Sowiedu/Edict/compare/v1.17.0...v1.18.0) (2026-03-14)


### Features

* **compact:** auto-inject default empty arrays for variant and fn nodes ([#176](https://github.com/Sowiedu/Edict/issues/176)) ([5503c9f](https://github.com/Sowiedu/Edict/commit/5503c9f5f07ea5ddccaaa9e661b4da00dcb97edb))
* **schema:** add kind enum constraints to discriminated union definitions ([#177](https://github.com/Sowiedu/Edict/issues/177)) ([1daf28d](https://github.com/Sowiedu/Edict/commit/1daf28def519daa59624f2254b948d12fb3ea55f))

## [1.17.0](https://github.com/Sowiedu/Edict/compare/v1.16.1...v1.17.0) (2026-03-14)


### Features

* **codegen:** complete IR pipeline switchover ([#162](https://github.com/Sowiedu/Edict/issues/162)) ([54eade3](https://github.com/Sowiedu/Edict/commit/54eade3b3df891c1e48ffad19d647b778ad992b1))

## [1.16.1](https://github.com/Sowiedu/Edict/compare/v1.16.0...v1.16.1) (2026-03-14)


### Bug Fixes

* **coverage:** restore coverage thresholds with targeted tests and exclusions ([706ee87](https://github.com/Sowiedu/Edict/commit/706ee87392a2523d39ef75673896169dd3c11687))

## [1.16.0](https://github.com/Sowiedu/Edict/compare/v1.15.0...v1.16.0) (2026-03-13)


### Features

* auto-normalize bare variants/fields and kind synonyms in expandCompact ([783f72b](https://github.com/Sowiedu/Edict/commit/783f72b54d9003b8c2fc1e6ad8d44713e66a65e9))
* IR codegen — expression and scalar compilation from IR nodes ([#155](https://github.com/Sowiedu/Edict/issues/155)) ([bf94c9b](https://github.com/Sowiedu/Edict/commit/bf94c9bdaf4083c0ffea05a1e9c4c36c4f2e315d))

## [1.15.0](https://github.com/Sowiedu/Edict/compare/v1.14.0...v1.15.0) (2026-03-13)


### Features

* QuickJS feasibility study — self-hosting check pipeline ([#134](https://github.com/Sowiedu/Edict/issues/134)) ([d7a81ab](https://github.com/Sowiedu/Edict/commit/d7a81ab0302dba98fb373fec3bdd9a7a1b5aabdf))


### Bug Fixes

* add compact AST expansion to direct API entry points ([d501539](https://github.com/Sowiedu/Edict/commit/d501539bf696d6d4b509818ceb84ab2ac4f2fdb7))
* correct VerificationCoverage field names in browser demo + update ROADMAP stats ([7baa9fb](https://github.com/Sowiedu/Edict/commit/7baa9fb9d8ef237f1a87ac3f3ee8bc62b5785f8d))

## [1.14.0](https://github.com/Sowiedu/Edict/compare/v1.13.1...v1.14.0) (2026-03-13)


### Features

* **builtins:** add toString builtin and auto-coercion for print/println ([88af7ca](https://github.com/Sowiedu/Edict/commit/88af7ca08c7b9ea6cf933ce4b669fe0fdb9716db))

## [1.13.1](https://github.com/Sowiedu/Edict/compare/v1.13.0...v1.13.1) (2026-03-13)


### Bug Fixes

* include examples/ in npm package for edict_examples tool ([e249e4d](https://github.com/Sowiedu/Edict/commit/e249e4d138ab3aa4936d70b404ac70760ebdf54f))

## [1.13.0](https://github.com/Sowiedu/Edict/compare/v1.12.0...v1.13.0) (2026-03-13)


### Features

* **mcp:** add 'agent' format to edict_schema for one-call bootstrapping ([3eabf00](https://github.com/Sowiedu/Edict/commit/3eabf007c3d82bc8bec826693aed26378c47d7f5))
* **builtins:** add toString builtin and auto-coercion for print/println — accepts Int, Float, Bool, Int64 without explicit conversion


### Bug Fixes

* **codegen:** resolve WASM 'function body type must match' regression ([2a6bf03](https://github.com/Sowiedu/Edict/commit/2a6bf03fd2f2d3259eb3d3c51f809228ae55e93f))

## [1.12.0](https://github.com/Sowiedu/Edict/compare/v1.11.0...v1.12.0) (2026-03-13)


### Features

* add edict_package and edict_invoke_skill MCP tools ([#136](https://github.com/Sowiedu/Edict/issues/136)) ([49073eb](https://github.com/Sowiedu/Edict/commit/49073ebbdfad9eaea9cfebe85448b8aac3ecccda))
* add println builtin (print with newline) ([#143](https://github.com/Sowiedu/Edict/issues/143)) ([61bf988](https://github.com/Sowiedu/Edict/commit/61bf988891dff03ebf0157727b208d1f8a85c0b6))
* CloudflareHostAdapter for Workers edge runtime ([#138](https://github.com/Sowiedu/Edict/issues/138)) ([d610f0a](https://github.com/Sowiedu/Edict/commit/d610f0a9d0a5a05f371f46b0ff4b05e603513bb4))
* crystallized intelligence lifecycle example and integration guide ([#137](https://github.com/Sowiedu/Edict/issues/137)) ([ab156e0](https://github.com/Sowiedu/Edict/commit/ab156e09c9c4cdf5ec642ca27df6c7da6fcdcd37))
* edict_deploy MCP tool — deploy pipeline ([#140](https://github.com/Sowiedu/Edict/issues/140)) ([2d07f2a](https://github.com/Sowiedu/Edict/commit/2d07f2a48872f323b611b1521ae0be72d528cb1b))
* effect polymorphism codegen, examples & docs ([#129](https://github.com/Sowiedu/Edict/issues/129)) ([606c5c1](https://github.com/Sowiedu/Edict/commit/606c5c11eab150f0fb889d4f7efa210a4775c005))
* **effects:** effect polymorphism inference and propagation ([#128](https://github.com/Sowiedu/Edict/issues/128)) ([e4e6ad1](https://github.com/Sowiedu/Edict/commit/e4e6ad12210117f5f0bf3e1518f156e151297fc9))
* implement IR lowering pass (lowerModule) ([e8f242b](https://github.com/Sowiedu/Edict/commit/e8f242b61dd507040c2de4073d83420d249f1055)), closes [#131](https://github.com/Sowiedu/Edict/issues/131)
* IR dead code elimination pass — unused let removal + unreachable code after exit() ([fb847e5](https://github.com/Sowiedu/Edict/commit/fb847e5089db34ee8c7e32747572f63907b8e79f))
* mid-level IR type definitions ([#130](https://github.com/Sowiedu/Edict/issues/130)) ([1cca706](https://github.com/Sowiedu/Edict/commit/1cca706e5bb49d149cd1400bc0d09a2e4890c2ec))
* skill package format — packageSkill() and invokeSkill() ([#135](https://github.com/Sowiedu/Edict/issues/135)) ([0678984](https://github.com/Sowiedu/Edict/commit/0678984c9fe1a490e88e232ded72ac58a5186e0d))
* Worker scaffold generator — WASM → deployable Cloudflare Worker bundle ([#139](https://github.com/Sowiedu/Edict/issues/139)) ([3626bbe](https://github.com/Sowiedu/Edict/commit/3626bbe00e4f9dcd09f0f32a8cf3d4cc96efabe1))


### Bug Fixes

* benchmark handles multi-module ASTs and skips tool_call examples ([dbe8531](https://github.com/Sowiedu/Edict/commit/dbe8531d8844109a53547703ca1863a7878488e9))
* fail fast on unrecognized CLI arguments ([#149](https://github.com/Sowiedu/Edict/issues/149)) ([61145a5](https://github.com/Sowiedu/Edict/commit/61145a57209d6e66f0865b53c6b3895a246052c4))
* make tsx dependency conditional for production workers ([#144](https://github.com/Sowiedu/Edict/issues/144)) ([a1bd567](https://github.com/Sowiedu/Edict/commit/a1bd567841dd8452990fb175bcf69fe69840fc4f))

## [1.11.0](https://github.com/Sowiedu/Edict/compare/v1.10.1...v1.11.0) (2026-03-12)


### Features

* browser-full bundle — full compilation pipeline + WASM execution ([#75](https://github.com/Sowiedu/Edict/issues/75)) ([7fe0ced](https://github.com/Sowiedu/Edict/commit/7fe0ced8466c30c0b528ebf013ccc191b5184a01))
* effect polymorphism AST schema + validation ([#127](https://github.com/Sowiedu/Edict/issues/127)) ([f4b92e7](https://github.com/Sowiedu/Edict/commit/f4b92e707189812473b24f4a00ed1687daae721e))
* honest monomorphism — unsupported_container lint warning ([#87](https://github.com/Sowiedu/Edict/issues/87) Direction A) ([ad2260a](https://github.com/Sowiedu/Edict/commit/ad2260a3254ee8481c45ecbd4d4cb50cc70ffcac))
* integrate Z3 contract verification into browser bundle ([9b7bf7d](https://github.com/Sowiedu/Edict/commit/9b7bf7d46dc99f46acc03861f4ca9f2c6dfd4a9d)), closes [#75](https://github.com/Sowiedu/Edict/issues/75)


### Bug Fixes

* close coverage gaps — exclude browser-only files, add support handler tests ([6c0209e](https://github.com/Sowiedu/Edict/commit/6c0209e4ff5701971a2be2f29981f03ae86db414))
* increase test timeouts for worker-thread tests (30s) ([8091909](https://github.com/Sowiedu/Edict/commit/809190906a26d36f5601ca6b5172e500de6afcc2))

## [1.10.1](https://github.com/Sowiedu/Edict/compare/v1.10.0...v1.10.1) (2026-03-11)


### Bug Fixes

* update MCP barrel export test expectations for support tool/resource ([74e9750](https://github.com/Sowiedu/Edict/commit/74e9750c695765d576218b17657e4db017555e12))

## [1.10.0](https://github.com/Sowiedu/Edict/compare/v1.9.2...v1.10.0) (2026-03-11)


### Features

* browser-compatible ESM bundle with builtin-meta separation ([#75](https://github.com/Sowiedu/Edict/issues/75) Phase 1) ([3c9e742](https://github.com/Sowiedu/Edict/commit/3c9e742833be2a94f5ad12391e1efb54e9435323))
* functional BrowserHostAdapter with pure-JS crypto, sync XHR, configurable env ([#120](https://github.com/Sowiedu/Edict/issues/120)) ([80dc1c8](https://github.com/Sowiedu/Edict/commit/80dc1c8482a4e02eb8dd6a7a5723d6b44de0255f))
* **mcp:** add agent-facing donation/sponsorship system ([75b7d11](https://github.com/Sowiedu/Edict/commit/75b7d11f3bfb7a3eaf99398423428abb8963efbd))


### Bug Fixes

* eliminate stale version numbers across MCP server ([5ffd957](https://github.com/Sowiedu/Edict/commit/5ffd957cb0c1c0cbd68c06843638bf310b7cb76d))

## [1.9.2](https://github.com/Sowiedu/Edict/compare/v1.9.1...v1.9.2) (2026-03-11)


### Bug Fixes

* close test coverage gaps with targeted tests and strategic exclusions ([ee0aba6](https://github.com/Sowiedu/Edict/commit/ee0aba6de1649e8ffaae1f65d0698296157bf984))
* set 45s timeout for handleReplay test (3 worker spawns on CI) ([954f77e](https://github.com/Sowiedu/Edict/commit/954f77eab3fc0bd88beb8d5b1165685446bc619e))
* validate-examples handles multi-module and compile-exempt examples ([ee97019](https://github.com/Sowiedu/Edict/commit/ee970195570c42cef6d0a353dfa1c4b5ef42002c))

## [1.9.1](https://github.com/Sowiedu/Edict/compare/v1.9.0...v1.9.1) (2026-03-11)


### Bug Fixes

* capitalize namespace to match GitHub username (Sowiedu) ([13e20ea](https://github.com/Sowiedu/Edict/commit/13e20ead28ef7be324771ed9ba97085af82deabd))
* shorten server.json description to ≤100 chars (registry limit) ([8e1e03c](https://github.com/Sowiedu/Edict/commit/8e1e03c4619b94a0bee82ee49a552d6704c67b5a))

## [1.9.0](https://github.com/Sowiedu/Edict/compare/v1.8.0...v1.9.0) (2026-03-11)


### Features

* add approval gates — compile-time approval propagation ([#70](https://github.com/Sowiedu/Edict/issues/70)) ([c578d34](https://github.com/Sowiedu/Edict/commit/c578d34657b5661949ffc6a5faa5ca0ab5eb229f))
* add confidence-typed values ([#69](https://github.com/Sowiedu/Edict/issues/69)) ([6821218](https://github.com/Sowiedu/Edict/commit/682121827df6655f94ddedcc27c1ee732cbf3265))
* add edict_explain MCP tool ([#7](https://github.com/Sowiedu/Edict/issues/7)) ([0f38862](https://github.com/Sowiedu/Edict/commit/0f388622560c6e3d6af8f5af63c59971448ec050))
* add edict_generate_tests MCP tool (test-contract bridge, [#73](https://github.com/Sowiedu/Edict/issues/73)) ([a7c57bd](https://github.com/Sowiedu/Edict/commit/a7c57bd6d9917a8a2db308014d5c34d8948de7d9))
* agent contribution infrastructure — structured issue metadata, CI feedback, auto-labeling ([#47](https://github.com/Sowiedu/Edict/issues/47)) ([107a414](https://github.com/Sowiedu/Edict/commit/107a414daa8efb93d57d93aef4caeaa1a1858ba5))
* **blame:** add blame tracking / error attribution ([#63](https://github.com/Sowiedu/Edict/issues/63)) ([eb1cad1](https://github.com/Sowiedu/Edict/commit/eb1cad1ac217f9be82ce86b7b0ebcdec3590b944))
* execution replay — deterministic snapshot ([#65](https://github.com/Sowiedu/Edict/issues/65)) ([48d3189](https://github.com/Sowiedu/Edict/commit/48d3189124dbdc9f72e728e6317c13c00ca11be9))
* first-class tool call type — ToolDef, tool_call expression, compile-time validation ([c11d7da](https://github.com/Sowiedu/Edict/commit/c11d7da645a593d744b203543385e04b2529fef1))
* host function provenance annotation ([#115](https://github.com/Sowiedu/Edict/issues/115)) ([1117f2c](https://github.com/Sowiedu/Edict/commit/1117f2c603f98707cdd40d914576a37d69d42330))
* implement capability tokens (issue [#59](https://github.com/Sowiedu/Edict/issues/59)) ([5bb6e01](https://github.com/Sowiedu/Edict/commit/5bb6e01a47a76d03c3c815cc3c23944c81a1a248))
* incremental checking — only re-verify changed definitions ([#8](https://github.com/Sowiedu/Edict/issues/8)) ([c160774](https://github.com/Sowiedu/Edict/commit/c16077461505591a8e9f53d45df091d461c221ed))
* intent declarations — structured 'what, not how' metadata ([#62](https://github.com/Sowiedu/Edict/issues/62)) ([bef6ef5](https://github.com/Sowiedu/Edict/commit/bef6ef56faf50fb749e2c9c05088a6d01f0cf1d1))
* **lint:** auto-decomposition suggestions with reach-pointer segmentation ([#67](https://github.com/Sowiedu/Edict/issues/67)) ([e55789c](https://github.com/Sowiedu/Edict/commit/e55789c9e7b4b5bb3ac54d1363acb0fc6cfa5977))
* multi-module compilation and linking ([#30](https://github.com/Sowiedu/Edict/issues/30)) ([163aed6](https://github.com/Sowiedu/Edict/commit/163aed614d14e70332a9f570e45d37dec47a367b))
* provenance / data lineage tracking ([#60](https://github.com/Sowiedu/Edict/issues/60)) ([6e37c3c](https://github.com/Sowiedu/Edict/commit/6e37c3c37e6ac95af932f5c854969d4512a28249))
* semantic assertions — pre-built Z3 postcondition catalog (issue [#66](https://github.com/Sowiedu/Edict/issues/66)) ([f8988df](https://github.com/Sowiedu/Edict/commit/f8988df340add0c857349d2c05a628fb4e84bf6e))
* versioned schema migration — auto-migrate ASTs from older schema versions ([#64](https://github.com/Sowiedu/Edict/issues/64)) ([90b70f4](https://github.com/Sowiedu/Edict/commit/90b70f484a0c702e00fd17e5e4e6f51ed9cde222))
* WASM interop v2 — shared memory for String/Array returns ([#114](https://github.com/Sowiedu/Edict/issues/114)) ([9110667](https://github.com/Sowiedu/Edict/commit/911066721fa205bef69f4a913a1c0caac76a16ca))
* WASM module interop — import external WASM functions ([#38](https://github.com/Sowiedu/Edict/issues/38)) ([42a731f](https://github.com/Sowiedu/Edict/commit/42a731f6b826021c838755c3d571388dd13c04bd))


### Bug Fixes

* rename ApprovalGate.description to .reason + update examples/README ([0ab5231](https://github.com/Sowiedu/Edict/commit/0ab52314a6fa57ebbd355dab24ef4b13ecd5ec54))

## [1.8.0](https://github.com/Sowiedu/Edict/compare/v1.7.0...v1.8.0) (2026-03-09)


### Features

* add Docker image for Edict MCP server ([#45](https://github.com/Sowiedu/Edict/issues/45)) ([44d6ba3](https://github.com/Sowiedu/Edict/commit/44d6ba30013f7ea044b9e4481ea800c7af40b145))
* arena memory management for WASM heap ([#35](https://github.com/Sowiedu/Edict/issues/35)) ([adda3f8](https://github.com/Sowiedu/Edict/commit/adda3f8e230f9b8f91640b357a4aa7efbcc2abf4))
* **benchmarks:** add benchmark suite for pipeline performance (closes [#48](https://github.com/Sowiedu/Edict/issues/48)) ([f7c4ce3](https://github.com/Sowiedu/Edict/commit/f7c4ce309c9d70872307609883d9e1dd3eca2b70))
* composable program fragments (issue [#72](https://github.com/Sowiedu/Edict/issues/72)) ([c24e523](https://github.com/Sowiedu/Edict/commit/c24e5238af0feda88d043019484567d599f5ce0b))
* contract verification coverage metrics — 55-contract corpus + measurement script (closes [#52](https://github.com/Sowiedu/Edict/issues/52)) ([fc6338a](https://github.com/Sowiedu/Edict/commit/fc6338ac7e416616284eb815d03b4602b31b95fa))
* edict_debug MCP tool — execution tracing and crash diagnostics ([#41](https://github.com/Sowiedu/Edict/issues/41)) ([cb7d13a](https://github.com/Sowiedu/Edict/commit/cb7d13a3ce060994224120d0140756a537794521))
* error recovery benchmark improvements — 76.7% recovery rate ([d3177cf](https://github.com/Sowiedu/Edict/commit/d3177cf73d03f754c429891e0ac313500bbda806))
* **examples:** add arrays, math, constants examples + fix docs ([0b03737](https://github.com/Sowiedu/Edict/commit/0b03737820b38bcc29148aadc9e5deac2204c0f3))
* **examples:** add crypto, datetime, random, io, int64 example programs ([86ee6de](https://github.com/Sowiedu/Edict/commit/86ee6deee44455e65e3c484d3a64074d9f4bef5c))
* implement security sandbox for filesystem and HTTP ([a0a1ce7](https://github.com/Sowiedu/Edict/commit/a0a1ce76fe8c47729770a82cb1e27d741647de57)), closes [#88](https://github.com/Sowiedu/Edict/issues/88)
* implement semantic unit types (issue [#28](https://github.com/Sowiedu/Edict/issues/28)) ([88acbe7](https://github.com/Sowiedu/Edict/commit/88acbe7068e9db4dae2a14e2353ce9a8fa77c474))
* implement Universal Agent Skill Format (UASF) [#80](https://github.com/Sowiedu/Edict/issues/80) ([0fabf38](https://github.com/Sowiedu/Edict/commit/0fabf38606bce0c6996f355dc7d2aefb1d027e77))
* **mcp:** implement WASM Portable Agent Skills ([e3536c7](https://github.com/Sowiedu/Edict/commit/e3536c70c54cc5c09311b40f96e7e0e45d87dee7)), closes [#76](https://github.com/Sowiedu/Edict/issues/76)
* quantifier support in contracts — forall/exists (issue [#31](https://github.com/Sowiedu/Edict/issues/31)) ([5cc6e44](https://github.com/Sowiedu/Edict/commit/5cc6e44df119a930eb76052723dc4858d2d54e05))
* **validator:** schema-driven validation ([#90](https://github.com/Sowiedu/Edict/issues/90)) ([a7cc325](https://github.com/Sowiedu/Edict/commit/a7cc325e5282a84dc85cb044b79bdcef9215efd4))
* Z3 verification caching — structural hash + in-memory cache (issue [#93](https://github.com/Sowiedu/Edict/issues/93) Phase 1) ([34b4c40](https://github.com/Sowiedu/Edict/commit/34b4c401586c313c9e94690a23380ce7d84f69ef))
* Z3 worker thread offloading — move contract verification to worker (issue [#93](https://github.com/Sowiedu/Edict/issues/93) Phase 2) ([eabb1e4](https://github.com/Sowiedu/Edict/commit/eabb1e4fa67c6d2e456138e5cd1d7717421aa41d))


### Bug Fixes

* add main functions to 7 examples that returned exit code 1 ([a423371](https://github.com/Sowiedu/Edict/commit/a423371d00f3790e2dcd57568a9d31ced3c8890d))
* **checker:** resolve unused variable TypeScript error in generic AST visitor ([8331121](https://github.com/Sowiedu/Edict/commit/83311214bd6c5b7614d30222f269f241f158f1eb))
* **codegen:** implement tuple field access in type checker and codegen ([e5c1d52](https://github.com/Sowiedu/Edict/commit/e5c1d52b3bb966ad57762b1a2e65f01e936a99a4))
* **mcp:** resolve test suite failures (call-indirect table & missing entry point) ([df9bf2c](https://github.com/Sowiedu/Edict/commit/df9bf2c257ca0ac1928490e38db79221cdbafa10))
* meet CI coverage thresholds — exclude untestable files, add 28 targeted tests ([0e46a27](https://github.com/Sowiedu/Edict/commit/0e46a279a79289e39b1f69267cb6fc6a665bdabf))
* string + codegen emits string_concat instead of i32.add ([418307e](https://github.com/Sowiedu/Edict/commit/418307e28f1d64dcac495625a56ea8054282806a))

## [1.7.0](https://github.com/Sowiedu/Edict/compare/v1.6.0...v1.7.0) (2026-03-07)


### Features

* CI improvements — typecheck, coverage enforcement, validate-examples script, local CI mirror ([#99](https://github.com/Sowiedu/Edict/issues/99), [#100](https://github.com/Sowiedu/Edict/issues/100), [#101](https://github.com/Sowiedu/Edict/issues/101), [#103](https://github.com/Sowiedu/Edict/issues/103)) ([402a98a](https://github.com/Sowiedu/Edict/commit/402a98acd8ac279b22da1a07751e3ac1a6b5521e))
* **examples:** add option.edict.json example program ([820188c](https://github.com/Sowiedu/Edict/commit/820188c1392a979caadf6f341bbeaae50c80391e))


### Bug Fixes

* correct schema drift check paths in CI and pre-commit ([#98](https://github.com/Sowiedu/Edict/issues/98)) ([9ad6b8b](https://github.com/Sowiedu/Edict/commit/9ad6b8b5f16f96a13e1cc981bc008da19cf1371d))
* meet CI coverage thresholds with targeted tests + exclusions ([8008fa3](https://github.com/Sowiedu/Edict/commit/8008fa35d181e324b7e8df7200976676cb1fc0fe))
* scope coverage/ gitignore to root only ([43ba743](https://github.com/Sowiedu/Edict/commit/43ba743d7918ca805dc8b9a3426ee8e77e5ccb5b))
* update example count 18→19, skip unimplemented tuple-access tests, update docs ([d96f1a2](https://github.com/Sowiedu/Edict/commit/d96f1a2c9d6d3899bfb1dcd2b04974f9af25b03b))


### Performance Improvements

* skip vitest in pre-commit when no test/example files staged ([400937f](https://github.com/Sowiedu/Edict/commit/400937f8a3232ac7f3a3b9b150a0d2c1cbbc5699))
* **tests:** switch slow tests to runDirect, add shared WASM fixtures ([9ee7a21](https://github.com/Sowiedu/Edict/commit/9ee7a21bb9946ec7a23cb84610f2e5d68d0e7575))

## [1.6.0](https://github.com/Sowiedu/Edict/compare/v1.5.0...v1.6.0) (2026-03-07)


### Features

* report analysis uncertainty instead of silently passing ([#85](https://github.com/Sowiedu/Edict/issues/85)) ([d3f3049](https://github.com/Sowiedu/Edict/commit/d3f3049d6c80cb1673ddf809f02876da422c2128))
* typed import declarations — stop guessing ABI at codegen time ([#86](https://github.com/Sowiedu/Edict/issues/86)) ([0caa6b2](https://github.com/Sowiedu/Edict/commit/0caa6b2e833e49d5ababaf058639987385e5dc51))
* unify builtin registration — single source of truth ([#84](https://github.com/Sowiedu/Edict/issues/84)) ([0c2bb07](https://github.com/Sowiedu/Edict/commit/0c2bb07bff8e1d5f464f4352385e98ce6731307d))


### Bug Fixes

* **#83:** stop AST mutation in type checker — use TypedModuleInfo side-table ([8e14447](https://github.com/Sowiedu/Edict/commit/8e14447721882e22ac4faedfae96e191809c762b)), closes [#83](https://github.com/Sowiedu/Edict/issues/83)
* **ci:** increase WASM execution timeouts for CI runners ([52384f9](https://github.com/Sowiedu/Edict/commit/52384f90bb93a88ebecc136f224484c2b8671ad6))

## [1.5.0](https://github.com/Sowiedu/Edict/compare/v1.4.0...v1.5.0) (2026-03-06)


### Features

* add crypto hashing builtins — sha256, md5, hmac ([#25](https://github.com/Sowiedu/Edict/issues/25)) ([ebaa61b](https://github.com/Sowiedu/Edict/commit/ebaa61be0d3be6c5559f4ed9867b6d0be56c91f1))
* add date/time builtins (now, formatDate, parseDate, diffMs) ([d7ee5c9](https://github.com/Sowiedu/Edict/commit/d7ee5c9e186416c22c48b13c3970c125fa3f10bd))
* add Int64 type support (WASM i64 / JS BigInt) ([2e5e757](https://github.com/Sowiedu/Edict/commit/2e5e7570745b4ae191e8c175c33338fbf8fb3989))
* add regex builtins (regexTest, regexMatch, regexReplace) ([5db4c68](https://github.com/Sowiedu/Edict/commit/5db4c684291a254aa41d47c3e632b2a4e1a381c1))
* compact AST format — 25-60% token reduction for agents ([6a78a97](https://github.com/Sowiedu/Edict/commit/6a78a97f03fe8ad80010dadb96d18336a9aedf74)), closes [#11](https://github.com/Sowiedu/Edict/issues/11)
* document AST patch protocol as JSON Schema + fix all TSC errors ([a079d41](https://github.com/Sowiedu/Edict/commit/a079d413a7460eff1047ff2f5842ff419ae5e3d6)), closes [#13](https://github.com/Sowiedu/Edict/issues/13)
* implement array_find and array_sort HOF builtins ([d951cef](https://github.com/Sowiedu/Edict/commit/d951cefad7e683f8571191cde551e76d00ee9e15))
* implement HTTP client builtins (httpGet, httpPost, httpPut, httpDelete) ([4e99383](https://github.com/Sowiedu/Edict/commit/4e9938319c72a496b5d530dbcd6a7a653e3dc8fc)), closes [#20](https://github.com/Sowiedu/Edict/issues/20)
* implement IO builtins — readFile, writeFile, env, args, exit ([#19](https://github.com/Sowiedu/Edict/issues/19)) ([7796bc1](https://github.com/Sowiedu/Edict/commit/7796bc13b7baca6be56952bf737951b616dcf6ed))
* implement JSON and Random builtins ([#21](https://github.com/Sowiedu/Edict/issues/21), [#23](https://github.com/Sowiedu/Edict/issues/23)) ([3033483](https://github.com/Sowiedu/Edict/commit/303348353f210aa75a7abaf7e515bb2d731d5e20))
* implement Result runtime support ([0b6aaa2](https://github.com/Sowiedu/Edict/commit/0b6aaa268b56749c4b4720670f0356e87590ff8e))
* lambda parameter type inference from call-site context ([#29](https://github.com/Sowiedu/Edict/issues/29)) ([e8e61d8](https://github.com/Sowiedu/Edict/commit/e8e61d82ce6db279fadd1774c992e71fb99672dc))
* let binding type inference — backfill inferred types onto AST ([3ab738e](https://github.com/Sowiedu/Edict/commit/3ab738e313f3aeef50774990cc68d26207a523ad))
* make FunctionDef.returnType optional with inference from body ([#29](https://github.com/Sowiedu/Edict/issues/29)) ([084db6c](https://github.com/Sowiedu/Edict/commit/084db6cfccde8c7784019a36597b68dd33570de1))


### Bug Fixes

* **codegen:** heap bounds checking + string length propagation ([#82](https://github.com/Sowiedu/Edict/issues/82)) ([310423e](https://github.com/Sowiedu/Edict/commit/310423e29b91df32490d19219bab8f7d96480537))

## [1.4.0](https://github.com/Sowiedu/Edict/compare/v1.3.0...v1.4.0) (2026-03-05)


### Features

* add edict_lint MCP tool — 6 non-blocking quality warnings (closes [#42](https://github.com/Sowiedu/Edict/issues/42)) ([641d0cd](https://github.com/Sowiedu/Edict/commit/641d0cdfb682232e63fcc7e859ca0867d3a84246))
* add HOF array builtins, closures/HOF/string examples, update test counts ([1b2f6b6](https://github.com/Sowiedu/Edict/commit/1b2f6b6a51f03f837a237f3e0eb82e1b1ec8af7b))
* implement Option runtime support ([#26](https://github.com/Sowiedu/Edict/issues/26)) ([620b189](https://github.com/Sowiedu/Edict/commit/620b189ea694c486316946f2d90bb16503b11db3))

## [1.3.0](https://github.com/Sowiedu/Edict/compare/v1.2.0...v1.3.0) (2026-03-04)


### Features

* add end-to-end agent loop smoke test (closes [#4](https://github.com/Sowiedu/Edict/issues/4)) ([c06bfeb](https://github.com/Sowiedu/Edict/commit/c06bfeb9e0809f76a4503e1efb4f35fd0fc9037a))
* add execution sandbox limits (timeout, memory cap) ([851873b](https://github.com/Sowiedu/Edict/commit/851873b585cfec05428fc4d19a776faed8415e24)), closes [#37](https://github.com/Sowiedu/Edict/issues/37)
* add MCP prompt templates for agent bootstrapping (closes [#40](https://github.com/Sowiedu/Edict/issues/40)) ([a5880a2](https://github.com/Sowiedu/Edict/commit/a5880a2b51d2378e2ad8e3da8a6c1fbb752cab62))
* add mutual recursion tests and example program (closes [#36](https://github.com/Sowiedu/Edict/issues/36)) ([ee4637b](https://github.com/Sowiedu/Edict/commit/ee4637b3914f70c5d5dfe8dabf6b545bbe7e9c84))
* **codegen:** implement higher-order functions via WASM function tables ([#33](https://github.com/Sowiedu/Edict/issues/33)) ([6d8407d](https://github.com/Sowiedu/Edict/commit/6d8407dcc778240c430eea3a06954c62af916b45))
* implement closures — lambda expressions capture outer scope ([#34](https://github.com/Sowiedu/Edict/issues/34)) ([4ba5a18](https://github.com/Sowiedu/Edict/commit/4ba5a1835273eade30f14275211ed587a5883399))
* validate generated WASM binaries with structured errors ([215a429](https://github.com/Sowiedu/Edict/commit/215a4299d74b0883fd2f2d173bb384c594f5e192)), closes [#51](https://github.com/Sowiedu/Edict/issues/51)

## [1.2.0](https://github.com/Sowiedu/Edict/compare/v1.1.0...v1.2.0) (2026-03-04)


### Features

* add array builtins (length, get, set, push, pop, concat, slice, isEmpty, contains, reverse) ([6e67aa7](https://github.com/Sowiedu/Edict/commit/6e67aa77fc0a010123c8857c9aa094b294a8d95a))
* add edict://errors MCP resource and edict_errors tool — machine-readable error catalog ([6b7cf0f](https://github.com/Sowiedu/Edict/commit/6b7cf0f5d4e8b49be9482f2edbbc84b7fa712ede)), closes [#10](https://github.com/Sowiedu/Edict/issues/10)
* add minimal schema variant for token-efficient agent bootstrap ([43cb6dc](https://github.com/Sowiedu/Edict/commit/43cb6dcd1457bb7b011bf0ced5a77429275cb345)), closes [#12](https://github.com/Sowiedu/Edict/issues/12)
* add string builtins (length, substring, concat, indexOf, upper/lower, trim, startsWith, endsWith, contains, repeat) ([119ed1c](https://github.com/Sowiedu/Edict/commit/119ed1c46bf449a887c4dde45d58063897cd7838))
* add string_interp expression (closes [#32](https://github.com/Sowiedu/Edict/issues/32)) ([4209f4c](https://github.com/Sowiedu/Edict/commit/4209f4ca5eaccc378bf8acdd5fafcf8aeb10912e))

## [1.1.0](https://github.com/Sowiedu/Edict/compare/v1.0.0...v1.1.0) (2026-03-04)


### Features

* add edict_patch MCP tool for surgical AST patching ([c0ef2c4](https://github.com/Sowiedu/Edict/commit/c0ef2c4916f3e5abb04316b47c7445710d70f7c9)), closes [#6](https://github.com/Sowiedu/Edict/issues/6)
* add math builtins (abs, min, max, pow, sqrt, floor, ceil, round) ([83f205b](https://github.com/Sowiedu/Edict/commit/83f205bf84aa4736885405f6f3b0f9b4ea0c5338)), closes [#15](https://github.com/Sowiedu/Edict/issues/15)

## 1.0.0 (2026-03-04)


### Features

* add fix suggestions to structured errors ([21c0519](https://github.com/Sowiedu/Edict/commit/21c05192818efb0d89d895650cf3311c8fdcdd74))
* add main functions to arithmetic and fibonacci examples ([72c87fd](https://github.com/Sowiedu/Edict/commit/72c87fd6228e6ed5fafebbe5af616e43ad798a4d))
* add string_replace builtin and dash-to-hyphen example program ([2b102e2](https://github.com/Sowiedu/Edict/commit/2b102e2d0bc106750ace99b3d39e5720e1902b9f))
* Implement Tier 1 (HTTP Transport, edict_version, npm publishing) 🚀 ([462aef4](https://github.com/Sowiedu/Edict/commit/462aef47b334c02e53631e6d09f6d023a7de7a1f))
* MCP toolchain + codegen expansion (10/10 examples compile) ([ca57391](https://github.com/Sowiedu/Edict/commit/ca57391220cc93fa610488587949f606929c1925))


### Bug Fixes

* **ci:** use googleapis/release-please-action (google-github-actions deprecated) ([2fd8311](https://github.com/Sowiedu/Edict/commit/2fd831180a36e24af005c150f239847b2d1f46fd))

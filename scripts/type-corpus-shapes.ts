// Generated modules for the Stage 2 type corpus (see pack-type-corpus.ts).
//
// Eight shape classes where codegen depends on a type that nobody wrote down: values flow
// through unannotated lets and unannotated lambda parameters wherever the language allows.
// Every module has one zero-parameter `main` that returns Int, Float, Int64, Bool or String.
// The output depends on nothing but this file: fixed tables plus a seeded generator.

type N = Record<string, unknown>;
type Kind = "Int" | "Float" | "Int64" | "Bool" | "String";

/** A generated module and the value its `main` must return, as the results helper shows it. */
export type Shape = { shape: string; ast: N & { name: string }; truth: string };

/** A constant: its type, its literal, and how it reads when returned or interpolated. */
type Val = { kind: Kind; js: number | string | boolean };

const KINDS: Kind[] = ["Float", "Int64", "String", "Int", "Bool"];
const WIDE: Kind[] = ["Float", "Int64"];
const POOL: Record<Kind, Val["js"][]> = {
    Float: [1.5, 2.25, -0.5, 1024.125, 7.75],
    Int64: [5_000_000_000, 7, -9_000_000_001, 4_294_967_296, 42],
    String: ["ab", "", "héllo", "a|b,c", "42"],
    Int: [7, -3, 1000, 65536, 0],
    Bool: [true, false, true, false, true],
};

const uid = (): string => ""; // ShapeClass.add numbers the nodes
const T = (name: string): N => ({ kind: "basic", name });
const named = (name: string): N => ({ kind: "named", name });
const arrT = (element: N): N => ({ kind: "array", element });
const optT = (inner: N): N => ({ kind: "option", inner });
const resT = (ok: N, err: N): N => ({ kind: "result", ok, err });
const tupT = (...elements: N[]): N => ({ kind: "tuple", elements });

const id = (name: string): N => ({ kind: "ident", id: uid(), name });
const raw = (value: Val["js"], type?: N): N => ({ kind: "literal", id: uid(), value, ...(type ? { type } : {}) });
const int = (n: number): N => raw(n);
const str = (s: string): N => raw(s);
const lit = (v: Val): N => raw(v.js, v.kind === "Int64" ? T("Int64") : undefined);
const callE = (fn: N, args: N[]): N => ({ kind: "call", id: uid(), fn, args });
const call = (fn: string, ...args: N[]): N => callE(id(fn), args);
const let_ = (name: string, value: N, type?: N): N => ({ kind: "let", id: uid(), name, value, ...(type ? { type } : {}) });
const param = (name: string, type?: N): N => ({ kind: "param", id: uid(), name, ...(type ? { type } : {}) });
const lam = (params: string[], ...body: N[]): N => ({ kind: "lambda", id: uid(), params: params.map((p) => param(p)), body });
const lamT = (params: [string, N][], ...body: N[]): N => ({ kind: "lambda", id: uid(), params: params.map(([p, t]) => param(p, t)), body });
const op = (o: string, left: N, right: N): N => ({ kind: "binop", id: uid(), op: o, left, right });
const if_ = (condition: N, then: N[], els?: N[]): N => ({ kind: "if", id: uid(), condition, then, ...(els ? { else: els } : {}) });
const arr = (...elements: N[]): N => ({ kind: "array", id: uid(), elements });
const tup = (...elements: N[]): N => ({ kind: "tuple_expr", id: uid(), elements });
const at = (target: N, field: string | number): N => ({ kind: "access", id: uid(), target, field: String(field) });
const interp = (...parts: N[]): N => ({ kind: "string_interp", id: uid(), parts });
const ctor = (enumName: string, variant: string, ...fields: [string, N][]): N => ({
    kind: "enum_constructor", id: uid(), enumName, variant,
    fields: fields.map(([name, value]) => ({ kind: "field_init", name, value })),
});
const some = (v: N): N => ctor("Option", "Some", ["value", v]);
const none = (): N => ctor("Option", "None");
const ok = (v: N): N => ctor("Result", "Ok", ["value", v]);
const err = (v: N): N => ctor("Result", "Err", ["error", v]);
const bind = (name: string): N => ({ kind: "binding", name });
const wild = (): N => ({ kind: "wildcard" });
const pat = (name: string, ...fields: N[]): N => ({ kind: "constructor", name, fields });
const match = (target: N, ...arms: [N, N[]][]): N => ({
    kind: "match", id: uid(), target,
    arms: arms.map(([pattern, body]) => ({ kind: "arm", id: uid(), pattern, body })),
});
const record = (name: string, ...fields: [string, N][]): N => ({
    kind: "record", id: uid(), name, fields: fields.map(([n, type]) => ({ kind: "field", id: uid(), name: n, type })),
});
const recE = (name: string, ...fields: [string, N][]): N => ({
    kind: "record_expr", id: uid(), name, fields: fields.map(([n, value]) => ({ kind: "field_init", name: n, value })),
});
const enum_ = (name: string, ...variants: [string, [string, N][]][]): N => ({
    kind: "enum", id: uid(), name,
    variants: variants.map(([n, fields]) => ({
        kind: "variant", id: uid(), name: n, fields: fields.map(([f, type]) => ({ kind: "field", id: uid(), name: f, type })),
    })),
});
const alias = (name: string, definition: N): N => ({ kind: "type", id: uid(), name, definition });
const fn = (name: string, params: [string, N][], returnType: N, ...body: N[]): N => ({
    kind: "fn", id: uid(), name, params: params.map(([p, t]) => param(p, t)), effects: ["pure"], contracts: [], returnType, body,
});

/** How a value reads inside a string interpolation. */
const text = (v: Val): string => String(v.js);
/** How the results helper shows a returned value. */
const shown = (v: Val): string => (v.kind === "String" ? JSON.stringify(v.js) : v.kind === "Bool" ? String(Number(v.js)) : String(v.js));
const strVal = (js: string): Val => ({ kind: "String", js });
const intVal = (js: number): Val => ({ kind: "Int", js });

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number): (n: number) => number {
    let a = seed;
    return (n) => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % n;
    };
}

class ShapeClass {
    readonly out: Shape[] = [];
    readonly rand: (n: number) => number;
    constructor(readonly shape: string, seed: number) { this.rand = rng(seed); }
    val(kind: Kind): Val { return { kind, js: POOL[kind][this.rand(POOL[kind].length)]! }; }
    /** Two different values of one kind. */
    two(kind: Kind): [Val, Val] {
        const i = this.rand(POOL[kind].length);
        const j = kind === "Bool" ? i + 1 : i + 1 + this.rand(POOL[kind].length - 1);
        return [{ kind, js: POOL[kind][i]! }, { kind, js: POOL[kind][j % POOL[kind].length]! }];
    }
    add(label: string, want: Val, body: N[], defs: N[] = []): void {
        const name = `gen_${this.shape}_${label}`;
        const main = fn("main", [], T(want.kind), ...body);
        const ast = { kind: "module", id: "", name, imports: [], definitions: [...defs, main] };
        let next = 0;
        const numbered = JSON.parse(JSON.stringify(ast), (key, value: unknown) => (key === "id" ? `g${++next}` : value)) as Shape["ast"];
        this.out.push({ shape: this.shape, truth: shown(want), ast: numbered });
    }
}

// 1. Untyped values through tuples.
function tuples(): Shape[] {
    const c = new ShapeClass("tuple", 1);
    const untyped: [string, () => N][] = [
        ["none", none], ["ok", () => ok(int(3))], ["err", () => err(str("e"))],
        ["nones", () => tup(none(), none())], ["empty", () => arr()],
    ];
    for (const kind of KINDS) {
        for (const [u, make] of untyped) {
            const v = c.val(kind);
            c.add(`${u}_then_${kind}`, v, [let_("t", tup(make(), lit(v))), at(id("t"), 1)]);
        }
        const v = c.val(kind);
        c.add(`direct_${kind}`, v, [at(tup(none(), lit(v)), 1)]);
        c.add(`interp_${kind}`, strVal(`<${text(v)}|${text(v)}>`), [
            let_("t", tup(none(), lit(v), none(), lit(v))),
            interp(str("<"), at(id("t"), 1), str("|"), at(id("t"), 3), str(">"))]);
        c.add(`nones_interp_${kind}`, strVal(`true ${text(v)}`), [
            let_("t", tup(none(), none())), let_("x", lit(v)),
            interp(call("isNone", at(id("t"), 1)), str(" "), id("x"))]);
    }
    for (let depth = 2; depth <= 12; depth++) {
        const kind = KINDS[depth % KINDS.length]!;
        const v = c.val(kind);
        let t = tup(none(), lit(v));
        for (let i = 1; i < depth; i++) t = tup(i % 2 ? ok(int(i)) : none(), t);
        let read = id("t");
        for (let i = 0; i < depth; i++) read = at(read, 1);
        c.add(`nested_${depth}_${kind}`, v, [let_("t", t), let_("x", read), id("x")]);
    }
    for (const width of [20, 31, 32, 33, 50, 64, 100, 200, 300]) {
        const vs = Array.from({ length: width }, (_, i) => (i % 7 === 0 ? null : c.val(KINDS[i % KINDS.length]!)));
        c.add(`wide_${width}`, strVal(vs.map((v) => (v ? text(v) : "true")).join(";")), [
            let_("t", tup(...vs.map((v) => (v ? lit(v) : none())))),
            interp(...vs.flatMap((v, i) => [...(i ? [str(";")] : []), v ? at(id("t"), i) : call("isNone", at(id("t"), i))]))]);
    }
    return c.out;
}

// 2. Nested Option and Result.
function optionsAndResults(): Shape[] {
    const c = new ShapeClass("optres", 2);
    for (const kind of KINDS) {
        const [v, w] = c.two(kind);
        c.add(`ok_ok_${kind}`, v, [
            let_("r", ok(ok(lit(v)))),
            match(id("r"), [pat("Ok", bind("i")), [match(id("i"), [pat("Ok", bind("x")), [id("x")]], [pat("Err", wild()), [lit(w)]])]], [pat("Err", wild()), [lit(w)]])]);
        c.add(`some_some_${kind}`, v, [
            let_("o", some(some(lit(v)))),
            match(id("o"), [pat("Some", bind("i")), [match(id("i"), [pat("Some", bind("x")), [id("x")]], [pat("None"), [lit(w)]])]], [pat("None"), [lit(w)]])]);
        c.add(`some_some_pattern_${kind}`, v, [
            let_("o", some(some(lit(v)))),
            match(id("o"), [pat("Some", pat("Some", bind("x"))), [id("x")]], [wild(), [lit(w)]])]);
        c.add(`some_none_${kind}`, w, [
            let_("o", some(none())),
            match(id("o"), [pat("Some", bind("i")), [match(id("i"), [pat("Some", bind("x")), [lit(v)]], [pat("None"), [lit(w)]])]], [pat("None"), [lit(v)]])]);
        c.add(`push_none_${kind}`, w, [
            let_("a", call("array_push", arr(), none())),
            match(call("array_get", id("a"), int(0)), [pat("Some", wild()), [lit(v)]], [pat("None"), [lit(w)]])]);
        c.add(`push_none_some_${kind}`, v, [
            let_("a", call("array_push", call("array_push", arr(), none()), some(lit(v)))),
            match(call("array_get", id("a"), int(1)), [pat("Some", bind("x")), [id("x")]], [pat("None"), [lit(w)]])]);
        c.add(`unwrap_or_${kind}`, strVal(`${text(v)}/${text(w)}`), [
            let_("a", arr(some(lit(v)), none())),
            interp(call("unwrapOr", call("array_get", id("a"), int(0)), lit(w)), str("/"), call("unwrapOr", call("array_get", id("a"), int(1)), lit(w)))]);
        // Declared types: every payload of a nested type is read and interpolated.
        const other = c.val(kind === "Bool" ? "Int" : "Bool");
        const s = c.val("String");
        const t = resT(resT(T(kind), T(other.kind)), T("String"));
        const read = (e: N): N => match(e,
            [pat("Ok", bind("i")), [match(id("i"), [pat("Ok", bind("x")), [interp(str("x"), id("x"))]], [pat("Err", bind("e")), [interp(str("e"), id("e"))]])]],
            [pat("Err", bind("s")), [interp(str("s"), id("s"))]]);
        c.add(`declared_result_${kind}`, strVal(`x${text(v)} e${text(other)} s${text(s)}`), [
            let_("p", call("pick", int(0))), let_("q", call("pick", int(1))), let_("r", call("pick", int(2))),
            interp(read(id("p")), str(" "), read(id("q")), str(" "), read(id("r")))],
        [fn("pick", [["n", T("Int")]], t, if_(op("==", id("n"), int(0)), [ok(ok(lit(v)))], [if_(op("==", id("n"), int(1)), [ok(err(lit(other)))], [err(lit(s))])]))]);
        c.add(`declared_option_${kind}`, strVal(`${text(v)} none`), [
            let_("f", lam(["o"], match(id("o"), [pat("Some", bind("i")), [int(1)]], [pat("None"), [int(0)]]))),
            let_("a", call("pick", raw(true))), let_("b", call("pick", raw(false))),
            interp(match(id("a"), [pat("Some", pat("Some", bind("x"))), [interp(id("x"))]], [wild(), [str("none")]]), str(" "),
                match(id("b"), [pat("Some", pat("Some", bind("x"))), [interp(id("x"))]], [wild(), [str("none")]]))],
        [fn("pick", [["b", T("Bool")]], optT(optT(T(kind))), if_(id("b"), [some(some(lit(v)))], [some(none())]))]);
    }
    return c.out;
}

// 3. Records and enums whose names look like Stage 2's own type spelling. check() rejects a
// field read on an unannotated lambda parameter, so these lambdas name the record.
function hostileNames(): Shape[] {
    const c = new ShapeClass("names", 3);
    const names = ["AnyBox", "AnyEvt", "NotAnyMore", "Any", "Left,Right", "A|B", "Named:X", "Arr:Int", "Opt<Int>", "<", ">", ",", "|", ":",
        "7", "R2D2", "Tuple<Int,Any>", "Int", "Float", "Int64", "Option", "Result", "Array", "Tuple", "String"];
    names.forEach((name, i) => {
        const kind = KINDS[i % KINDS.length]!;
        const [v, w] = c.two(kind);
        const def = record(name, ["n", T("Int")], ["v", T(kind)]);
        const rows = (): N => arr(recE(name, ["n", int(1)], ["v", lit(v)]), recE(name, ["n", int(2)], ["v", lit(w)]));
        const isTwo = (): N => lamT([["r", named(name)]], op("==", at(id("r"), "n"), int(2)));
        const reads: [string, Val, N[]][] = [
            ["filter", w, [let_("rs", rows()), let_("f", call("array_filter", id("rs"), isTwo())), at(call("array_get", id("f"), int(0)), "v")]],
            ["find", w, [let_("rs", rows()), match(call("array_find", id("rs"), isTwo()), [pat("Some", bind("r")), [at(id("r"), "v")]], [pat("None"), [lit(v)]])]],
            ["reduce", strVal(`:${text(v)}:${text(w)}`), [let_("rs", rows()), call("array_reduce", id("rs"), str(""), lamT([["acc", T("String")], ["r", named(name)]], interp(id("acc"), str(":"), at(id("r"), "v"))))]],
            ["interp", strVal(`${text(v)}-${text(w)}`), [let_("rs", rows()), let_("a", call("array_get", id("rs"), int(0))), let_("b", call("array_get", id("rs"), int(1))), interp(at(id("a"), "v"), str("-"), at(id("b"), "v"))]],
        ];
        for (const k of [0, 2]) {
            const [label, want, body] = reads[(i + k) % reads.length]!;
            c.add(`${String(i).padStart(2, "0")}_${label}_${kind}`, want, body, [def]);
        }
    });
    ["AnyEvt", "Left,Right", "A|B", "Named:X", "Int", "Array", "9", "Opt<Int>"].forEach((name, i) => {
        const kind = KINDS[(i + 2) % KINDS.length]!;
        const [v, w] = c.two(kind);
        c.add(`enum_${i}_${kind}`, v, [
            let_("es", arr(ctor(name, "AnyNone"), ctor(name, "Has", ["v", lit(v)]))),
            match(call("array_get", id("es"), int(1)), [pat("Has", bind("x")), [id("x")]], [pat("AnyNone"), [lit(w)]])],
        [enum_(name, ["AnyNone", []], ["Has", [["v", T(kind)]]])]);
    });
    return c.out;
}

// 4. Maps read back: a map is an untyped handle, only the read says what comes out.
function maps(): Shape[] {
    const c = new ShapeClass("map", 4);
    for (const kind of ["Float", "Int64", "String", "Int"] as Kind[]) {
        const [v, w] = c.two(kind);
        const m = (): N => let_("m", call("map_set", call("map_set", call("map_new"), str("a"), lit(v)), str("b"), lit(w)));
        const values = (): N => let_("vs", call("map_values", id("m")));
        const get = (from: string, i: number): N => call("array_get", id(from), int(i));
        c.add(`get_${kind}`, v, [m(), call("map_get", id("m"), str("a"), lit(w))]);
        c.add(`get_missing_${kind}`, w, [m(), let_("x", call("map_get", id("m"), str("z"), lit(w))), id("x")]);
        c.add(`get_interp_${kind}`, strVal(`${text(v)},${text(w)}`), [m(),
            let_("x", call("map_get", id("m"), str("a"), lit(w))), interp(id("x"), str(","), call("map_get", id("m"), str("b"), lit(v)))]);
        c.add(`get_eq_${kind}`, { kind: "Bool", js: true }, [m(),
            let_("x", call("map_get", id("m"), str("a"), lit(w))), op("==", id("x"), lit(v))]);
        c.add(`values_${kind}`, v, [m(), values(), let_("x", get("vs", 0)), id("x")]);
        c.add(`values_direct_${kind}`, w, [m(), call("array_get", call("map_values", id("m")), int(1))]);
        c.add(`values_set_${kind}`, w, [m(), values(), let_("s", call("array_set", id("vs"), int(0), lit(w))), let_("x", get("s", 0)), id("x")]);
        c.add(`values_reverse_${kind}`, w, [m(), values(), let_("r", call("array_reverse", id("vs"))), let_("x", get("r", 0)), id("x")]);
        c.add(`values_push_${kind}`, v, [m(), values(), let_("p", call("array_push", id("vs"), lit(v))), let_("x", get("p", 2)), id("x")]);
        c.add(`delete_${kind}`, w, [m(), let_("d", call("map_delete", id("m"), str("a"))), let_("vs", call("map_values", id("d"))), let_("x", get("vs", 0)), id("x")]);
        c.add(`tuple_${kind}`, v, [m(), values(), let_("t", tup(get("vs", 0), int(1))), at(id("t"), 0)]);
        c.add(`tuple_get_${kind}`, strVal(`${text(v)}!`), [m(), let_("t", tup(int(1), call("map_get", id("m"), str("a"), lit(w)))), interp(at(id("t"), 1), str("!"))]);
        c.add(`branch_${kind}`, w, [m(), values(), let_("x", if_(call("map_has", id("m"), str("z")), [get("vs", 0)], [get("vs", 1)])), id("x")]);
        c.add(`branch_literal_${kind}`, v, [m(), values(), let_("x", if_(call("map_has", id("m"), str("a")), [get("vs", 0)], [lit(w)])), id("x")]);
    }
    return c.out;
}

// 5. Lambdas nested deep, and lambdas stored in arrays and tuples.
function lambdas(): Shape[] {
    const c = new ShapeClass("lambda", 5);
    for (const depth of [2, 3, 4, 5, 6, 8, 10, 12, 15, 16, 17, 20, 25, 30]) {
        const names = Array.from({ length: depth }, (_, i) => `p${i}`);
        const sum = names.map((n) => id(n)).reduce((a, b) => op("+", a, b));
        let f = sum;
        for (const n of [...names].reverse()) f = lamT([[n, T("Int")]], f);
        // Each lambda returns the next one: f(1)(2)(3)...
        c.add(`curried_${depth}`, intVal((depth * (depth + 1)) / 2), [
            let_("f0", f), ...names.map((_, i) => let_(`f${i + 1}`, callE(id(`f${i}`), [int(i + 1)]))), id(`f${depth}`)]);
        // Each lambda is the argument of an array_map inside the previous one.
        const [v] = c.two(KINDS[depth % 4]!);
        let body: N = id(`p${depth - 1}`);
        for (let i = depth - 1; i >= 1; i--) body = call("array_get", call("array_map", arr(id(`p${i - 1}`)), lam([`p${i}`], body)), int(0));
        c.add(`mapped_${depth}_${v.kind}`, v, [let_("r", call("array_map", arr(lit(v)), lam(["p0"], body))), call("array_get", id("r"), int(0))]);
    }
    for (const kind of KINDS) {
        const [v, w] = c.two(kind);
        const pick = (): N => arr(lamT([["x", T("Int")]], lit(v)), lamT([["x", T("Int")]], lit(w)));
        c.add(`array_returns_${kind}`, w, [let_("fs", pick()), let_("g", call("array_get", id("fs"), int(1))), let_("r", call("g", int(0))), id("r")]);
        c.add(`tuple_returns_${kind}`, w, [let_("t", tup(lam([], lit(v)), lam([], lit(w)))), let_("g", at(id("t"), 1)), let_("r", callE(id("g"), [])), id("r")]);
        c.add(`array_param_${kind}`, strVal(`[${text(v)}]`), [
            let_("fs", arr(lamT([["x", T(kind)]], interp(str("["), id("x"), str("]"))))), let_("g", call("array_get", id("fs"), int(0))), call("g", lit(v))]);
        c.add(`tuple_param_${kind}`, v, [let_("t", tup(int(1), lamT([["x", T(kind)]], id("x")))), let_("g", at(id("t"), 1)), call("g", lit(v))]);
        c.add(`local_${kind}`, strVal(`${text(v)}${text(w)}`), [
            let_("f", lam([], lit(v))), let_("g", lamT([["x", T(kind)]], id("x"))), interp(call("f"), call("g", lit(w)))]);
    }
    return c.out;
}

// 6. Alias chains: a type name that needs 3 to 6 steps to reach the type behind it. Half of
// the chains define each alias before the one it refers to.
function aliases(): Shape[] {
    const c = new ShapeClass("alias", 6);
    let turn = 0;
    const chain = (n: number, base: N): N[] => {
        const links = Array.from({ length: n }, (_, i) => alias(`A${i + 1}`, i === 0 ? base : named(`A${i}`)));
        return (turn++ + n) % 2 ? links.reverse() : links;
    };
    const reversed = (n: number, base: N): N[] => (turn += (turn + n) % 2 ? 0 : 1, chain(n, base));
    for (const n of [3, 4, 5, 6]) {
        const top = named(`A${n}`);
        const kinds = [KINDS[n % 5]!, KINDS[(n + 1) % 5]!, KINDS[(n + 2) % 5]!, ...WIDE];
        const [v, w] = c.two(kinds[0]!);
        const box = (x: N): N => recE("Box", ["n", int(1)], ["v", x]);
        const boxDefs = (kind: Kind): N[] => [record("Box", ["n", T("Int")], ["v", T(kind)]), ...chain(n, named("Box"))];
        c.add(`param_${n}_${v.kind}`, v, [call("get", box(lit(v)))], [...boxDefs(v.kind), fn("get", [["b", top]], T(v.kind), at(id("b"), "v"))]);
        c.add(`return_${n}_${v.kind}`, w, [let_("b", call("make", lit(w))), at(id("b"), "v")], [...boxDefs(v.kind), fn("make", [["x", T(v.kind)]], top, box(id("x")))]);
        const a = c.val(kinds[1]!);
        c.add(`let_${n}_${a.kind}`, strVal(`${text(a)}.`), [let_("b", box(lit(a)), top), let_("d", id("b")), interp(at(id("d"), "v"), str("."))], boxDefs(a.kind));
        const [d, e] = c.two(kinds[2]!);
        c.add(`array_${n}_${d.kind}`, strVal(`${text(d)} ${text(e)} `), [call("join", arr(box(lit(d)), box(lit(e))))],
            [...boxDefs(d.kind), fn("join", [["bs", arrT(top)]], T("String"), call("array_reduce", id("bs"), str(""), lamT([["s", T("String")], ["b", top]], interp(id("s"), at(id("b"), "v"), str(" ")))))]);
        for (const kind of WIDE) {
            const [x, y] = c.two(kind);
            c.add(`basic_${n}_${kind}`, x, [let_("r", call("same", lit(x))), id("r")], [...chain(n, T(kind)), fn("same", [["x", top]], top, let_("y", id("x")), id("y"))]);
            c.add(`tuple_${n}_${kind}`, y, [let_("t", call("pair")), at(id("t"), 1)], [...chain(n, tupT(T("Int"), T(kind))), fn("pair", [], top, tup(int(1), lit(y)))]);
            c.add(`option_${n}_${kind}`, x, [match(call("wrap"), [pat("Some", bind("x")), [id("x")]], [pat("None"), [lit(y)]])], [...chain(n, optT(T(kind))), fn("wrap", [], top, some(lit(x)))]);
            c.add(`filter_${n}_${kind}`, strVal(`1:${text(x)}`), [
                let_("bs", call("many")), let_("f", call("array_filter", id("bs"), lamT([["b", top]], op("==", at(id("b"), "v"), lit(x))))),
                interp(call("array_length", id("f")), str(":"), at(call("array_get", id("f"), int(0)), "v"))],
            [...boxDefs(kind), fn("many", [], arrT(top), arr(box(lit(x)), box(lit(y))))]);
        }
        // The alias sits inside another type, or on a lambda parameter.
        const [p, q] = c.two((["String", "Int", "Bool"] as Kind[])[n % 3]!);
        c.add(`tuple_element_${n}_${p.kind}`, p, [let_("t", call("make")), let_("x", at(id("t"), 1)), id("x")],
            [...reversed(n, T(p.kind)), fn("make", [], tupT(T("Int"), top), tup(int(0), lit(p)))]);
        c.add(`option_payload_${n}_${p.kind}`, p, [let_("o", call("make")), let_("x", call("unwrapOr", id("o"), lit(q))), id("x")],
            [...reversed(n, T(p.kind)), fn("make", [], optT(top), some(lit(p)))]);
        c.add(`lambda_param_${n}_${p.kind}`, p, [let_("f", lamT([["x", top]], id("x"))), let_("x", call("f", lit(p))), id("x")], reversed(n, T(p.kind)));
    }
    return c.out;
}

// 7. Lambdas that capture 64-bit let bindings, params and match pattern bindings.
function captures(): Shape[] {
    const c = new ShapeClass("capture", 7);
    type Use = (v: Val) => [Val, N[]];
    const interpolate: Use = (v) => [strVal(`${text(v)};`), [let_("f", lam([], interp(id("c"), str(";")))), call("f")]];
    const mapText: Use = (v) => [strVal(`2=${text(v)}`), [
        let_("r", call("array_map", arr(int(1), int(2)), lam(["i"], interp(id("i"), str("="), id("c"))))), call("array_get", id("r"), int(1))]];
    const deep: [string, Use][] = [
        ["call", (v) => [v, [let_("f", lam([], id("c"))), let_("r", callE(id("f"), [])), id("r")]]],
        ["compare", (v) => [intVal(1), [let_("f", lam([], if_(op("==", id("c"), lit(v)), [int(1)], [int(2)]))), call("f")]]],
        ["filter", (v) => [intVal(1), [
            let_("r", call("array_filter", arr(lit(v), op("+", lit(v), lit(v))), lamT([["i", T(v.kind)]], op("==", id("i"), id("c"))))), call("array_length", id("r"))]]],
        ["nested", (v) => [strVal(`${text(v)}1${text(v)}2`), [
            let_("r", call("array_map", arr(int(1)), lam(["i"], call("array_reduce", arr(int(1), int(2)), str(""), lamT([["s", T("String")], ["j", T("Int")]], interp(id("s"), id("c"), id("j"))))))),
            call("array_get", id("r"), int(0))]]],
    ];
    // Where the captured `c` comes from.
    type Source = (v: Val, want: Val, body: N[]) => { main: N[]; defs?: N[] };
    const fallback = (want: Val): N => (want.kind === "String" ? str("none") : lit({ kind: want.kind, js: 99 }));
    const main: [string, Source][] = [
        ["let", (v, _, body) => ({ main: [let_("c", lit(v)), ...body] })],
        ["param", (v, want, body) => ({ main: [call("go", lit(v))], defs: [fn("go", [["c", T(v.kind)]], T(want.kind), ...body)] })],
        ["some", (v, want, body) => ({ main: [let_("o", some(lit(v))), match(id("o"), [pat("Some", bind("c")), body], [pat("None"), [fallback(want)]])] })],
    ];
    const more: [string, Source][] = [
        ["ok", (v, want, body) => ({ main: [let_("o", ok(lit(v))), match(id("o"), [pat("Ok", bind("c")), body], [pat("Err", wild()), [fallback(want)]])] })],
        ["variant", (v, want, body) => ({
            main: [let_("e", ctor("Ev", "Has", ["n", int(1)], ["v", lit(v)])), match(id("e"), [pat("Has", wild(), bind("c")), body], [pat("Nil"), [fallback(want)]])],
            defs: [enum_("Ev", ["Nil", []], ["Has", [["n", T("Int")], ["v", T(v.kind)]]])],
        })],
        ["tuple", (v, _, body) => ({ main: [let_("t", tup(none(), lit(v))), let_("c", at(id("t"), 1)), ...body] })],
        ["map_value", (v, _, body) => ({
            main: [let_("vs", call("map_values", call("map_set", call("map_new"), str("k"), lit(v)))), let_("c", call("array_get", id("vs"), int(0))), ...body],
        })],
        ["branch", (v, _, body) => ({ main: [let_("c", if_(raw(true), [lit(v)], [lit({ kind: v.kind, js: 99 })])), ...body] })],
    ];
    for (const kind of WIDE) {
        const add = (from: string, source: Source, label: string, use: Use): void => {
            const v = c.val(kind);
            const [want, body] = use(v);
            const { main: stmts, defs } = source(v, want, body);
            c.add(`${from}_${label}_${kind}`, want, stmts, defs);
        };
        for (const [from, source] of [...main, ...more]) {
            add(from, source, "interp", interpolate);
            add(from, source, "map", mapText);
        }
        for (const [from, source] of main) for (const [label, use] of deep) add(from, source, label, use);
        // The lambda captures the container and reads the 64-bit value inside.
        const v: Val = kind === "Int64" ? { kind, js: 42 } : c.val(kind);
        const containers: [string, N, () => N][] = [
            ["whole_tuple", tup(none(), lit(v)), () => at(id("c"), 1)],
            ["whole_values", call("map_values", call("map_set", call("map_new"), str("k"), lit(v))), () => call("array_get", id("c"), int(0))],
        ];
        for (const [from, value, read] of containers) {
            c.add(`${from}_interp_${kind}`, strVal(text(v)), [let_("c", value), let_("f", lam([], interp(read()))), call("f")]);
            c.add(`${from}_passed_${kind}`, strVal(text(v)), [let_("c", value), call("run", lam([], interp(read())))],
                [fn("run", [["f", { kind: "fn_type", params: [], effects: ["pure"], returnType: T("String") }]], T("String"), call("f"))]);
        }
    }
    return c.out;
}

// 8. `if` without `else` over a Void branch, with its Option<Void> value used.
function voidIfs(): Shape[] {
    const c = new ShapeClass("voidif", 8);
    const noop = fn("noop", [["b", T("Bytes")]], T("Void"), call("bytes_zero", id("b")));
    const bytes = (): N => let_("b", call("bytes_empty"));
    const uses: [string, (r: () => N, taken: boolean) => [Val, N[]]][] = [
        ["is_none", (r, t) => [{ kind: "Bool", js: !t }, [let_("r", r()), call("isNone", id("r"))]]],
        ["is_some", (r, t) => [{ kind: "Bool", js: t }, [call("isSome", r())]]],
        ["match", (r, t) => [{ kind: "Float", js: t ? 1.5 : 2.25 }, [let_("r", r()), match(id("r"), [pat("Some", wild()), [raw(1.5)]], [pat("None"), [raw(2.25)]])]]],
        ["tuple", (r, t) => [strVal(`${t} 0.5`), [let_("t", tup(r(), raw(0.5))), interp(call("isSome", at(id("t"), 0)), str(" "), at(id("t"), 1))]]],
        ["array", (r, t) => [{ kind: "Bool", js: t }, [let_("a", arr(r(), none())), call("isSome", call("array_get", id("a"), int(0)))]]],
        ["unused", (r) => [{ kind: "Float", js: 1.5 }, [let_("r", r()), raw(1.5)]]],
        ["statement", () => [{ kind: "Int64", js: 5_000_000_000 }, [r8(), raw(5_000_000_000, T("Int64"))]]],
    ];
    const r8 = (): N => if_(raw(true), [call("bytes_zero", id("b"))]);
    for (const [label, use] of uses) {
        for (const taken of [true, false]) {
            const forms: [string, () => N][] = [
                ["builtin", () => if_(raw(taken), [call("bytes_zero", id("b"))])],
                ["user", () => if_(op(taken ? "==" : "!=", call("bytes_length", id("b")), int(0)), [call("noop", id("b"))])],
            ];
            for (const [form, r] of forms) {
                const [want, body] = use(r, taken);
                c.add(`${label}_${form}_${taken}`, want, [bytes(), ...body], [noop]);
            }
        }
    }
    return c.out;
}

/** Every generated module, class by class, in a fixed order. */
export function generateShapes(): Shape[] {
    return [tuples, optionsAndResults, hostileNames, maps, lambdas, aliases, captures, voidIfs].flatMap((f) => f());
}

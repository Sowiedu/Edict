// =============================================================================
// Sound Fast QF-LRA / QF-LIA / Sign-Interval SMT Solver (Tier 1 before Z3)
// =============================================================================
// 100% SOUND for both UNSAT (proof) and SAT (verified model):
//   - Never returns false UNSAT (falls back to "unknown" → Z3 whenever unsure).
//   - Never returns false SAT (every SAT model is verified against all original
//     constraints using exact BigInt rational arithmetic).
//
// Techniques:
//   1. Defining equality substitution (eliminates `result == body`, let-bindings)
//   2. Boolean simplification + DNF branch splitting (ITE lifting, != split, Or)
//   3. Exact BigInt-rational Fourier-Motzkin linear elimination + back-substitution
//   4. Exact interval & sign arithmetic for non-linear `*`, `/`, `%` (e.g. safeDivide)
//   5. Targeted verified model search for fast counterexample extraction

import type { SolverContext, SmtModel, SmtSolver } from "../solver-context.js";
import {
    type Expr,
    type Sort,
    wrapExpr,
    unwrap,
    collectVariables,
    makeSortDescriptor,
} from "./types.js";

// =============================================================================
// Exact Rational Arithmetic (BigInt, always normalized with d > 0n)
// =============================================================================

interface Rat {
    readonly n: bigint;
    readonly d: bigint;
}

const RAT_ZERO: Rat = { n: 0n, d: 1n };
const RAT_ONE: Rat = { n: 1n, d: 1n };
const RAT_NEG_ONE: Rat = { n: -1n, d: 1n };

function gcdBig(a: bigint, b: bigint): bigint {
    a = a < 0n ? -a : a;
    b = b < 0n ? -b : b;
    while (b !== 0n) {
        const t = a % b;
        a = b;
        b = t;
    }
    return a === 0n ? 1n : a;
}

function mkRat(n: bigint, d: bigint = 1n): Rat {
    if (d === 0n) throw new Error("division by zero");
    if (n === 0n) return RAT_ZERO;
    if (d < 0n) {
        n = -n;
        d = -d;
    }
    const g = gcdBig(n, d);
    return { n: n / g, d: d / g };
}

function numToRat(v: number): Rat | null {
    if (!Number.isFinite(v)) return null;
    if (Number.isInteger(v)) return mkRat(BigInt(v), 1n);
    // Exact decimal representation for finite JS numbers (including scientific notation)
    const s = v.toString();
    const sciMatch = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
    if (sciMatch) {
        const sign = sciMatch[1] === "-" ? -1n : 1n;
        const intPart = sciMatch[2]!;
        const fracPart = sciMatch[3] ?? "";
        const exp = Number(sciMatch[4]!) - fracPart.length;
        if (Math.abs(exp) > 350) return null;
        const digits = BigInt(intPart + fracPart) * sign;
        if (exp >= 0) return mkRat(digits * (10n ** BigInt(exp)), 1n);
        return mkRat(digits, 10n ** BigInt(-exp));
    }
    const dot = s.indexOf(".");
    if (dot === -1) return mkRat(BigInt(s), 1n);
    const fracLen = s.length - dot - 1;
    const digits = s.slice(0, dot) + s.slice(dot + 1);
    return mkRat(BigInt(digits), 10n ** BigInt(fracLen));
}

function ratAdd(a: Rat, b: Rat): Rat { return mkRat(a.n * b.d + b.n * a.d, a.d * b.d); }
function ratSub(a: Rat, b: Rat): Rat { return mkRat(a.n * b.d - b.n * a.d, a.d * b.d); }
function ratMul(a: Rat, b: Rat): Rat { return mkRat(a.n * b.n, a.d * b.d); }
function ratDiv(a: Rat, b: Rat): Rat { return mkRat(a.n * b.d, a.d * b.n); }
function ratNeg(a: Rat): Rat { return { n: -a.n, d: a.d }; }
function ratCmp(a: Rat, b: Rat): number {
    const diff = a.n * b.d - b.n * a.d;
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}
function ratFloor(a: Rat): bigint {
    if (a.d === 1n) return a.n;
    const q = a.n / a.d;
    const r = a.n % a.d;
    return r < 0n ? q - 1n : q;
}
function ratCeil(a: Rat): bigint {
    if (a.d === 1n) return a.n;
    const q = a.n / a.d;
    const r = a.n % a.d;
    return r > 0n ? q + 1n : q;
}
function ratToString(a: Rat): string {
    if (a.d === 1n) return a.n.toString();
    // Exact decimal if denominator is 2^i * 5^j, otherwise rational "n/d"
    let d = a.d;
    let twos = 0, fives = 0;
    while (d % 2n === 0n) { d /= 2n; twos++; }
    while (d % 5n === 0n) { d /= 5n; fives++; }
    if (d === 1n) {
        const scale = Math.max(twos, fives);
        const mult = (2n ** BigInt(scale - twos)) * (5n ** BigInt(scale - fives));
        const scaled = (a.n < 0n ? -a.n : a.n) * mult;
        const sign = a.n < 0n ? "-" : "";
        const str = scaled.toString().padStart(scale + 1, "0");
        return `${sign}${str.slice(0, str.length - scale)}.${str.slice(str.length - scale)}`;
    }
    return `${a.n}/${a.d}`;
}

// =============================================================================
// Linear Forms & Fourier-Motzkin Inequalities
// =============================================================================

/** Linear expression: constant + Σ coeffs[v] * v */
interface LinExpr {
    readonly constant: Rat;
    readonly coeffs: Map<string, Rat>; // non-zero coefficients only
}

/** Linear inequality: lhs <= rhs (or lhs < rhs when strict === true) represented as Σ c_i x_i <(=) bound */
interface LinIneq {
    readonly coeffs: Map<string, Rat>;
    readonly bound: Rat;
    readonly strict: boolean;
}

function linConst(r: Rat): LinExpr { return { constant: r, coeffs: new Map() }; }
function linVar(name: string): LinExpr { return { constant: RAT_ZERO, coeffs: new Map([[name, RAT_ONE]]) }; }

function linAdd(a: LinExpr, b: LinExpr, sign: 1 | -1 = 1): LinExpr {
    const coeffs = new Map(a.coeffs);
    for (const [k, v] of b.coeffs) {
        const prev = coeffs.get(k) ?? RAT_ZERO;
        const next = sign === 1 ? ratAdd(prev, v) : ratSub(prev, v);
        if (next.n === 0n) coeffs.delete(k);
        else coeffs.set(k, next);
    }
    return {
        constant: sign === 1 ? ratAdd(a.constant, b.constant) : ratSub(a.constant, b.constant),
        coeffs,
    };
}

function linScale(a: LinExpr, s: Rat): LinExpr {
    if (s.n === 0n) return linConst(RAT_ZERO);
    const coeffs = new Map<string, Rat>();
    for (const [k, v] of a.coeffs) {
        coeffs.set(k, ratMul(v, s));
    }
    return { constant: ratMul(a.constant, s), coeffs };
}

/** Extract linear form from Expr, or return null if non-linear. */
function toLinear(e: Expr): LinExpr | null {
    switch (e.tag) {
        case "int_const":
        case "real_const": {
            const r = numToRat(e.value);
            return r ? linConst(r) : null;
        }
        case "int_var":
        case "real_var":
            return linVar(e.name);
        case "unop": {
            const inner = toLinear(e.operand);
            return inner ? linScale(inner, RAT_NEG_ONE) : null;
        }
        case "binop": {
            const l = toLinear(e.left);
            const r = toLinear(e.right);
            if (!l || !r) return null;
            if (e.op === "add") return linAdd(l, r, 1);
            if (e.op === "sub") return linAdd(l, r, -1);
            if (e.op === "mul") {
                if (l.coeffs.size === 0) return linScale(r, l.constant);
                if (r.coeffs.size === 0) return linScale(l, r.constant);
                return null;
            }
            if (e.op === "div") {
                // Only Real division by non-zero constant is linear (Int div truncates/floors!)
                if (e.sort === "Real" && r.coeffs.size === 0 && r.constant.n !== 0n) {
                    return linScale(l, ratDiv(RAT_ONE, r.constant));
                }
                return null;
            }
            return null;
        }
        default:
            return null;
    }
}

/** Check if a single 0-variable inequality is a contradiction (unsat). */
function isContradiction(ineq: LinIneq): boolean {
    if (ineq.coeffs.size > 0) return false;
    // 0 < bound  => false if bound <= 0
    // 0 <= bound => false if bound < 0
    return ineq.strict ? ineq.bound.n <= 0n : ineq.bound.n < 0n;
}

/** Check if a 1-variable inequality on an Int variable has no integer solution. */
function checkSingleIntIneqUnsat(ineqs: LinIneq[], sorts: Map<string, Sort>): boolean {
    const bounds = new Map<string, { lo?: bigint; hi?: bigint }>();
    for (const iq of ineqs) {
        if (iq.coeffs.size !== 1) continue;
        const first = iq.coeffs.entries().next().value;
        if (!first) continue;
        const [v, c] = first;
        if (sorts.get(v) !== "Int") continue;
        const entry = bounds.get(v) ?? {};
        if (c.n > 0n) {
            // c*v <= b  => v <= b/c
            const rhs = ratDiv(iq.bound, c);
            const hi = iq.strict ? (rhs.d === 1n ? rhs.n - 1n : ratFloor(rhs)) : ratFloor(rhs);
            if (entry.hi === undefined || hi < entry.hi) entry.hi = hi;
        } else {
            // c*v <= b (c < 0) => v >= b/c
            const rhs = ratDiv(iq.bound, c);
            const lo = iq.strict ? (rhs.d === 1n ? rhs.n + 1n : ratCeil(rhs)) : ratCeil(rhs);
            if (entry.lo === undefined || lo > entry.lo) entry.lo = lo;
        }
        bounds.set(v, entry);
        if (entry.lo !== undefined && entry.hi !== undefined && entry.lo > entry.hi) {
            return true;
        }
    }
    return false;
}

interface NormalizedLinIneq {
    readonly ineq: LinIneq;
    readonly key: string;
    readonly negKey: string;
}

/**
 * Normalize a non-empty linear inequality by multiplying by positive LCM/GCD so
 * every coefficient is a coprime integer (`d === 1n`). When all variables are
 * Int-sorted, tightens the RHS to an exact integer upper bound (`strict = false`).
 * Returns canonical keys for deduplication and opposite-vector contradiction checks.
 */
function normalizeLinIneq(iq: LinIneq, sorts: Map<string, Sort>): NormalizedLinIneq {
    const keys = [...iq.coeffs.keys()].sort();
    let lcmDen = 1n;
    for (const k of keys) {
        const d = iq.coeffs.get(k)!.d;
        lcmDen = (lcmDen / gcdBig(lcmDen, d)) * d;
    }

    const intNums: bigint[] = [];
    let gcdNum = 0n;
    for (const k of keys) {
        const c = iq.coeffs.get(k)!;
        const num = (c.n * lcmDen) / c.d;
        intNums.push(num);
        const absNum = num < 0n ? -num : num;
        gcdNum = gcdNum === 0n ? absNum : gcdBig(gcdNum, absNum);
    }
    if (gcdNum === 0n) gcdNum = 1n;

    const scale = mkRat(lcmDen, gcdNum); // strictly > 0
    const coeffs = new Map<string, Rat>();
    const keyParts: string[] = [];
    const negKeyParts: string[] = [];
    let allInt = true;

    for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        const scaledNum = intNums[i]! / gcdNum;
        coeffs.set(k, mkRat(scaledNum, 1n));
        keyParts.push(`${k}:${scaledNum}`);
        negKeyParts.push(`${k}:${-scaledNum}`);
        if (sorts.get(k) !== "Int") allInt = false;
    }

    let bound = ratMul(iq.bound, scale);
    let strict = iq.strict;
    if (allInt) {
        if (strict) {
            bound = mkRat(bound.d === 1n ? bound.n - 1n : ratFloor(bound), 1n);
            strict = false;
        } else if (bound.d !== 1n) {
            bound = mkRat(ratFloor(bound), 1n);
        }
    }

    return {
        ineq: { coeffs, bound, strict },
        key: keyParts.join(","),
        negKey: negKeyParts.join(","),
    };
}

/**
 * Insert a normalized inequality into a canonical bound map.
 * Returns "unsat" on immediate contradiction with the opposite vector,
 * "added" if strictly tighter or new, or "redundant" if already subsumed.
 */
function insertNormalizedIneq(
    map: Map<string, { ineq: LinIneq; negKey: string }>,
    norm: NormalizedLinIneq,
): "unsat" | "added" | "redundant" {
    const opp = map.get(norm.negKey);
    if (opp) {
        const sum = ratAdd(norm.ineq.bound, opp.ineq.bound);
        if ((norm.ineq.strict || opp.ineq.strict) ? sum.n <= 0n : sum.n < 0n) {
            return "unsat";
        }
    }
    const existing = map.get(norm.key);
    if (existing) {
        const cmp = ratCmp(norm.ineq.bound, existing.ineq.bound);
        const isTighter = cmp < 0 || (cmp === 0 && norm.ineq.strict && !existing.ineq.strict);
        if (!isTighter) return "redundant";
    }
    map.set(norm.key, { ineq: norm.ineq, negKey: norm.negKey });
    return "added";
}

interface FMResult {
    status: "unsat" | "feasible" | "aborted";
    /** Elimination trace (in reverse order) for back-substitution if feasible. */
    trace?: { variable: string; ineqs: LinIneq[] }[];
    /** Derived 1-variable bounds collected along the way (useful for interval analysis). */
    singleVarIneqs: LinIneq[];
}

const MAX_FM_INEQS = 512;

/**
 * Exact Fourier-Motzkin elimination over BigInt rationals with canonical
 * GCD/LCM normalization and per-step deduplication.
 * Sound for UNSAT on both Real and Int systems.
 */
function runFourierMotzkin(initial: LinIneq[], sorts: Map<string, Sort>): FMResult {
    const initMap = new Map<string, { ineq: LinIneq; negKey: string }>();
    const singleVarIneqs: LinIneq[] = [];

    for (const iq of initial) {
        if (isContradiction(iq)) return { status: "unsat", singleVarIneqs };
        if (iq.coeffs.size === 0) continue; // tautology 0 <= positive
        const norm = normalizeLinIneq(iq, sorts);
        const status = insertNormalizedIneq(initMap, norm);
        if (status === "unsat") return { status: "unsat", singleVarIneqs };
        if (status === "added" && norm.ineq.coeffs.size === 1) {
            singleVarIneqs.push(norm.ineq);
        }
    }

    if (checkSingleIntIneqUnsat(singleVarIneqs, sorts)) {
        return { status: "unsat", singleVarIneqs };
    }

    let current: LinIneq[] = [...initMap.values()].map(e => e.ineq);
    const trace: { variable: string; ineqs: LinIneq[] }[] = [];

    while (true) {
        // Collect remaining variables
        const varCounts = new Map<string, { pos: number; neg: number }>();
        for (const iq of current) {
            for (const [v, c] of iq.coeffs) {
                const cnt = varCounts.get(v) ?? { pos: 0, neg: 0 };
                if (c.n > 0n) cnt.pos++;
                else cnt.neg++;
                varCounts.set(v, cnt);
            }
        }
        if (varCounts.size === 0) {
            return { status: "feasible", trace, singleVarIneqs };
        }

        // Pick variable to eliminate: prefer Real variables before Int variables
        // (LIRA real-first elimination projects onto pure Int constraints for exact
        // integer tightening and guarantees dense Real back-substitution), breaking
        // ties by minimum pos * neg growth.
        let bestVar = "";
        let bestIsReal = false;
        let bestCost = Infinity;
        for (const [v, cnt] of varCounts) {
            const isReal = sorts.get(v) === "Real";
            const cost = cnt.pos * cnt.neg;
            if (
                bestVar === "" ||
                (isReal && !bestIsReal) ||
                (isReal === bestIsReal && cost < bestCost)
            ) {
                bestVar = v;
                bestIsReal = isReal;
                bestCost = cost;
            }
        }

        trace.push({ variable: bestVar, ineqs: current });

        const pos: LinIneq[] = [];
        const neg: LinIneq[] = [];
        const nextMap = new Map<string, { ineq: LinIneq; negKey: string }>();

        for (const iq of current) {
            const c = iq.coeffs.get(bestVar);
            if (!c) {
                const norm = normalizeLinIneq(iq, sorts);
                if (insertNormalizedIneq(nextMap, norm) === "unsat") {
                    return { status: "unsat", singleVarIneqs };
                }
            } else if (c.n > 0n) {
                pos.push(iq);
            } else {
                neg.push(iq);
            }
        }

        for (const p of pos) {
            const cp = p.coeffs.get(bestVar)!; // > 0
            for (const n of neg) {
                const cn = ratNeg(n.coeffs.get(bestVar)!); // > 0
                // Combine: cn * p + cp * n eliminates bestVar
                const coeffs = new Map<string, Rat>();
                for (const [v, c] of p.coeffs) {
                    if (v === bestVar) continue;
                    coeffs.set(v, ratMul(c, cn));
                }
                for (const [v, c] of n.coeffs) {
                    if (v === bestVar) continue;
                    const prev = coeffs.get(v) ?? RAT_ZERO;
                    const sum = ratAdd(prev, ratMul(c, cp));
                    if (sum.n === 0n) coeffs.delete(v);
                    else coeffs.set(v, sum);
                }
                const bound = ratAdd(ratMul(p.bound, cn), ratMul(n.bound, cp));
                const strict = p.strict || n.strict;

                const combined: LinIneq = { coeffs, bound, strict };
                if (isContradiction(combined)) {
                    return { status: "unsat", singleVarIneqs };
                }
                if (coeffs.size === 0) continue; // tautology

                const norm = normalizeLinIneq(combined, sorts);
                const status = insertNormalizedIneq(nextMap, norm);
                if (status === "unsat") {
                    return { status: "unsat", singleVarIneqs };
                }
                if (status === "added" && norm.ineq.coeffs.size === 1) {
                    singleVarIneqs.push(norm.ineq);
                }
                if (nextMap.size > MAX_FM_INEQS) {
                    return { status: "aborted", singleVarIneqs };
                }
            }
        }

        if (checkSingleIntIneqUnsat(singleVarIneqs, sorts)) {
            return { status: "unsat", singleVarIneqs };
        }

        current = [...nextMap.values()].map(e => e.ineq);
    }
}

/**
 * Back-substitute a feasible Fourier-Motzkin trace to produce a concrete model.
 * Returns null if an integer variable has no integer point inside its interval.
 */
function backSubstituteFM(
    trace: { variable: string; ineqs: LinIneq[] }[],
    sorts: Map<string, Sort>,
): Map<string, Rat> | null {
    const model = new Map<string, Rat>();

    for (let i = trace.length - 1; i >= 0; i--) {
        const { variable, ineqs } = trace[i]!;
        let lo: { val: Rat; strict: boolean } | null = null;
        let hi: { val: Rat; strict: boolean } | null = null;

        for (const iq of ineqs) {
            const c = iq.coeffs.get(variable);
            if (!c) continue;
            // Compute rest = Σ_{u != variable} coeffs[u] * model[u]
            let rest = RAT_ZERO;
            let ready = true;
            for (const [u, cu] of iq.coeffs) {
                if (u === variable) continue;
                const mv = model.get(u);
                if (!mv) { ready = false; break; }
                rest = ratAdd(rest, ratMul(cu, mv));
            }
            if (!ready) continue;
            const rhs = ratDiv(ratSub(iq.bound, rest), c);
            if (c.n > 0n) {
                // variable <(=) rhs
                if (!hi) hi = { val: rhs, strict: iq.strict };
                else {
                    const cmp = ratCmp(rhs, hi.val);
                    if (cmp < 0 || (cmp === 0 && iq.strict && !hi.strict)) {
                        hi = { val: rhs, strict: iq.strict };
                    }
                }
            } else {
                // variable >(=) rhs
                if (!lo) lo = { val: rhs, strict: iq.strict };
                else {
                    const cmp = ratCmp(rhs, lo.val);
                    if (cmp > 0 || (cmp === 0 && iq.strict && !lo.strict)) {
                        lo = { val: rhs, strict: iq.strict };
                    }
                }
            }
        }

        const isInt = sorts.get(variable) === "Int";
        if (isInt) {
            const minInt = lo
                ? (lo.strict ? (lo.val.d === 1n ? lo.val.n + 1n : ratCeil(lo.val)) : ratCeil(lo.val))
                : null;
            const maxInt = hi
                ? (hi.strict ? (hi.val.d === 1n ? hi.val.n - 1n : ratFloor(hi.val)) : ratFloor(hi.val))
                : null;
            if (minInt !== null && maxInt !== null) {
                if (minInt > maxInt) return null;
                model.set(variable, mkRat(minInt <= 0n && 0n <= maxInt ? 0n : minInt));
            } else if (minInt !== null) {
                model.set(variable, mkRat(minInt <= 0n ? 0n : minInt));
            } else if (maxInt !== null) {
                model.set(variable, mkRat(maxInt >= 0n ? 0n : maxInt));
            } else {
                model.set(variable, RAT_ZERO);
            }
        } else {
            if (lo && hi) {
                const cmp = ratCmp(lo.val, hi.val);
                if (cmp > 0 || (cmp === 0 && (lo.strict || hi.strict))) return null;
                if (cmp === 0) model.set(variable, lo.val);
                else model.set(variable, ratDiv(ratAdd(lo.val, hi.val), mkRat(2n)));
            } else if (lo) {
                model.set(variable, lo.strict ? ratAdd(lo.val, RAT_ONE) : lo.val);
            } else if (hi) {
                model.set(variable, hi.strict ? ratSub(hi.val, RAT_ONE) : hi.val);
            } else {
                model.set(variable, RAT_ZERO);
            }
        }
    }

    return model;
}

// =============================================================================
// Exact Interval & Sign Arithmetic (for Non-Linear `*`, `/`, `%`)
// =============================================================================

interface Interval {
    /** null means -infinity */
    readonly lo: Rat | null;
    readonly loOpen: boolean;
    /** null means +infinity */
    readonly hi: Rat | null;
    readonly hiOpen: boolean;
}

const IV_ALL: Interval = { lo: null, loOpen: true, hi: null, hiOpen: true };

function ivPoint(r: Rat): Interval {
    return { lo: r, loOpen: false, hi: r, hiOpen: false };
}

function ivEmpty(iv: Interval): boolean {
    if (iv.lo === null || iv.hi === null) return false;
    const c = ratCmp(iv.lo, iv.hi);
    return c > 0 || (c === 0 && (iv.loOpen || iv.hiOpen));
}

function ivIntersect(a: Interval, b: Interval): Interval {
    let lo = a.lo, loOpen = a.loOpen;
    if (b.lo !== null) {
        if (lo === null) { lo = b.lo; loOpen = b.loOpen; }
        else {
            const c = ratCmp(b.lo, lo);
            if (c > 0) { lo = b.lo; loOpen = b.loOpen; }
            else if (c === 0) { loOpen = loOpen || b.loOpen; }
        }
    }
    let hi = a.hi, hiOpen = a.hiOpen;
    if (b.hi !== null) {
        if (hi === null) { hi = b.hi; hiOpen = b.hiOpen; }
        else {
            const c = ratCmp(b.hi, hi);
            if (c < 0) { hi = b.hi; hiOpen = b.hiOpen; }
            else if (c === 0) { hiOpen = hiOpen || b.hiOpen; }
        }
    }
    return { lo, loOpen, hi, hiOpen };
}

function ivNeg(a: Interval): Interval {
    return {
        lo: a.hi ? ratNeg(a.hi) : null,
        loOpen: a.hiOpen,
        hi: a.lo ? ratNeg(a.lo) : null,
        hiOpen: a.loOpen,
    };
}

function ivAdd(a: Interval, b: Interval): Interval {
    return {
        lo: a.lo && b.lo ? ratAdd(a.lo, b.lo) : null,
        loOpen: a.lo && b.lo ? (a.loOpen || b.loOpen) : true,
        hi: a.hi && b.hi ? ratAdd(a.hi, b.hi) : null,
        hiOpen: a.hi && b.hi ? (a.hiOpen || b.hiOpen) : true,
    };
}

function ivSub(a: Interval, b: Interval): Interval {
    return ivAdd(a, ivNeg(b));
}

function ivIsStrictlyPos(a: Interval): boolean {
    return a.lo !== null && (a.lo.n > 0n || (a.lo.n === 0n && a.loOpen));
}
function ivIsNonNeg(a: Interval): boolean {
    return a.lo !== null && a.lo.n >= 0n;
}
function ivIsStrictlyNeg(a: Interval): boolean {
    return a.hi !== null && (a.hi.n < 0n || (a.hi.n === 0n && a.hiOpen));
}
function ivIsNonPos(a: Interval): boolean {
    return a.hi !== null && a.hi.n <= 0n;
}

function ivMul(a: Interval, b: Interval): Interval {
    // Bounded exact 4-corner product when both intervals are finite
    if (a.lo && a.hi && b.lo && b.hi) {
        const corners: { val: Rat; open: boolean }[] = [
            { val: ratMul(a.lo, b.lo), open: (a.lo.n !== 0n && b.lo.n !== 0n) ? (a.loOpen || b.loOpen) : false },
            { val: ratMul(a.lo, b.hi), open: (a.lo.n !== 0n && b.hi.n !== 0n) ? (a.loOpen || b.hiOpen) : false },
            { val: ratMul(a.hi, b.lo), open: (a.hi.n !== 0n && b.lo.n !== 0n) ? (a.hiOpen || b.loOpen) : false },
            { val: ratMul(a.hi, b.hi), open: (a.hi.n !== 0n && b.hi.n !== 0n) ? (a.hiOpen || b.hiOpen) : false },
        ];
        let min = corners[0]!;
        let max = corners[0]!;
        for (const c of corners.slice(1)) {
            const cmpMin = ratCmp(c.val, min.val);
            if (cmpMin < 0 || (cmpMin === 0 && !c.open)) min = c;
            const cmpMax = ratCmp(c.val, max.val);
            if (cmpMax > 0 || (cmpMax === 0 && !c.open)) max = c;
        }
        return { lo: min.val, loOpen: min.open, hi: max.val, hiOpen: max.open };
    }
    // Sign rules for unbounded intervals
    if (ivIsStrictlyPos(a) && ivIsStrictlyPos(b)) return { lo: RAT_ZERO, loOpen: true, hi: null, hiOpen: true };
    if (ivIsStrictlyNeg(a) && ivIsStrictlyNeg(b)) return { lo: RAT_ZERO, loOpen: true, hi: null, hiOpen: true };
    if (ivIsStrictlyPos(a) && ivIsStrictlyNeg(b)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: true };
    if (ivIsStrictlyNeg(a) && ivIsStrictlyPos(b)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: true };
    if (ivIsNonNeg(a) && ivIsNonNeg(b)) return { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
    if (ivIsNonPos(a) && ivIsNonPos(b)) return { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
    if (ivIsNonNeg(a) && ivIsNonPos(b)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false };
    if (ivIsNonPos(a) && ivIsNonNeg(b)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false };
    return IV_ALL;
}

function ivDiv(a: Interval, b: Interval, isInt: boolean): Interval {
    if (ivIsStrictlyPos(b)) {
        if (isInt) {
            // Truncated-toward-zero integer division (matches Edict/WASM i32.div_s / i64.div_s):
            // a >= 0, b > 0 => trunc(a / b) >= 0; a <= 0, b > 0 => trunc(a / b) <= 0
            if (ivIsNonNeg(a)) return { lo: RAT_ZERO, loOpen: false, hi: a.hi && b.lo && b.lo.n > 0n ? mkRat(ratFloor(ratDiv(a.hi, b.lo))) : null, hiOpen: !(a.hi && b.lo && b.lo.n > 0n) };
            if (ivIsNonPos(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false };
            return IV_ALL;
        }
        // Real division: b > 0
        if (ivIsStrictlyPos(a)) return { lo: RAT_ZERO, loOpen: true, hi: null, hiOpen: true };
        if (ivIsNonNeg(a)) return { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
        if (ivIsStrictlyNeg(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: true };
        if (ivIsNonPos(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false };
    }
    if (ivIsStrictlyNeg(b)) {
        if (isInt) {
            if (ivIsNonNeg(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false };
            if (ivIsNonPos(a)) return { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
            return IV_ALL;
        }
        if (ivIsStrictlyPos(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: true };
        if (ivIsNonNeg(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false };
        if (ivIsStrictlyNeg(a)) return { lo: RAT_ZERO, loOpen: true, hi: null, hiOpen: true };
        if (ivIsNonPos(a)) return { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
    }
    return IV_ALL;
}

function evalInterval(expr: Expr, env: Map<string, Interval>): Interval {
    switch (expr.tag) {
        case "int_const":
        case "real_const": {
            const r = numToRat(expr.value);
            return r ? ivPoint(r) : IV_ALL;
        }
        case "int_var":
        case "real_var":
            return env.get(expr.name) ?? IV_ALL;
        case "unop":
            return ivNeg(evalInterval(expr.operand, env));
        case "binop": {
            // Special case: x * x >= 0!
            if (
                expr.op === "mul"
                && (expr.left.tag === "int_var" || expr.left.tag === "real_var")
                && expr.left.tag === expr.right.tag
                && expr.left.name === expr.right.name
            ) {
                const base = evalInterval(expr.left, env);
                if (ivIsStrictlyPos(base) || ivIsStrictlyNeg(base)) {
                    return { lo: RAT_ZERO, loOpen: true, hi: null, hiOpen: true };
                }
                return { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
            }
            const l = evalInterval(expr.left, env);
            const r = evalInterval(expr.right, env);
            switch (expr.op) {
                case "add": return ivAdd(l, r);
                case "sub": return ivSub(l, r);
                case "mul": return ivMul(l, r);
                case "div": return ivDiv(l, r, expr.sort === "Int");
                case "mod": {
                    // Z3 Euclidean mod: if r is constant c != 0, 0 <= mod(a, c) < |c|
                    if (r.lo && r.hi && ratCmp(r.lo, r.hi) === 0 && r.lo.d === 1n && r.lo.n !== 0n) {
                        const absC = r.lo.n < 0n ? -r.lo.n : r.lo.n;
                        return { lo: RAT_ZERO, loOpen: false, hi: mkRat(absC - 1n), hiOpen: false };
                    }
                    return IV_ALL;
                }
            }
        }
        default:
            return IV_ALL;
    }
}

/** Check if an atomic comparison contradicts interval bounds. */
function checkIntervalUnsat(atoms: Expr[], singleVarIneqs: LinIneq[]): boolean {
    const env = new Map<string, Interval>();

    // Seed intervals from 1-variable inequalities
    for (const iq of singleVarIneqs) {
        if (iq.coeffs.size !== 1) continue;
        const first = iq.coeffs.entries().next().value;
        if (!first) continue;
        const [v, c] = first;
        const rhs = ratDiv(iq.bound, c);
        const bound: Interval = c.n > 0n
            ? { lo: null, loOpen: true, hi: rhs, hiOpen: iq.strict }
            : { lo: rhs, loOpen: iq.strict, hi: null, hiOpen: true };
        const cur = env.get(v) ?? IV_ALL;
        const next = ivIntersect(cur, bound);
        if (ivEmpty(next)) return true;
        env.set(v, next);
    }

    // Check every atom against propagated intervals
    for (const atom of atoms) {
        if (atom.tag === "cmp") {
            const diff = ivSub(evalInterval(atom.left, env), evalInterval(atom.right, env));
            const req: Interval =
                atom.op === "lt" ? { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: true }
                : atom.op === "le" ? { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false }
                : atom.op === "gt" ? { lo: RAT_ZERO, loOpen: true, hi: null, hiOpen: true }
                : { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
            if (ivEmpty(ivIntersect(diff, req))) return true;
        } else if (atom.tag === "eq") {
            const diff = ivSub(evalInterval(atom.left, env), evalInterval(atom.right, env));
            if (ivEmpty(ivIntersect(diff, ivPoint(RAT_ZERO)))) return true;
        }
    }

    return false;
}

// =============================================================================
// AST Substitution, Simplification & DNF Splitting
// =============================================================================

function occursIn(varName: string, expr: Expr): boolean {
    switch (expr.tag) {
        case "int_var":
        case "real_var":
        case "bool_var":
            return expr.name === varName;
        case "binop": return occursIn(varName, expr.left) || occursIn(varName, expr.right);
        case "unop": return occursIn(varName, expr.operand);
        case "cmp":
        case "eq":
        case "neq":
            return occursIn(varName, expr.left) || occursIn(varName, expr.right);
        case "bool_binop": return expr.args.some(a => occursIn(varName, a));
        case "bool_not": return occursIn(varName, expr.operand);
        case "ite":
            return occursIn(varName, expr.cond) || occursIn(varName, expr.thenExpr) || occursIn(varName, expr.elseExpr);
        default:
            return false;
    }
}

function substituteExpr(expr: Expr, varName: string, replacement: Expr): Expr {
    switch (expr.tag) {
        case "int_var":
        case "real_var":
        case "bool_var":
            return expr.name === varName ? replacement : expr;
        case "binop":
            return { ...expr, left: substituteExpr(expr.left, varName, replacement), right: substituteExpr(expr.right, varName, replacement) };
        case "unop":
            return { ...expr, operand: substituteExpr(expr.operand, varName, replacement) };
        case "cmp":
            return { ...expr, left: substituteExpr(expr.left, varName, replacement), right: substituteExpr(expr.right, varName, replacement) };
        case "eq":
            return { ...expr, left: substituteExpr(expr.left, varName, replacement), right: substituteExpr(expr.right, varName, replacement) };
        case "neq":
            return { ...expr, left: substituteExpr(expr.left, varName, replacement), right: substituteExpr(expr.right, varName, replacement) };
        case "bool_binop":
            return { ...expr, args: expr.args.map(a => substituteExpr(a, varName, replacement)) };
        case "bool_not":
            return { ...expr, operand: substituteExpr(expr.operand, varName, replacement) };
        case "ite":
            return {
                ...expr,
                cond: substituteExpr(expr.cond, varName, replacement),
                thenExpr: substituteExpr(expr.thenExpr, varName, replacement),
                elseExpr: substituteExpr(expr.elseExpr, varName, replacement),
            };
        default:
            return expr;
    }
}

function isBoolExpr(e: Expr): boolean {
    switch (e.tag) {
        case "bool_const":
        case "bool_var":
        case "bool_not":
        case "bool_binop":
        case "cmp":
        case "eq":
        case "neq":
            return true;
        case "ite":
            return isBoolExpr(e.thenExpr);
        default:
            return false;
    }
}

function mkBoolAnd(args: Expr[]): Expr {
    const flat: Expr[] = [];
    for (const a of args) {
        if (a.tag === "bool_const") {
            if (!a.value) return { tag: "bool_const", value: false };
            continue;
        }
        if (a.tag === "bool_binop" && a.op === "and") {
            for (const sub of a.args) flat.push(sub);
        } else {
            flat.push(a);
        }
    }
    if (flat.length === 0) return { tag: "bool_const", value: true };
    if (flat.length === 1) return flat[0]!;
    return { tag: "bool_binop", op: "and", args: flat };
}

function mkBoolOr(args: Expr[]): Expr {
    const flat: Expr[] = [];
    for (const a of args) {
        if (a.tag === "bool_const") {
            if (a.value) return { tag: "bool_const", value: true };
            continue;
        }
        if (a.tag === "bool_binop" && a.op === "or") {
            for (const sub of a.args) flat.push(sub);
        } else {
            flat.push(a);
        }
    }
    if (flat.length === 0) return { tag: "bool_const", value: false };
    if (flat.length === 1) return flat[0]!;
    return { tag: "bool_binop", op: "or", args: flat };
}

/** Push negations inward (NNF), desugar implies & Bool eq/neq, and fold Bool constants. */
function toNNF(expr: Expr, negated: boolean = false): Expr {
    switch (expr.tag) {
        case "bool_const":
            return { tag: "bool_const", value: negated ? !expr.value : expr.value };
        case "bool_var":
            return negated ? { tag: "bool_not", operand: expr } : expr;
        case "bool_not":
            return toNNF(expr.operand, !negated);
        case "bool_binop": {
            if (expr.op === "implies") {
                const a = expr.args[0]!;
                const b = expr.args[1]!;
                if (negated) {
                    // !(a => b)  ===  a && !b
                    return mkBoolAnd([toNNF(a, false), toNNF(b, true)]);
                }
                return mkBoolOr([toNNF(a, true), toNNF(b, false)]);
            }
            if (expr.op === "and") {
                const mapped = expr.args.map(a => toNNF(a, negated));
                return negated ? mkBoolOr(mapped) : mkBoolAnd(mapped);
            }
            // or
            const mapped = expr.args.map(a => toNNF(a, negated));
            return negated ? mkBoolAnd(mapped) : mkBoolOr(mapped);
        }
        case "cmp": {
            if (!negated) return expr;
            const flipped: Record<string, "lt" | "gt" | "le" | "ge"> = {
                lt: "ge", ge: "lt", gt: "le", le: "gt",
            };
            return { tag: "cmp", op: flipped[expr.op]!, left: expr.left, right: expr.right };
        }
        case "eq":
        case "neq": {
            const isEq = (expr.tag === "eq") !== negated;
            if (isBoolExpr(expr.left) || isBoolExpr(expr.right)) {
                // Desugar Boolean equality/inequality cleanly into NNF
                if (expr.left.tag === "bool_const") {
                    return toNNF(expr.right, expr.left.value ? !isEq : isEq);
                }
                if (expr.right.tag === "bool_const") {
                    return toNNF(expr.left, expr.right.value ? !isEq : isEq);
                }
                if (isEq) {
                    return mkBoolOr([
                        mkBoolAnd([toNNF(expr.left, false), toNNF(expr.right, false)]),
                        mkBoolAnd([toNNF(expr.left, true), toNNF(expr.right, true)]),
                    ]);
                }
                return mkBoolOr([
                    mkBoolAnd([toNNF(expr.left, false), toNNF(expr.right, true)]),
                    mkBoolAnd([toNNF(expr.left, true), toNNF(expr.right, false)]),
                ]);
            }
            return isEq
                ? { tag: "eq", left: expr.left, right: expr.right }
                : { tag: "neq", left: expr.left, right: expr.right };
        }
        case "ite":
            // Bool-valued ITE: (cond && then) || (!cond && else)
            return mkBoolOr([
                mkBoolAnd([toNNF(expr.cond, false), toNNF(expr.thenExpr, negated)]),
                mkBoolAnd([toNNF(expr.cond, true), toNNF(expr.elseExpr, negated)]),
            ]);
        default:
            return negated ? { tag: "bool_not", operand: expr } : expr;
    }
}

/** Find the first `ite` sub-expression inside a numeric expression. */
function findFirstIte(expr: Expr): Extract<Expr, { tag: "ite" }> | null {
    switch (expr.tag) {
        case "ite": return expr;
        case "binop": return findFirstIte(expr.left) ?? findFirstIte(expr.right);
        case "unop": return findFirstIte(expr.operand);
        case "cmp":
        case "eq":
        case "neq":
            return findFirstIte(expr.left) ?? findFirstIte(expr.right);
        default:
            return null;
    }
}

function replaceFirstIte(expr: Expr, target: Expr, replacement: Expr): Expr {
    if (expr === target) return replacement;
    switch (expr.tag) {
        case "binop": {
            const nl = replaceFirstIte(expr.left, target, replacement);
            if (nl !== expr.left) return { ...expr, left: nl };
            const nr = replaceFirstIte(expr.right, target, replacement);
            if (nr !== expr.right) return { ...expr, right: nr };
            return expr;
        }
        case "unop": {
            const no = replaceFirstIte(expr.operand, target, replacement);
            return no !== expr.operand ? { ...expr, operand: no } : expr;
        }
        case "cmp":
        case "eq":
        case "neq": {
            const nl = replaceFirstIte(expr.left, target, replacement);
            if (nl !== expr.left) return { ...expr, left: nl };
            const nr = replaceFirstIte(expr.right, target, replacement);
            if (nr !== expr.right) return { ...expr, right: nr };
            return expr;
        }
        default:
            return expr;
    }
}

const MAX_DNF_BRANCHES = 512;
const MAX_EXPLORE_STEPS = 8192;
const MAX_BOOL_SPLITS = 8;

interface BranchState {
    boolAssign: Map<string, boolean>;
    linBounds: Map<string, { ineq: LinIneq; negKey: string }>;
    atoms: Expr[];
    hasNonLinear: boolean;
}

function createEmptyBranchState(): BranchState {
    return {
        boolAssign: new Map(),
        linBounds: new Map(),
        atoms: [],
        hasNonLinear: false,
    };
}

function cloneBranchState(s: BranchState): BranchState {
    return {
        boolAssign: new Map(s.boolAssign),
        linBounds: new Map(s.linBounds),
        atoms: [...s.atoms],
        hasNonLinear: s.hasNonLinear,
    };
}

/**
 * Add an ITE-free atomic constraint to a branch state, pruning immediately
 * on boolean conflicts, constant numeric contradictions, or opposite linear bounds.
 */
function addAtomToBranch(
    state: BranchState,
    atom: Expr,
    sorts: Map<string, Sort>,
): "ok" | "unsat" {
    if (atom.tag === "bool_const") {
        return atom.value ? "ok" : "unsat";
    }
    if (atom.tag === "bool_var") {
        if (state.boolAssign.get(atom.name) === false) return "unsat";
        state.boolAssign.set(atom.name, true);
        return "ok";
    }
    if (atom.tag === "bool_not" && atom.operand.tag === "bool_var") {
        if (state.boolAssign.get(atom.operand.name) === true) return "unsat";
        state.boolAssign.set(atom.operand.name, false);
        return "ok";
    }

    if (atom.tag === "cmp") {
        const l = toLinear(atom.left);
        const r = toLinear(atom.right);
        if (!l || !r) {
            state.hasNonLinear = true;
            state.atoms.push(atom);
            return "ok";
        }
        let diff: LinExpr;
        let strict: boolean;
        if (atom.op === "lt" || atom.op === "le") {
            diff = linAdd(l, r, -1);
            strict = atom.op === "lt";
        } else {
            diff = linAdd(r, l, -1);
            strict = atom.op === "gt";
        }
        const iq: LinIneq = { coeffs: diff.coeffs, bound: ratNeg(diff.constant), strict };
        if (isContradiction(iq)) return "unsat";
        if (iq.coeffs.size === 0) return "ok"; // tautology
        const norm = normalizeLinIneq(iq, sorts);
        const res = insertNormalizedIneq(state.linBounds, norm);
        if (res === "unsat") return "unsat";
        if (res === "added") state.atoms.push(atom);
        return "ok";
    }

    if (atom.tag === "eq") {
        const l = toLinear(atom.left);
        const r = toLinear(atom.right);
        if (!l || !r) {
            state.hasNonLinear = true;
            state.atoms.push(atom);
            return "ok";
        }
        const diff1 = linAdd(l, r, -1);
        const diff2 = linAdd(r, l, -1);
        const iq1: LinIneq = { coeffs: diff1.coeffs, bound: ratNeg(diff1.constant), strict: false };
        const iq2: LinIneq = { coeffs: diff2.coeffs, bound: ratNeg(diff2.constant), strict: false };
        if (isContradiction(iq1) || isContradiction(iq2)) return "unsat";
        if (iq1.coeffs.size === 0) return "ok"; // tautology (0 == 0)
        const r1 = insertNormalizedIneq(state.linBounds, normalizeLinIneq(iq1, sorts));
        if (r1 === "unsat") return "unsat";
        const r2 = insertNormalizedIneq(state.linBounds, normalizeLinIneq(iq2, sorts));
        if (r2 === "unsat") return "unsat";
        if (r1 === "added" || r2 === "added") state.atoms.push(atom);
        return "ok";
    }

    state.hasNonLinear = true;
    state.atoms.push(atom);
    return "ok";
}

/**
 * Quick check for a numeric `neq` against current linear bounds:
 * returns "unsat" if forced equal, "tautology" if forced unequal, or "split".
 */
function checkNumericNeq(
    state: BranchState,
    atom: Extract<Expr, { tag: "neq" }>,
    sorts: Map<string, Sort>,
): "unsat" | "tautology" | "split" {
    const l = toLinear(atom.left);
    const r = toLinear(atom.right);
    if (!l || !r) return "split";
    const diff = linAdd(l, r, -1);
    if (diff.coeffs.size === 0) {
        return diff.constant.n === 0n ? "unsat" : "tautology";
    }
    // Check if linBounds already forces diff == 0 (unsat) or diff != 0 (tautology)
    const upper = normalizeLinIneq({ coeffs: diff.coeffs, bound: ratNeg(diff.constant), strict: false }, sorts);
    const lower = normalizeLinIneq({ coeffs: linScale(diff, RAT_NEG_ONE).coeffs, bound: diff.constant, strict: false }, sorts);
    const bUp = state.linBounds.get(upper.key)?.ineq;
    const bLo = state.linBounds.get(lower.key)?.ineq;
    // bUp says L <(=) bUp.bound; upper says L <= upper.bound (which corresponds to diff <= 0)
    if (bUp) {
        const cmpUp = ratCmp(bUp.bound, upper.ineq.bound);
        if (cmpUp < 0 || (cmpUp === 0 && bUp.strict)) {
            return "tautology"; // already strictly < 0
        }
    }
    if (bLo) {
        const cmpLo = ratCmp(bLo.bound, lower.ineq.bound);
        if (cmpLo < 0 || (cmpLo === 0 && bLo.strict)) {
            return "tautology"; // already strictly > 0
        }
    }
    if (bUp && bLo) {
        const eqUp = ratCmp(bUp.bound, upper.ineq.bound) === 0 && !bUp.strict;
        const eqLo = ratCmp(bLo.bound, lower.ineq.bound) === 0 && !bLo.strict;
        if (eqUp && eqLo) {
            return "unsat"; // forced diff == 0, contradicting diff != 0
        }
    }
    return "split";
}

function isNumericExpr(e: Expr): boolean {
    switch (e.tag) {
        case "int_const":
        case "real_const":
        case "int_var":
        case "real_var":
        case "binop":
        case "unop":
            return true;
        case "ite":
            return isNumericExpr(e.thenExpr);
        default:
            return false;
    }
}

// =============================================================================
// Exact Model Verification (Soundness Guarantee for SAT)
// =============================================================================

type ExactVal = Rat | boolean;

/**
 * Evaluate an Expr using exact BigInt rationals and Z3 Euclidean Int division/mod.
 * Returns null if division by zero or non-finite literal occurs.
 */
function evalExact(expr: Expr, env: Map<string, ExactVal>): ExactVal | null {
    switch (expr.tag) {
        case "int_const":
        case "real_const":
            return numToRat(expr.value);
        case "bool_const":
            return expr.value;
        case "int_var":
        case "real_var":
            return env.get(expr.name) ?? RAT_ZERO;
        case "bool_var":
            return env.get(expr.name) ?? false;
        case "unop": {
            const v = evalExact(expr.operand, env);
            if (!v || typeof v === "boolean") return null;
            return ratNeg(v);
        }
        case "binop": {
            const l = evalExact(expr.left, env);
            const r = evalExact(expr.right, env);
            if (!l || !r || typeof l === "boolean" || typeof r === "boolean") return null;
            switch (expr.op) {
                case "add": return ratAdd(l, r);
                case "sub": return ratSub(l, r);
                case "mul": return ratMul(l, r);
                case "div": {
                    if (r.n === 0n) return null;
                    if (expr.sort === "Int") {
                        if (l.d !== 1n || r.d !== 1n) return null;
                        // Exact truncated-toward-zero BigInt integer division (matches Edict/WASM i32.div_s / i64.div_s)
                        return mkRat(l.n / r.n);
                    }
                    return ratDiv(l, r);
                }
                case "mod": {
                    if (r.n === 0n || l.d !== 1n || r.d !== 1n) return null;
                    const q = r.n > 0n ? ratFloor(mkRat(l.n, r.n)) : ratCeil(mkRat(l.n, r.n));
                    return mkRat(l.n - q * r.n);
                }
            }
        }
        case "cmp": {
            const l = evalExact(expr.left, env);
            const r = evalExact(expr.right, env);
            if (!l || !r || typeof l === "boolean" || typeof r === "boolean") return null;
            const c = ratCmp(l, r);
            if (expr.op === "lt") return c < 0;
            if (expr.op === "le") return c <= 0;
            if (expr.op === "gt") return c > 0;
            return c >= 0;
        }
        case "eq": {
            const l = evalExact(expr.left, env);
            const r = evalExact(expr.right, env);
            if (l === null || r === null) return null;
            if (typeof l === "boolean" && typeof r === "boolean") return l === r;
            if (typeof l !== "boolean" && typeof r !== "boolean") return ratCmp(l, r) === 0;
            return false;
        }
        case "neq": {
            const l = evalExact(expr.left, env);
            const r = evalExact(expr.right, env);
            if (l === null || r === null) return null;
            if (typeof l === "boolean" && typeof r === "boolean") return l !== r;
            if (typeof l !== "boolean" && typeof r !== "boolean") return ratCmp(l, r) !== 0;
            return true;
        }
        case "bool_not": {
            const v = evalExact(expr.operand, env);
            return typeof v === "boolean" ? !v : null;
        }
        case "bool_binop": {
            if (expr.op === "and") {
                for (const a of expr.args) {
                    const v = evalExact(a, env);
                    if (v === null) return null;
                    if (v === false) return false;
                }
                return true;
            }
            if (expr.op === "or") {
                for (const a of expr.args) {
                    const v = evalExact(a, env);
                    if (v === null) return null;
                    if (v === true) return true;
                }
                return false;
            }
            // implies
            const a = evalExact(expr.args[0]!, env);
            const b = evalExact(expr.args[1]!, env);
            if (typeof a !== "boolean" || typeof b !== "boolean") return null;
            return !a || b;
        }
        case "ite": {
            const c = evalExact(expr.cond, env);
            if (typeof c !== "boolean") return null;
            return evalExact(c ? expr.thenExpr : expr.elseExpr, env);
        }
    }
}

function verifyModelAgainstAll(
    constraints: Expr[],
    model: Map<string, ExactVal>,
    substitutions: [string, Expr][],
): Map<string, ExactVal> | null {
    const full = new Map(model);
    // Recompute eliminated variables in reverse order
    for (let i = substitutions.length - 1; i >= 0; i--) {
        const [v, defExpr] = substitutions[i]!;
        const val = evalExact(defExpr, full);
        if (val === null) return null;
        full.set(v, val);
    }
    for (const c of constraints) {
        if (evalExact(c, full) !== true) return null;
    }
    return full;
}

// =============================================================================
// Constant-Divisor Integer Division Linearization & Bounded-ITE Range Abstraction
// =============================================================================

const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const INT_ZERO_EXPR: Expr = { tag: "int_const", value: 0 };

function exprKey(e: Expr): string {
    switch (e.tag) {
        case "int_const": return `i:${e.value}`;
        case "real_const": return `r:${e.value}`;
        case "bool_const": return `b:${e.value}`;
        case "int_var": return `iv:${e.name}`;
        case "real_var": return `rv:${e.name}`;
        case "bool_var": return `bv:${e.name}`;
        case "unop": return `(-${e.sort}:${exprKey(e.operand)})`;
        case "binop": return `(${e.op}:${e.sort}:${exprKey(e.left)},${exprKey(e.right)})`;
        case "cmp": return `(${e.op}:${exprKey(e.left)},${exprKey(e.right)})`;
        case "eq": return `(eq:${exprKey(e.left)},${exprKey(e.right)})`;
        case "neq": return `(neq:${exprKey(e.left)},${exprKey(e.right)})`;
        case "bool_not": return `(!${exprKey(e.operand)})`;
        case "bool_binop": return `(${e.op}:${e.args.map(exprKey).join(",")})`;
        case "ite": return `(ite:${exprKey(e.cond)}?${exprKey(e.thenExpr)}:${exprKey(e.elseExpr)})`;
    }
}

/** Check whether an expression is guaranteed total and integer-valued (no variable div/mod). */
function isTotalIntExpr(e: Expr): boolean {
    switch (e.tag) {
        case "int_const":
        case "int_var":
            return true;
        case "unop":
            return e.sort === "Int" && isTotalIntExpr(e.operand);
        case "binop":
            return (
                e.sort === "Int" &&
                (e.op === "add" || e.op === "sub" || e.op === "mul") &&
                isTotalIntExpr(e.left) &&
                isTotalIntExpr(e.right)
            );
        case "ite":
            return isTotalIntExpr(e.thenExpr) && isTotalIntExpr(e.elseExpr);
        default:
            return false;
    }
}

function atomToLinIneqs(atom: Expr): LinIneq[] {
    if (atom.tag === "cmp") {
        const l = toLinear(atom.left);
        const r = toLinear(atom.right);
        if (!l || !r) return [];
        const diff = (atom.op === "lt" || atom.op === "le") ? linAdd(l, r, -1) : linAdd(r, l, -1);
        const strict = atom.op === "lt" || atom.op === "gt";
        return [{ coeffs: diff.coeffs, bound: ratNeg(diff.constant), strict }];
    }
    if (atom.tag === "eq") {
        const l = toLinear(atom.left);
        const r = toLinear(atom.right);
        if (!l || !r) return [];
        const d1 = linAdd(l, r, -1);
        const d2 = linAdd(r, l, -1);
        return [
            { coeffs: d1.coeffs, bound: ratNeg(d1.constant), strict: false },
            { coeffs: d2.coeffs, bound: ratNeg(d2.constant), strict: false },
        ];
    }
    return [];
}

/**
 * Exact linear encoding of constant-divisor integer division `expr / K` (truncation
 * toward zero, matching Edict/WASM `i32.div_s` / `i64.div_s`).
 *
 * For non-zero integer constant `K` with `P = |K|`:
 *   `(expr >= 0 && K*q <= expr && expr <= K*q + (P - 1)) ||
 *    (expr < 0  && K*q - (P - 1) <= expr && expr <= K*q)`
 *
 * When top-level linear constraints already imply `expr >= 0` or `expr < 0`, emits
 * only the implied linear branch directly without introducing a disjunction.
 */
function rewriteConstIntDiv(
    rawWorking: Expr[],
    solverSorts: Map<string, Sort>,
): Expr[] {
    const topLinIneqs: LinIneq[] = [];
    for (const c of rawWorking) {
        if ((c.tag === "cmp" || c.tag === "eq") && !findFirstIte(c)) {
            topLinIneqs.push(...atomToLinIneqs(c));
        }
    }

    const checkSign = (lin: LinExpr): "nonneg" | "neg" | "unknown" => {
        // Test whether `lin < 0` is UNSAT => `lin >= 0` is implied
        const ltZero: LinIneq = { coeffs: lin.coeffs, bound: ratNeg(lin.constant), strict: true };
        if (runFourierMotzkin([...topLinIneqs, ltZero], solverSorts).status === "unsat") {
            return "nonneg";
        }
        // Test whether `lin >= 0` (i.e. `-lin <= 0`) is UNSAT => `lin < 0` is implied
        const negLin = linScale(lin, RAT_NEG_ONE);
        const geZero: LinIneq = { coeffs: negLin.coeffs, bound: lin.constant, strict: false };
        if (runFourierMotzkin([...topLinIneqs, geZero], solverSorts).status === "unsat") {
            return "neg";
        }
        return "unknown";
    };

    const divMap = new Map<string, string>();
    const divConstraints: Expr[] = [];
    let divCounter = 0;

    const rewrite = (e: Expr): Expr => {
        switch (e.tag) {
            case "binop": {
                const left = rewrite(e.left);
                const right = rewrite(e.right);
                if (e.op === "div" && e.sort === "Int") {
                    const rLin = toLinear(right);
                    if (rLin && rLin.coeffs.size === 0 && rLin.constant.d === 1n && rLin.constant.n !== 0n) {
                        const K = rLin.constant.n;
                        const lLin = toLinear(left);
                        if (lLin && lLin.coeffs.size === 0 && lLin.constant.d === 1n) {
                            const folded = lLin.constant.n / K;
                            if (folded >= MIN_SAFE_BIG && folded <= MAX_SAFE_BIG) {
                                return { tag: "int_const", value: Number(folded) };
                            }
                        }
                        if (K === 1n) return left;
                        if (K === -1n) return { tag: "unop", op: "neg", operand: left, sort: "Int" };

                        const P = K < 0n ? -K : K;
                        if (K >= MIN_SAFE_BIG && K <= MAX_SAFE_BIG && P <= MAX_SAFE_BIG && isTotalIntExpr(left)) {
                            const key = `${exprKey(left)}/${K.toString()}`;
                            const existing = divMap.get(key);
                            if (existing !== undefined) {
                                return { tag: "int_var", name: existing };
                            }

                            const qName = `__div_${divCounter++}`;
                            divMap.set(key, qName);
                            solverSorts.set(qName, "Int");

                            const qVar: Expr = { tag: "int_var", name: qName };
                            const kExpr: Expr = { tag: "int_const", value: Number(K) };
                            const kq: Expr = { tag: "binop", op: "mul", left: kExpr, right: qVar, sort: "Int" };
                            const pMinus1: Expr = { tag: "int_const", value: Number(P - 1n) };

                            const posLo: Expr = { tag: "cmp", op: "le", left: kq, right: left };
                            const posHi: Expr = {
                                tag: "cmp",
                                op: "le",
                                left,
                                right: { tag: "binop", op: "add", left: kq, right: pMinus1, sort: "Int" },
                            };
                            const negLo: Expr = {
                                tag: "cmp",
                                op: "le",
                                left: { tag: "binop", op: "sub", left: kq, right: pMinus1, sort: "Int" },
                                right: left,
                            };
                            const negHi: Expr = { tag: "cmp", op: "le", left, right: kq };

                            const sign = lLin ? checkSign(lLin) : "unknown";
                            if (sign === "nonneg") {
                                divConstraints.push(posLo, posHi);
                                topLinIneqs.push(...atomToLinIneqs(posLo), ...atomToLinIneqs(posHi));
                            } else if (sign === "neg") {
                                divConstraints.push(negLo, negHi);
                                topLinIneqs.push(...atomToLinIneqs(negLo), ...atomToLinIneqs(negHi));
                            } else {
                                const nonNegBranch = mkBoolAnd([
                                    { tag: "cmp", op: "ge", left, right: INT_ZERO_EXPR },
                                    posLo,
                                    posHi,
                                ]);
                                const negBranch = mkBoolAnd([
                                    { tag: "cmp", op: "lt", left, right: INT_ZERO_EXPR },
                                    negLo,
                                    negHi,
                                ]);
                                divConstraints.push(mkBoolOr([nonNegBranch, negBranch]));
                            }
                            return qVar;
                        }
                    }
                }
                return left === e.left && right === e.right ? e : { ...e, left, right };
            }
            case "unop": {
                const operand = rewrite(e.operand);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "cmp":
            case "eq":
            case "neq": {
                const left = rewrite(e.left);
                const right = rewrite(e.right);
                return left === e.left && right === e.right ? e : { ...e, left, right };
            }
            case "bool_not": {
                const operand = rewrite(e.operand);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "bool_binop": {
                let changed = false;
                const args = e.args.map(a => {
                    const na = rewrite(a);
                    if (na !== a) changed = true;
                    return na;
                });
                return changed ? { ...e, args } : e;
            }
            case "ite": {
                const cond = rewrite(e.cond);
                const thenExpr = rewrite(e.thenExpr);
                const elseExpr = rewrite(e.elseExpr);
                return cond === e.cond && thenExpr === e.thenExpr && elseExpr === e.elseExpr
                    ? e
                    : { ...e, cond, thenExpr, elseExpr };
            }
            default:
                return e;
        }
    };

    const rewritten = rawWorking.map(rewrite);
    return divConstraints.length > 0 ? [...rewritten, ...divConstraints] : rewritten;
}

interface BoundedRange {
    readonly min: Rat;
    readonly max: Rat;
    readonly allInt: boolean;
}

/**
 * Compute exact finite constant bounds `[min, max]` for a numeric expression whose
 * leaves are all finite numeric constants (e.g. multi-branch helper ITEs returning
 * constant scores/codes). Returns null if any leaf depends on a variable.
 */
function getBoundedNumericRange(e: Expr): BoundedRange | null {
    switch (e.tag) {
        case "int_const": {
            const r = numToRat(e.value);
            return r ? { min: r, max: r, allInt: true } : null;
        }
        case "real_const": {
            const r = numToRat(e.value);
            return r ? { min: r, max: r, allInt: false } : null;
        }
        case "unop": {
            const inner = getBoundedNumericRange(e.operand);
            return inner ? { min: ratNeg(inner.max), max: ratNeg(inner.min), allInt: inner.allInt } : null;
        }
        case "binop": {
            const l = getBoundedNumericRange(e.left);
            const r = getBoundedNumericRange(e.right);
            if (!l || !r) return null;
            const allInt = l.allInt && r.allInt;
            if (e.op === "add") {
                return { min: ratAdd(l.min, r.min), max: ratAdd(l.max, r.max), allInt };
            }
            if (e.op === "sub") {
                return { min: ratSub(l.min, r.max), max: ratSub(l.max, r.min), allInt };
            }
            if (e.op === "mul") {
                const corners = [
                    ratMul(l.min, r.min),
                    ratMul(l.min, r.max),
                    ratMul(l.max, r.min),
                    ratMul(l.max, r.max),
                ];
                let min = corners[0]!;
                let max = corners[0]!;
                for (let i = 1; i < corners.length; i++) {
                    if (ratCmp(corners[i]!, min) < 0) min = corners[i]!;
                    if (ratCmp(corners[i]!, max) > 0) max = corners[i]!;
                }
                return { min, max, allInt };
            }
            return null;
        }
        case "ite": {
            const t = getBoundedNumericRange(e.thenExpr);
            const f = getBoundedNumericRange(e.elseExpr);
            if (!t || !f) return null;
            return {
                min: ratCmp(t.min, f.min) <= 0 ? t.min : f.min,
                max: ratCmp(t.max, f.max) >= 0 ? t.max : f.max,
                allInt: t.allInt && f.allInt,
            };
        }
        default:
            return null;
    }
}

function mkRatBoundExpr(vExpr: Expr, bound: Rat, op: "ge" | "le"): Expr | null {
    if (bound.n < MIN_SAFE_BIG || bound.n > MAX_SAFE_BIG || bound.d > MAX_SAFE_BIG) {
        return null;
    }
    if (bound.d === 1n) {
        const cExpr: Expr = vExpr.tag === "int_var"
            ? { tag: "int_const", value: Number(bound.n) }
            : { tag: "real_const", value: Number(bound.n) };
        return { tag: "cmp", op, left: vExpr, right: cExpr };
    }
    // Clear positive denominator exactly: d * v >(=) n or d * v <(=) n
    const dExpr: Expr = { tag: "real_const", value: Number(bound.d) };
    const nExpr: Expr = { tag: "real_const", value: Number(bound.n) };
    return {
        tag: "cmp",
        op,
        left: { tag: "binop", op: "mul", left: dExpr, right: vExpr, sort: "Real" },
        right: nExpr,
    };
}

const MAX_ABS_LEAVES = 64;
const MAX_ABS_STEPS = 512;

/**
 * 100% SOUND over-approximation fast path for sums/combinations of bounded ITEs:
 * Replaces every maximal numeric ITE whose leaves are all finite constants with a
 * fresh variable constrained to `[minLeaf, maxLeaf]`.
 *
 * Returns `true` ONLY when the over-approximated system is proven UNSAT (which
 * mathematically guarantees the original system is UNSAT). Returns `false` on any
 * feasible or unknown branch so the caller falls through to the exact solver.
 */
function tryBoundedIteRangeUnsat(
    working: Expr[],
    baseSorts: Map<string, Sort>,
): boolean {
    const absSorts = new Map(baseSorts);
    const iteVarMap = new Map<string, Expr>();
    const absBounds: Expr[] = [];
    let absCounter = 0;

    const abstractExpr = (e: Expr): Expr => {
        if (e.tag === "ite" && isNumericExpr(e)) {
            const range = getBoundedNumericRange(e);
            if (range !== null) {
                const key = exprKey(e);
                const existing = iteVarMap.get(key);
                if (existing) return existing;

                const tName = `__ite_rng_${absCounter++}`;
                const tSort: Sort = range.allInt ? "Int" : "Real";
                const tVar: Expr = tSort === "Int"
                    ? { tag: "int_var", name: tName }
                    : { tag: "real_var", name: tName };
                const loBound = mkRatBoundExpr(tVar, range.min, "ge");
                const hiBound = mkRatBoundExpr(tVar, range.max, "le");
                if (loBound && hiBound) {
                    absSorts.set(tName, tSort);
                    iteVarMap.set(key, tVar);
                    absBounds.push(loBound, hiBound);
                    return tVar;
                }
            }
        }
        switch (e.tag) {
            case "binop": {
                const left = abstractExpr(e.left);
                const right = abstractExpr(e.right);
                return left === e.left && right === e.right ? e : { ...e, left, right };
            }
            case "unop": {
                const operand = abstractExpr(e.operand);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "cmp":
            case "eq":
            case "neq": {
                const left = abstractExpr(e.left);
                const right = abstractExpr(e.right);
                return left === e.left && right === e.right ? e : { ...e, left, right };
            }
            case "bool_not": {
                const operand = abstractExpr(e.operand);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "bool_binop": {
                let changed = false;
                const args = e.args.map(a => {
                    const na = abstractExpr(a);
                    if (na !== a) changed = true;
                    return na;
                });
                return changed ? { ...e, args } : e;
            }
            case "ite": {
                const cond = abstractExpr(e.cond);
                const thenExpr = abstractExpr(e.thenExpr);
                const elseExpr = abstractExpr(e.elseExpr);
                return cond === e.cond && thenExpr === e.thenExpr && elseExpr === e.elseExpr
                    ? e
                    : { ...e, cond, thenExpr, elseExpr };
            }
            default:
                return e;
        }
    };

    const abstracted = working.map(abstractExpr);
    if (iteVarMap.size === 0) return false;

    let absLeaves = 0;
    let absSteps = 0;
    let aborted = false;

    const proveAllUnsat = (queue: Expr[], state: BranchState): boolean => {
        if (aborted) return false;
        absSteps++;
        if (absSteps > MAX_ABS_STEPS) {
            aborted = true;
            return false;
        }

        const pending: Expr[] = [];
        const work = [...queue];
        for (let wi = 0; wi < work.length; wi++) {
            const c = work[wi]!;
            if (c.tag === "bool_const") {
                if (!c.value) return true;
                continue;
            }
            if (c.tag === "bool_binop" && c.op === "and") {
                for (const sub of c.args) work.push(sub);
                continue;
            }
            if (c.tag === "bool_var" || (c.tag === "bool_not" && c.operand.tag === "bool_var")) {
                if (addAtomToBranch(state, c, absSorts) === "unsat") return true;
                continue;
            }
            if (c.tag === "cmp" || c.tag === "eq") {
                if (!findFirstIte(c)) {
                    if (addAtomToBranch(state, c, absSorts) === "unsat") return true;
                    continue;
                }
                pending.push(c);
                continue;
            }
            if (c.tag === "neq") {
                if (!findFirstIte(c) && isNumericExpr(c.left) && isNumericExpr(c.right)) {
                    const neqStatus = checkNumericNeq(state, c, absSorts);
                    if (neqStatus === "unsat") return true;
                    if (neqStatus === "tautology") continue;
                    pending.push(c);
                    continue;
                }
                if (!findFirstIte(c)) {
                    if (addAtomToBranch(state, c, absSorts) === "unsat") return true;
                    continue;
                }
                pending.push(c);
                continue;
            }
            if (c.tag === "bool_binop" && c.op === "or") {
                pending.push(c);
                continue;
            }
            if (addAtomToBranch(state, c, absSorts) === "unsat") return true;
        }

        if (pending.length === 0) {
            absLeaves++;
            if (absLeaves > MAX_ABS_LEAVES) {
                aborted = true;
                return false;
            }
            const linIneqs: LinIneq[] = [...state.linBounds.values()].map(e => e.ineq);
            const fm = runFourierMotzkin(linIneqs, absSorts);
            if (fm.status === "unsat") return true;
            if (state.hasNonLinear && checkIntervalUnsat(state.atoms, fm.singleVarIneqs)) {
                return true;
            }
            aborted = true;
            return false;
        }

        let pickIdx = -1;
        let pickKind: "ite" | "or" | "neq" = "neq";
        let bestOrSize = Infinity;
        for (let i = 0; i < pending.length; i++) {
            const p = pending[i]!;
            if ((p.tag === "cmp" || p.tag === "eq" || p.tag === "neq") && findFirstIte(p)) {
                pickIdx = i;
                pickKind = "ite";
                break;
            }
            if (p.tag === "bool_binop" && p.op === "or" && p.args.length < bestOrSize) {
                bestOrSize = p.args.length;
                pickIdx = i;
                pickKind = "or";
            } else if (pickIdx === -1) {
                pickIdx = i;
                pickKind = "neq";
            }
        }

        const chosen = pending[pickIdx]!;
        const rest = pending.slice(0, pickIdx).concat(pending.slice(pickIdx + 1));

        if (pickKind === "ite") {
            const ite = findFirstIte(chosen)!;
            const thenAtom = replaceFirstIte(chosen, ite, ite.thenExpr);
            const elseAtom = replaceFirstIte(chosen, ite, ite.elseExpr);
            if (!proveAllUnsat([toNNF(ite.cond, false), toNNF(thenAtom, false), ...rest], cloneBranchState(state))) {
                return false;
            }
            return proveAllUnsat([toNNF(ite.cond, true), toNNF(elseAtom, false), ...rest], state);
        }

        if (pickKind === "or") {
            const orExpr = chosen as Extract<Expr, { tag: "bool_binop" }>;
            for (let i = 0; i < orExpr.args.length; i++) {
                const nextState = i === orExpr.args.length - 1 ? state : cloneBranchState(state);
                if (!proveAllUnsat([orExpr.args[i]!, ...rest], nextState)) return false;
            }
            return true;
        }

        const neqExpr = chosen as Extract<Expr, { tag: "neq" }>;
        const recheck = checkNumericNeq(state, neqExpr, absSorts);
        if (recheck === "unsat") return true;
        if (recheck === "tautology") return proveAllUnsat(rest, state);

        if (!proveAllUnsat([{ tag: "cmp", op: "lt", left: neqExpr.left, right: neqExpr.right }, ...rest], cloneBranchState(state))) {
            return false;
        }
        return proveAllUnsat([{ tag: "cmp", op: "gt", left: neqExpr.left, right: neqExpr.right }, ...rest], state);
    };

    return proveAllUnsat([...absBounds, ...abstracted], createEmptyBranchState()) && !aborted;
}

// =============================================================================
// Sound Solver Implementation
// =============================================================================

function collectConstants(exprs: Expr[]): Rat[] {
    const seen = new Set<string>();
    const out: Rat[] = [];
    const add = (r: Rat) => {
        const k = `${r.n}/${r.d}`;
        if (!seen.has(k)) { seen.add(k); out.push(r); }
    };
    const walk = (e: Expr) => {
        switch (e.tag) {
            case "int_const":
            case "real_const": {
                const r = numToRat(e.value);
                if (r) {
                    add(r);
                    add(ratAdd(r, RAT_ONE));
                    add(ratSub(r, RAT_ONE));
                    add(ratNeg(r));
                }
                break;
            }
            case "binop": walk(e.left); walk(e.right); break;
            case "unop": walk(e.operand); break;
            case "cmp": case "eq": case "neq": walk(e.left); walk(e.right); break;
            case "bool_binop": e.args.forEach(walk); break;
            case "bool_not": walk(e.operand); break;
            case "ite": walk(e.cond); walk(e.thenExpr); walk(e.elseExpr); break;
        }
    };
    for (const e of exprs) walk(e);
    for (const r of [RAT_ZERO, RAT_ONE, RAT_NEG_ONE, mkRat(2n), mkRat(-2n), mkRat(10n), mkRat(-10n)]) add(r);
    return out;
}

class SoundSmtModel implements SmtModel {
    constructor(private readonly assignments: Map<string, ExactVal>) {}

    eval(expr: any, _completion: boolean): any {
        const e = unwrap(expr);
        const val = evalExact(e, this.assignments);
        if (val === null) return { toString: () => "?" };
        if (typeof val === "boolean") return { toString: () => String(val) };
        return { toString: () => ratToString(val) };
    }
}

export class SoundBuiltinSolver implements SmtSolver {
    private readonly constraints: Expr[] = [];
    private cached: { status: "sat" | "unsat" | "unknown"; model?: Map<string, ExactVal> } | null = null;

    set(_key: string, _value: number): void {
        // Synchronous fast solver runs in < 1ms; nothing to configure
    }

    add(expr: any): void {
        if (expr && typeof expr === "object" && expr.sort?.name && expr.sort.name() !== "Bool") {
            throw new Error("Expected Bool sort in solver.add");
        }
        this.constraints.push(unwrap(expr));
        this.cached = null;
    }

    async check(): Promise<"sat" | "unsat" | "unknown"> {
        return this.checkSync();
    }

    checkSync(): "sat" | "unsat" | "unknown" {
        if (!this.cached) this.cached = this.solve();
        return this.cached.status;
    }

    model(): SmtModel {
        if (!this.cached) this.cached = this.solve();
        return new SoundSmtModel(this.cached.model ?? new Map());
    }

    private solve(): { status: "sat" | "unsat" | "unknown"; model?: Map<string, ExactVal> } {
        if (this.constraints.length === 0) {
            return { status: "sat", model: new Map() };
        }

        // Collect sorts of all variables in original constraints
        const origSorts = new Map<string, Sort>();
        for (const c of this.constraints) {
            for (const [k, s] of collectVariables(c)) origSorts.set(k, s);
        }
        const sorts = new Map<string, Sort>(origSorts);

        // Step 1: Flatten top-level `and`s and eliminate top-level defining equalities
        // (e.g. `result == body` for Int, Real, AND Bool) BEFORE `toNNF` expands Bool `eq`.
        const flattenTopAnd = (list: Expr[]): Expr[] => {
            const out: Expr[] = [];
            const stack = [...list].reverse();
            while (stack.length > 0) {
                const item = stack.pop()!;
                if (item.tag === "bool_binop" && item.op === "and") {
                    for (let i = item.args.length - 1; i >= 0; i--) {
                        stack.push(item.args[i]!);
                    }
                } else {
                    out.push(item);
                }
            }
            return out;
        };

        const substitutions: [string, Expr][] = [];
        let rawWorking = flattenTopAnd(this.constraints);

        let changed = true;
        while (changed) {
            changed = false;
            for (let i = 0; i < rawWorking.length; i++) {
                const c = rawWorking[i]!;
                if (c.tag !== "eq") continue;
                let varName: string | null = null;
                let defExpr: Expr | null = null;
                if (
                    (c.left.tag === "int_var" || c.left.tag === "real_var" || c.left.tag === "bool_var")
                    && !occursIn(c.left.name, c.right)
                ) {
                    varName = c.left.name;
                    defExpr = c.right;
                } else if (
                    (c.right.tag === "int_var" || c.right.tag === "real_var" || c.right.tag === "bool_var")
                    && !occursIn(c.right.name, c.left)
                ) {
                    varName = c.right.name;
                    defExpr = c.left;
                }
                if (varName !== null && defExpr !== null) {
                    substitutions.push([varName, defExpr]);
                    rawWorking.splice(i, 1);
                    rawWorking = flattenTopAnd(
                        rawWorking.map(w => substituteExpr(w, varName!, defExpr!)),
                    );
                    changed = true;
                    break;
                }
            }
        }

        // Step 1b: Linearize constant-divisor integer divisions (`expr / K`, truncated toward zero)
        rawWorking = rewriteConstIntDiv(rawWorking, sorts);

        // Convert remaining constraints to NNF (desugaring implies, Bool eq/neq, Bool ITEs)
        const working = rawWorking.map(c => toNNF(c, false));

        // Step 1c: Fast 100%-sound bounded-ITE range-abstraction UNSAT check (avoids DNF explosion
        // on sums of independent multi-branch constant-leaf helper ITEs)
        if (tryBoundedIteRangeUnsat(working, sorts)) {
            return { status: "unsat" };
        }

        // Step 2: Priority-staged DFS branch exploration with incremental pruning
        let leafCount = 0;
        let stepCount = 0;
        let hasUnknownBranch = false;

        const explore = (
            queue: Expr[],
            state: BranchState,
        ): { status: "sat"; model: Map<string, ExactVal> } | null => {
            stepCount++;
            if (stepCount > MAX_EXPLORE_STEPS) {
                hasUnknownBranch = true;
                return null;
            }

            // Phase 1: Drain all zero-branching constraints and prune contradictions immediately
            const pending: Expr[] = [];
            const work = [...queue];
            for (let wi = 0; wi < work.length; wi++) {
                const c = work[wi]!;
                if (c.tag === "bool_const") {
                    if (!c.value) return null;
                    continue;
                }
                if (c.tag === "bool_binop" && c.op === "and") {
                    for (const sub of c.args) work.push(sub);
                    continue;
                }
                if (c.tag === "bool_var" || (c.tag === "bool_not" && c.operand.tag === "bool_var")) {
                    if (addAtomToBranch(state, c, sorts) === "unsat") return null;
                    continue;
                }
                if (c.tag === "cmp" || c.tag === "eq") {
                    if (!findFirstIte(c)) {
                        if (addAtomToBranch(state, c, sorts) === "unsat") return null;
                        continue;
                    }
                    pending.push(c);
                    continue;
                }
                if (c.tag === "neq") {
                    if (!findFirstIte(c) && isNumericExpr(c.left) && isNumericExpr(c.right)) {
                        const neqStatus = checkNumericNeq(state, c, sorts);
                        if (neqStatus === "unsat") return null;
                        if (neqStatus === "tautology") continue;
                        pending.push(c);
                        continue;
                    }
                    if (!findFirstIte(c)) {
                        if (addAtomToBranch(state, c, sorts) === "unsat") return null;
                        continue;
                    }
                    pending.push(c);
                    continue;
                }
                if (c.tag === "bool_binop" && c.op === "or") {
                    pending.push(c);
                    continue;
                }
                if (addAtomToBranch(state, c, sorts) === "unsat") return null;
            }

            // Base case: no remaining branching constraints -> solve leaf
            if (pending.length === 0) {
                leafCount++;
                if (leafCount > MAX_DNF_BRANCHES) {
                    hasUnknownBranch = true;
                    return null;
                }
                const leafRes = this.solveLeaf(state, sorts, origSorts, substitutions);
                if (leafRes.status === "sat" && leafRes.model) {
                    return { status: "sat", model: leafRes.model };
                }
                if (leafRes.status === "unknown") {
                    hasUnknownBranch = true;
                }
                return null;
            }

            // Phase 2: Select next branching constraint in priority order:
            //   1. ITE-containing cmp/eq/neq (exposes constant branch outcomes & cheap guards)
            //   2. Smallest `or` disjunction
            //   3. Numeric `neq` split (`<` / `>`)
            let pickIdx = -1;
            let pickKind: "ite" | "or" | "neq" = "neq";
            let bestOrSize = Infinity;

            for (let i = 0; i < pending.length; i++) {
                const p = pending[i]!;
                if ((p.tag === "cmp" || p.tag === "eq" || p.tag === "neq") && findFirstIte(p)) {
                    pickIdx = i;
                    pickKind = "ite";
                    break;
                }
                if (p.tag === "bool_binop" && p.op === "or" && p.args.length < bestOrSize) {
                    bestOrSize = p.args.length;
                    pickIdx = i;
                    pickKind = "or";
                } else if (pickIdx === -1) {
                    pickIdx = i;
                    pickKind = "neq";
                }
            }

            const chosen = pending[pickIdx]!;
            const rest = pending.slice(0, pickIdx).concat(pending.slice(pickIdx + 1));

            if (pickKind === "ite") {
                const ite = findFirstIte(chosen)!;
                const thenAtom = replaceFirstIte(chosen, ite, ite.thenExpr);
                const elseAtom = replaceFirstIte(chosen, ite, ite.elseExpr);
                const hitThen = explore(
                    [toNNF(ite.cond, false), toNNF(thenAtom, false), ...rest],
                    cloneBranchState(state),
                );
                if (hitThen) return hitThen;
                return explore(
                    [toNNF(ite.cond, true), toNNF(elseAtom, false), ...rest],
                    state,
                );
            }

            if (pickKind === "or") {
                const orExpr = chosen as Extract<Expr, { tag: "bool_binop" }>;
                for (let i = 0; i < orExpr.args.length; i++) {
                    const nextState = i === orExpr.args.length - 1 ? state : cloneBranchState(state);
                    const hit = explore([orExpr.args[i]!, ...rest], nextState);
                    if (hit) return hit;
                }
                return null;
            }

            // Numeric `neq`: re-check against updated linBounds, then split into `<` || `>`
            const neqExpr = chosen as Extract<Expr, { tag: "neq" }>;
            const recheck = checkNumericNeq(state, neqExpr, sorts);
            if (recheck === "unsat") return null;
            if (recheck === "tautology") return explore(rest, state);

            const hitLt = explore(
                [{ tag: "cmp", op: "lt", left: neqExpr.left, right: neqExpr.right }, ...rest],
                cloneBranchState(state),
            );
            if (hitLt) return hitLt;
            return explore(
                [{ tag: "cmp", op: "gt", left: neqExpr.left, right: neqExpr.right }, ...rest],
                state,
            );
        };

        const satHit = explore(working, createEmptyBranchState());
        if (satHit) return satHit;

        if (hasUnknownBranch) {
            const quick = this.tryConcreteSearch(origSorts, substitutions, working);
            return quick ?? { status: "unknown" };
        }
        return { status: "unsat" };
    }

    private solveLeaf(
        state: BranchState,
        sorts: Map<string, Sort>,
        origSorts: Map<string, Sort>,
        substitutions: [string, Expr][],
    ): { status: "sat" | "unsat" | "unknown"; model?: Map<string, ExactVal> } {
        const { boolAssign, atoms } = state;

        // Substitute any known bool vars that still appear inside complex atoms
        let substAtoms = atoms;
        if (boolAssign.size > 0 && state.hasNonLinear) {
            for (const [bname, bval] of boolAssign) {
                substAtoms = substAtoms.map(a =>
                    occursIn(bname, a)
                        ? toNNF(substituteExpr(a, bname, { tag: "bool_const", value: bval }), false)
                        : a,
                );
            }
        }

        // Check for any remaining unassigned Bool variables (defensive fallback)
        const remainingBoolVars = new Set<string>();
        if (state.hasNonLinear) {
            for (const a of substAtoms) {
                for (const [k, s] of collectVariables(a)) {
                    if (s === "Bool" && !boolAssign.has(k)) remainingBoolVars.add(k);
                }
            }
        }

        if (remainingBoolVars.size > 0) {
            if (remainingBoolVars.size > MAX_BOOL_SPLITS) return { status: "unknown" };
            const [firstBool] = remainingBoolVars;
            const trueState = cloneBranchState(state);
            trueState.boolAssign.set(firstBool!, true);
            const bTrue = this.solveLeaf(trueState, sorts, origSorts, substitutions);
            if (bTrue.status === "sat") return bTrue;

            const falseState = cloneBranchState(state);
            falseState.boolAssign.set(firstBool!, false);
            const bFalse = this.solveLeaf(falseState, sorts, origSorts, substitutions);
            if (bFalse.status === "sat") return bFalse;

            if (bTrue.status === "unsat" && bFalse.status === "unsat") return { status: "unsat" };
            return { status: "unknown" };
        }

        // Run exact Fourier-Motzkin on all accumulated normalized linear inequalities
        const linIneqs: LinIneq[] = [...state.linBounds.values()].map(e => e.ineq);
        const fm = runFourierMotzkin(linIneqs, sorts);
        if (fm.status === "unsat") {
            return { status: "unsat" };
        }

        // If ALL atoms were linear and FM succeeded, back-substitute an exact witness!
        if (!state.hasNonLinear && fm.status === "feasible" && fm.trace) {
            const numModel = backSubstituteFM(fm.trace, sorts);
            if (numModel) {
                const combined = new Map<string, ExactVal>(boolAssign);
                for (const [k, v] of numModel) combined.set(k, v);
                // Set any unconstrained variables to default values
                for (const [k, s] of sorts) {
                    if (!combined.has(k)) combined.set(k, s === "Bool" ? false : RAT_ZERO);
                }
                const verified = verifyModelAgainstAll(this.constraints, combined, substitutions);
                if (verified) return { status: "sat", model: verified };
            }
        }

        // Run exact interval & sign arithmetic (proves e.g. numerator > 0 && denominator > 0 => numerator / denominator > 0)
        if (checkIntervalUnsat(substAtoms, fm.singleVarIneqs)) {
            return { status: "unsat" };
        }

        // Try targeted concrete witness search (fast SAT detection for failing non-linear contracts)
        const concrete = this.tryConcreteSearch(origSorts, substitutions, substAtoms, boolAssign);
        if (concrete) return concrete;

        // Uncertain → hand off safely to Z3!
        return { status: "unknown" };
    }

    private tryConcreteSearch(
        sorts: Map<string, Sort>,
        substitutions: [string, Expr][],
        branchAtoms: Expr[],
        fixedBools?: Map<string, boolean>,
    ): { status: "sat"; model: Map<string, ExactVal> } | null {
        const freeVars: [string, Sort][] = [];
        const substNames = new Set(substitutions.map(([v]) => v));
        for (const [k, s] of sorts) {
            if (substNames.has(k)) continue;
            if (fixedBools?.has(k)) continue;
            freeVars.push([k, s]);
        }
        if (freeVars.length > 4) return null;

        const candidates = collectConstants(branchAtoms).slice(0, 24);
        const env = new Map<string, ExactVal>(fixedBools ?? []);
        let budget = 2000;

        const search = (idx: number): Map<string, ExactVal> | null => {
            if (budget <= 0) return null;
            if (idx >= freeVars.length) {
                budget--;
                return verifyModelAgainstAll(this.constraints, env, substitutions);
            }
            const [name, sort] = freeVars[idx]!;
            if (sort === "Bool") {
                for (const b of [false, true]) {
                    env.set(name, b);
                    const hit = search(idx + 1);
                    if (hit) return hit;
                }
            } else {
                for (const r of candidates) {
                    if (sort === "Int" && r.d !== 1n) continue;
                    env.set(name, r);
                    const hit = search(idx + 1);
                    if (hit) return hit;
                }
            }
            return null;
        };

        const found = search(0);
        return found ? { status: "sat", model: found } : null;
    }
}

/**
 * Build a SolverContext backed by any built-in SmtSolver implementation.
 * Shared factory used by both SoundBuiltinSolver and legacy BuiltinSolver.
 */
export function createBuiltinSolverContext(SolverCtor: { new(): SmtSolver }): SolverContext {
    return {
        Int: {
            const(name: string) { return wrapExpr({ tag: "int_var", name }, "Int"); },
            val(n: number) { return wrapExpr({ tag: "int_const", value: n }, "Int"); },
            sort() { return makeSortDescriptor("Int"); },
        },
        Bool: {
            const(name: string) { return wrapExpr({ tag: "bool_var", name }, "Bool"); },
            val(v: boolean) { return wrapExpr({ tag: "bool_const", value: v }, "Bool"); },
        },
        Real: {
            const(name: string) { return wrapExpr({ tag: "real_var", name }, "Real"); },
            val(n: number) { return wrapExpr({ tag: "real_const", value: n }, "Real"); },
        },
        And(...args: any[]) {
            if (args.length === 0) return wrapExpr({ tag: "bool_const", value: true }, "Bool");
            if (args.length === 1) return args[0];
            return wrapExpr(
                { tag: "bool_binop", op: "and", args: args.map(a => a.__expr ?? a) },
                "Bool",
            );
        },
        Or(...args: any[]) {
            if (args.length === 0) return wrapExpr({ tag: "bool_const", value: false }, "Bool");
            if (args.length === 1) return args[0];
            return wrapExpr(
                { tag: "bool_binop", op: "or", args: args.map(a => a.__expr ?? a) },
                "Bool",
            );
        },
        Not(expr: any) {
            if (expr && typeof expr === "object" && expr.sort?.name && expr.sort.name() !== "Bool") {
                throw new Error("Expected Bool sort in Not()");
            }
            return wrapExpr({ tag: "bool_not", operand: expr.__expr ?? expr }, "Bool");
        },
        Implies(a: any, b: any) {
            return wrapExpr(
                { tag: "bool_binop", op: "implies", args: [a.__expr ?? a, b.__expr ?? b] },
                "Bool",
            );
        },
        If(cond: any, thenExpr: any, elseExpr: any) {
            const thenSort = thenExpr?.sort?.name?.() ?? "Int";
            return wrapExpr(
                { tag: "ite", cond: cond.__expr ?? cond, thenExpr: thenExpr.__expr ?? thenExpr, elseExpr: elseExpr.__expr ?? elseExpr },
                thenSort,
            );
        },
        Solver: SolverCtor,
    };
}

/**
 * Create a 100% sound built-in SolverContext (Tier 1 before Z3).
 * Handles QF-LRA, QF-LIA, ITE, and sign/interval non-linear contracts in < 1ms.
 * Returns "unknown" for anything outside its exact proof power so Z3 can decide it.
 */
export function createSoundBuiltinSolver(): SolverContext {
    return createBuiltinSolverContext(SoundBuiltinSolver);
}

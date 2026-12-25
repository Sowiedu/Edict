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
    // Exact decimal representation for finite JS numbers
    const s = v.toString();
    if (s.includes("e") || s.includes("E")) {
        // Fallback: binary exact conversion via IEEE-754 mantissa/exponent or bail to Z3
        return null;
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

function isPureIntLinExpr(lin: LinExpr, sorts: Map<string, Sort>): boolean {
    if (lin.constant.d !== 1n) return false;
    for (const [v, c] of lin.coeffs) {
        if (sorts.get(v) !== "Int" || c.d !== 1n) return false;
    }
    return true;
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

interface FMResult {
    status: "unsat" | "feasible" | "aborted";
    /** Elimination trace (in reverse order) for back-substitution if feasible. */
    trace?: { variable: string; ineqs: LinIneq[] }[];
    /** Derived 1-variable bounds collected along the way (useful for interval analysis). */
    singleVarIneqs: LinIneq[];
}

const MAX_FM_INEQS = 128;

/**
 * Exact Fourier-Motzkin elimination over BigInt rationals.
 * Sound for UNSAT on both Real and Int systems.
 */
function runFourierMotzkin(initial: LinIneq[], sorts: Map<string, Sort>): FMResult {
    let current: LinIneq[] = [];
    const singleVarIneqs: LinIneq[] = [];

    for (const iq of initial) {
        if (isContradiction(iq)) return { status: "unsat", singleVarIneqs };
        if (iq.coeffs.size === 0) continue; // tautology 0 <= positive
        if (iq.coeffs.size === 1) singleVarIneqs.push(iq);
        current.push(iq);
    }

    if (checkSingleIntIneqUnsat(singleVarIneqs, sorts)) {
        return { status: "unsat", singleVarIneqs };
    }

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

        // Pick variable minimizing pos * neg growth
        let bestVar = "";
        let bestCost = Infinity;
        for (const [v, cnt] of varCounts) {
            const cost = cnt.pos * cnt.neg;
            if (cost < bestCost) {
                bestCost = cost;
                bestVar = v;
            }
        }

        trace.push({ variable: bestVar, ineqs: current });

        const pos: LinIneq[] = [];
        const neg: LinIneq[] = [];
        const rest: LinIneq[] = [];

        for (const iq of current) {
            const c = iq.coeffs.get(bestVar);
            if (!c) rest.push(iq);
            else if (c.n > 0n) pos.push(iq);
            else neg.push(iq);
        }

        if (rest.length + pos.length * neg.length > MAX_FM_INEQS) {
            return { status: "aborted", singleVarIneqs };
        }

        const next: LinIneq[] = [...rest];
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
                let bound = ratAdd(ratMul(p.bound, cn), ratMul(n.bound, cp));
                let strict = p.strict || n.strict;

                // Tighten strict Int inequality when all remaining coeffs & bound are integer
                if (strict && coeffs.size > 0 && bound.d === 1n) {
                    let allInt = true;
                    for (const [v, c] of coeffs) {
                        if (sorts.get(v) !== "Int" || c.d !== 1n) { allInt = false; break; }
                    }
                    if (allInt) {
                        bound = ratSub(bound, RAT_ONE);
                        strict = false;
                    }
                }

                const combined: LinIneq = { coeffs, bound, strict };
                if (isContradiction(combined)) {
                    return { status: "unsat", singleVarIneqs };
                }
                if (coeffs.size === 0) continue; // tautology
                if (coeffs.size === 1) singleVarIneqs.push(combined);
                next.push(combined);
            }
        }

        if (checkSingleIntIneqUnsat(singleVarIneqs, sorts)) {
            return { status: "unsat", singleVarIneqs };
        }

        current = next;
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
            // Integer floor division: a >= 0, b > 0 => floor(a / b) >= 0; a < 0, b > 0 => floor(a / b) <= -1
            if (ivIsNonNeg(a)) return { lo: RAT_ZERO, loOpen: false, hi: a.hi && b.lo && b.lo.n > 0n ? mkRat(ratFloor(ratDiv(a.hi, b.lo))) : null, hiOpen: !(a.hi && b.lo && b.lo.n > 0n) };
            if (ivIsStrictlyNeg(a)) return { lo: null, loOpen: true, hi: RAT_NEG_ONE, hiOpen: false };
            return IV_ALL;
        }
        // Real division: b > 0
        if (ivIsStrictlyPos(a)) return { lo: RAT_ZERO, loOpen: true, hi: null, hiOpen: true };
        if (ivIsNonNeg(a)) return { lo: RAT_ZERO, loOpen: false, hi: null, hiOpen: true };
        if (ivIsStrictlyNeg(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: true };
        if (ivIsNonPos(a)) return { lo: null, loOpen: true, hi: RAT_ZERO, hiOpen: false };
    }
    if (ivIsStrictlyNeg(b) && !isInt) {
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

/** Push negations inward (NNF) and desugar implies. */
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
                    return { tag: "bool_binop", op: "and", args: [toNNF(a, false), toNNF(b, true)] };
                }
                return { tag: "bool_binop", op: "or", args: [toNNF(a, true), toNNF(b, false)] };
            }
            if (expr.op === "and") {
                return {
                    tag: "bool_binop",
                    op: negated ? "or" : "and",
                    args: expr.args.map(a => toNNF(a, negated)),
                };
            }
            // or
            return {
                tag: "bool_binop",
                op: negated ? "and" : "or",
                args: expr.args.map(a => toNNF(a, negated)),
            };
        }
        case "cmp": {
            if (!negated) return expr;
            const flipped: Record<string, "lt" | "gt" | "le" | "ge"> = {
                lt: "ge", ge: "lt", gt: "le", le: "gt",
            };
            return { tag: "cmp", op: flipped[expr.op]!, left: expr.left, right: expr.right };
        }
        case "eq":
            return negated ? { tag: "neq", left: expr.left, right: expr.right } : expr;
        case "neq":
            return negated ? { tag: "eq", left: expr.left, right: expr.right } : expr;
        case "ite":
            // Bool-valued ITE: (cond && then) || (!cond && else)
            return toNNF(
                {
                    tag: "bool_binop",
                    op: "or",
                    args: [
                        { tag: "bool_binop", op: "and", args: [expr.cond, expr.thenExpr] },
                        { tag: "bool_binop", op: "and", args: [{ tag: "bool_not", operand: expr.cond }, expr.elseExpr] },
                    ],
                },
                negated,
            );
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

const MAX_DNF_BRANCHES = 64;

/** Split a conjunction of NNF constraints into DNF branches (list of atom lists). */
function splitToDNF(constraints: Expr[]): Expr[][] | null {
    let branches: Expr[][] = [[]];

    const pushAtom = (atom: Expr): boolean => {
        if (atom.tag === "bool_const") {
            if (!atom.value) {
                branches = [];
            }
            return true;
        }
        if (atom.tag === "bool_binop" && atom.op === "and") {
            for (const sub of atom.args) {
                if (!pushAtom(sub)) return false;
            }
            return true;
        }
        if (atom.tag === "bool_binop" && atom.op === "or") {
            const nextBranches: Expr[][] = [];
            for (const br of branches) {
                for (const disj of atom.args) {
                    const subDnf = splitToDNF([disj]);
                    if (!subDnf) return false;
                    for (const sb of subDnf) {
                        nextBranches.push([...br, ...sb]);
                        if (nextBranches.length > MAX_DNF_BRANCHES) return false;
                    }
                }
            }
            branches = nextBranches;
            return true;
        }
        // Lift ITE inside comparison/eq/neq atom
        if (atom.tag === "cmp" || atom.tag === "eq" || atom.tag === "neq") {
            const ite = findFirstIte(atom);
            if (ite) {
                const thenAtom = replaceFirstIte(atom, ite, ite.thenExpr);
                const elseAtom = replaceFirstIte(atom, ite, ite.elseExpr);
                const desugared = toNNF({
                    tag: "bool_binop",
                    op: "or",
                    args: [
                        { tag: "bool_binop", op: "and", args: [ite.cond, thenAtom] },
                        { tag: "bool_binop", op: "and", args: [{ tag: "bool_not", operand: ite.cond }, elseAtom] },
                    ],
                });
                return pushAtom(desugared);
            }
        }
        // Split numeric `a != b` into `(a < b) || (a > b)`
        if (atom.tag === "neq" && isNumericExpr(atom.left) && isNumericExpr(atom.right)) {
            const nextBranches: Expr[][] = [];
            for (const br of branches) {
                nextBranches.push([...br, { tag: "cmp", op: "lt", left: atom.left, right: atom.right }]);
                nextBranches.push([...br, { tag: "cmp", op: "gt", left: atom.left, right: atom.right }]);
                if (nextBranches.length > MAX_DNF_BRANCHES) return false;
            }
            branches = nextBranches;
            return true;
        }
        for (const br of branches) br.push(atom);
        return true;
    };

    for (const c of constraints) {
        if (!pushAtom(c)) return null;
        if (branches.length === 0) return [];
    }
    return branches;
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
                        // Z3 Euclidean integer division: a = q*b + rem with 0 <= rem < |b|
                        const q = r.n > 0n ? ratFloor(mkRat(l.n, r.n)) : ratCeil(mkRat(l.n, r.n));
                        return mkRat(q);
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
    for (const r of [RAT_ZERO, RAT_ONE, RAT_NEG_ONE, mkRat(2n), mkRat(-2n), mkRat(10n), mkRat(-10n)]) add(r);
    for (const e of exprs) walk(e);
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
        const sorts = new Map<string, Sort>();
        for (const c of this.constraints) {
            for (const [k, s] of collectVariables(c)) sorts.set(k, s);
        }

        // Step 1: Eliminate top-level defining equalities (e.g. `result == body`)
        const substitutions: [string, Expr][] = [];
        let working = this.constraints.map(c => toNNF(c, false));

        let changed = true;
        while (changed) {
            changed = false;
            for (let i = 0; i < working.length; i++) {
                const c = working[i]!;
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
                    working.splice(i, 1);
                    working = working.map(w => toNNF(substituteExpr(w, varName!, defExpr!), false));
                    changed = true;
                    break;
                }
            }
        }

        // Step 2: Split into DNF branches (handles Or, Implies, !=, ITE)
        const dnf = splitToDNF(working);
        if (dnf === null) {
            // Too many branches — hand off to Z3 (or try quick concrete witness first)
            const quick = this.tryConcreteSearch(sorts, substitutions, working);
            return quick ?? { status: "unknown" };
        }
        if (dnf.length === 0) {
            return { status: "unsat" };
        }

        // Step 3: Solve each DNF branch independently
        let hasUnknownBranch = false;

        for (const rawBranch of dnf) {
            const brRes = this.solveBranch(rawBranch, sorts, substitutions);
            if (brRes.status === "sat") {
                return brRes;
            }
            if (brRes.status === "unknown") {
                hasUnknownBranch = true;
            }
        }

        return hasUnknownBranch ? { status: "unknown" } : { status: "unsat" };
    }

    private solveBranch(
        rawAtoms: Expr[],
        sorts: Map<string, Sort>,
        substitutions: [string, Expr][],
    ): { status: "sat" | "unsat" | "unknown"; model?: Map<string, ExactVal> } {
        // Resolve boolean variables in this branch first
        const boolAssign = new Map<string, boolean>();
        const remainingBoolVars = new Set<string>();
        const atoms: Expr[] = [];

        for (const a of rawAtoms) {
            if (a.tag === "bool_const") {
                if (!a.value) return { status: "unsat" };
                continue;
            }
            if (a.tag === "bool_var") {
                if (boolAssign.get(a.name) === false) return { status: "unsat" };
                boolAssign.set(a.name, true);
                continue;
            }
            if (a.tag === "bool_not" && a.operand.tag === "bool_var") {
                if (boolAssign.get(a.operand.name) === true) return { status: "unsat" };
                boolAssign.set(a.operand.name, false);
                continue;
            }
            atoms.push(a);
        }

        // Substitute known bool vars
        let substAtoms = atoms;
        for (const [bname, bval] of boolAssign) {
            substAtoms = substAtoms.map(a => toNNF(substituteExpr(a, bname, { tag: "bool_const", value: bval }), false));
        }

        for (const a of substAtoms) {
            for (const [k, s] of collectVariables(a)) {
                if (s === "Bool" && !boolAssign.has(k)) remainingBoolVars.add(k);
            }
        }

        // Case-split up to 4 remaining boolean variables
        if (remainingBoolVars.size > 0) {
            if (remainingBoolVars.size > 4) return { status: "unknown" };
            const [firstBool] = remainingBoolVars;
            const bTrue = this.solveBranch(
                [{ tag: "bool_var", name: firstBool! }, ...substAtoms],
                sorts,
                substitutions,
            );
            if (bTrue.status === "sat") return bTrue;
            const bFalse = this.solveBranch(
                [{ tag: "bool_not", operand: { tag: "bool_var", name: firstBool! } }, ...substAtoms],
                sorts,
                substitutions,
            );
            if (bFalse.status === "sat") return bFalse;
            if (bTrue.status === "unsat" && bFalse.status === "unsat") return { status: "unsat" };
            return { status: "unknown" };
        }

        // Handle any nested Or/And introduced by bool substitution
        const hasCompound = substAtoms.some(a => a.tag === "bool_binop" || a.tag === "bool_const" || a.tag === "bool_var" || a.tag === "bool_not");
        if (hasCompound) {
            const subDnf = splitToDNF(substAtoms);
            if (!subDnf) return { status: "unknown" };
            let anyUnk = false;
            for (const sb of subDnf) {
                const r = this.solveBranch(sb, sorts, substitutions);
                if (r.status === "sat") return r;
                if (r.status === "unknown") anyUnk = true;
            }
            return anyUnk ? { status: "unknown" } : { status: "unsat" };
        }

        // Convert linear atoms to LinIneqs
        const linIneqs: LinIneq[] = [];
        let allLinear = true;

        for (const atom of substAtoms) {
            if (atom.tag === "cmp") {
                const l = toLinear(atom.left);
                const r = toLinear(atom.right);
                if (!l || !r) { allLinear = false; continue; }
                // Convert `l op r` into `Σ c_i x_i <(=) bound`
                let diff: LinExpr;
                let strict: boolean;
                if (atom.op === "lt" || atom.op === "le") {
                    diff = linAdd(l, r, -1); // l - r <(=) 0  =>  coeffs <= -constant
                    strict = atom.op === "lt";
                } else {
                    diff = linAdd(r, l, -1); // r - l <(=) 0
                    strict = atom.op === "gt";
                }
                let bound = ratNeg(diff.constant);
                // Tighten strict pure-Int inequalities: a < b  <=>  a <= b - 1
                if (strict && isPureIntLinExpr(diff, sorts)) {
                    bound = ratSub(bound, RAT_ONE);
                    strict = false;
                }
                linIneqs.push({ coeffs: diff.coeffs, bound, strict });
            } else if (atom.tag === "eq") {
                const l = toLinear(atom.left);
                const r = toLinear(atom.right);
                if (!l || !r) { allLinear = false; continue; }
                const diff1 = linAdd(l, r, -1);
                const diff2 = linAdd(r, l, -1);
                linIneqs.push({ coeffs: diff1.coeffs, bound: ratNeg(diff1.constant), strict: false });
                linIneqs.push({ coeffs: diff2.coeffs, bound: ratNeg(diff2.constant), strict: false });
            } else {
                allLinear = false;
            }
        }

        // Run exact Fourier-Motzkin on all linear atoms
        const fm = runFourierMotzkin(linIneqs, sorts);
        if (fm.status === "unsat") {
            return { status: "unsat" };
        }

        // If ALL atoms were linear and FM succeeded, back-substitute an exact witness!
        if (allLinear && fm.status === "feasible" && fm.trace) {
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
        const concrete = this.tryConcreteSearch(sorts, substitutions, substAtoms, boolAssign);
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

        const candidates = collectConstants(branchAtoms).slice(0, 12);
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

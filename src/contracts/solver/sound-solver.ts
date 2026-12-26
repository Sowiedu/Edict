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

/** Fast exact rational evaluator for constant-only numeric expressions (zero Map allocations). */
function evalConstRat(e: Expr): Rat | null {
    switch (e.tag) {
        case "int_const":
        case "real_const":
            return numToRat(e.value);
        case "unop": {
            const inner = evalConstRat(e.operand);
            return inner ? ratNeg(inner) : null;
        }
        case "binop": {
            const l = evalConstRat(e.left);
            if (!l) return null;
            const r = evalConstRat(e.right);
            if (!r) return null;
            if (e.op === "add") return ratAdd(l, r);
            if (e.op === "sub") return ratSub(l, r);
            if (e.op === "mul") return ratMul(l, r);
            if (e.op === "div" && e.sort === "Real" && r.n !== 0n) return ratDiv(l, r);
            return null;
        }
        default:
            return null;
    }
}

/** Push negations inward (NNF), desugar implies & Bool eq/neq, and fold constant comparisons. */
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
            const op: "lt" | "gt" | "le" | "ge" = negated
                ? (expr.op === "lt" ? "ge" : expr.op === "ge" ? "lt" : expr.op === "gt" ? "le" : "gt")
                : expr.op;
            const lc = evalConstRat(expr.left);
            const rc = lc ? evalConstRat(expr.right) : null;
            if (lc && rc) {
                const c = ratCmp(lc, rc);
                const val = op === "lt" ? c < 0 : op === "le" ? c <= 0 : op === "gt" ? c > 0 : c >= 0;
                return { tag: "bool_const", value: val };
            }
            return negated ? { tag: "cmp", op, left: expr.left, right: expr.right } : expr;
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
            const lc = evalConstRat(expr.left);
            const rc = lc ? evalConstRat(expr.right) : null;
            if (lc && rc) {
                const eqVal = ratCmp(lc, rc) === 0;
                return { tag: "bool_const", value: isEq ? eqVal : !eqVal };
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

interface GuardedClause {
    readonly expr: Expr;
    readonly consequentVars: Set<string>;
    readonly allVars: Set<string>;
    readonly isGuarded: boolean;
    readonly isGoal: boolean;
}

/**
 * Equivalence-preserving NNF flattening that distributes `Implies(cond, And(e1, ..., ek))`
 * and nested `Implies(c1, Implies(c2, e))` into separate top-level guarded NNF clauses
 * without Cartesian blowup. Preserves both SAT and UNSAT identically while recording each
 * clause's consequent variables for sound goal-directed UNSAT slicing.
 */
function flattenImpliesAndTracked(
    items: { expr: Expr; isGoal: boolean }[],
): GuardedClause[] {
    const out: GuardedClause[] = [];

    const pushLeaf = (leafExpr: Expr, negGuards: Expr[], isGoal: boolean): void => {
        const nnfLeaf = toNNF(leafExpr, false);
        if (nnfLeaf.tag === "bool_const" && nnfLeaf.value) return;
        if (nnfLeaf.tag === "bool_binop" && nnfLeaf.op === "and") {
            for (const sub of nnfLeaf.args) pushLeaf(sub, negGuards, isGoal);
            return;
        }
        const isGuarded = negGuards.length > 0;
        const clause = !isGuarded
            ? nnfLeaf
            : mkBoolOr([...negGuards, nnfLeaf]);
        if (clause.tag === "bool_const" && clause.value) return;
        const consequentVars = new Set(collectVariables(nnfLeaf).keys());
        const allVars = !isGuarded
            ? consequentVars
            : new Set(collectVariables(clause).keys());
        out.push({ expr: clause, consequentVars, allVars, isGuarded, isGoal });
    };

    const emit = (e: Expr, negGuards: Expr[], isGoal: boolean): void => {
        if (e.tag === "bool_const") {
            if (e.value) return;
            pushLeaf(e, negGuards, isGoal);
            return;
        }
        if (e.tag === "bool_binop" && e.op === "and") {
            for (const sub of e.args) emit(sub, negGuards, isGoal);
            return;
        }
        if (e.tag === "bool_binop" && e.op === "implies") {
            const negCond = toNNF(e.args[0]!, true);
            if (negCond.tag === "bool_const") {
                // `false => body` is tautology; `true => body` reduces to `body`
                if (negCond.value) return;
                emit(e.args[1]!, negGuards, isGoal);
                return;
            }
            emit(e.args[1]!, [...negGuards, negCond], isGoal);
            return;
        }
        if (e.tag === "bool_not") {
            const inner = e.operand;
            if (inner.tag === "bool_binop" && inner.op === "or") {
                for (const sub of inner.args) emit({ tag: "bool_not", operand: sub }, negGuards, isGoal);
                return;
            }
            if (inner.tag === "bool_binop" && inner.op === "implies") {
                emit(inner.args[0]!, negGuards, isGoal);
                emit({ tag: "bool_not", operand: inner.args[1]! }, negGuards, isGoal);
                return;
            }
            if (inner.tag === "bool_not") {
                emit(inner.operand, negGuards, isGoal);
                return;
            }
        }
        pushLeaf(e, negGuards, isGoal);
    };

    for (const item of items) {
        emit(item.expr, [], item.isGoal);
    }
    return out;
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

/**
 * Check whether a normalized linear inequality is directly implied ("true") or
 * contradicted ("false") by `state.linBounds` in O(1) hash lookups.
 */
function evalLinIneqUnderState(
    iq: LinIneq,
    state: BranchState,
    sorts: Map<string, Sort>,
): "true" | "false" | "unknown" {
    if (isContradiction(iq)) return "false";
    if (iq.coeffs.size === 0) return "true";
    const norm = normalizeLinIneq(iq, sorts);

    const existing = state.linBounds.get(norm.key)?.ineq;
    if (existing) {
        const cmp = ratCmp(existing.bound, norm.ineq.bound);
        if (cmp < 0 || (cmp === 0 && (!norm.ineq.strict || existing.strict))) {
            return "true";
        }
    }

    const opp = state.linBounds.get(norm.negKey)?.ineq;
    if (opp) {
        const sum = ratAdd(norm.ineq.bound, opp.bound);
        if ((norm.ineq.strict || opp.strict) ? sum.n <= 0n : sum.n < 0n) {
            return "false";
        }
    }

    return "unknown";
}

/**
 * Sound O(1)-per-atom truth evaluation of an NNF expression against the current
 * `BranchState` (`boolAssign` and `linBounds`). Returns `"true"` ONLY when
 * mathematically implied by `state`, `"false"` ONLY when mathematically
 * contradicted by `state`, and `"unknown"` otherwise.
 */
function evalExprUnderState(
    expr: Expr,
    state: BranchState,
    sorts: Map<string, Sort>,
): "true" | "false" | "unknown" {
    switch (expr.tag) {
        case "bool_const":
            return expr.value ? "true" : "false";
        case "bool_var": {
            const v = state.boolAssign.get(expr.name);
            return v === undefined ? "unknown" : v ? "true" : "false";
        }
        case "bool_not": {
            const inner = evalExprUnderState(expr.operand, state, sorts);
            return inner === "true" ? "false" : inner === "false" ? "true" : "unknown";
        }
        case "bool_binop": {
            if (expr.op === "and") {
                let allTrue = true;
                for (const a of expr.args) {
                    const r = evalExprUnderState(a, state, sorts);
                    if (r === "false") return "false";
                    if (r !== "true") allTrue = false;
                }
                return allTrue ? "true" : "unknown";
            }
            if (expr.op === "or") {
                let allFalse = true;
                for (const a of expr.args) {
                    const r = evalExprUnderState(a, state, sorts);
                    if (r === "true") return "true";
                    if (r !== "false") allFalse = false;
                }
                return allFalse ? "false" : "unknown";
            }
            return "unknown";
        }
        case "cmp": {
            if (findFirstIte(expr)) return "unknown";
            const l = toLinear(expr.left);
            const r = l ? toLinear(expr.right) : null;
            if (!l || !r) return "unknown";
            const diff = (expr.op === "lt" || expr.op === "le") ? linAdd(l, r, -1) : linAdd(r, l, -1);
            const strict = expr.op === "lt" || expr.op === "gt";
            return evalLinIneqUnderState(
                { coeffs: diff.coeffs, bound: ratNeg(diff.constant), strict },
                state,
                sorts,
            );
        }
        case "eq":
        case "neq": {
            if (findFirstIte(expr)) return "unknown";
            const l = toLinear(expr.left);
            const r = l ? toLinear(expr.right) : null;
            if (!l || !r) return "unknown";
            const d1 = linAdd(l, r, -1);
            const d2 = linAdd(r, l, -1);
            const r1 = evalLinIneqUnderState(
                { coeffs: d1.coeffs, bound: ratNeg(d1.constant), strict: false },
                state,
                sorts,
            );
            const r2 = evalLinIneqUnderState(
                { coeffs: d2.coeffs, bound: ratNeg(d2.constant), strict: false },
                state,
                sorts,
            );
            const eqRes: "true" | "false" | "unknown" =
                r1 === "false" || r2 === "false"
                    ? "false"
                    : r1 === "true" && r2 === "true"
                        ? "true"
                        : "unknown";
            if (expr.tag === "eq") return eqRes;
            return eqRes === "true" ? "false" : eqRes === "false" ? "true" : "unknown";
        }
        default:
            return "unknown";
    }
}

const MAX_EARLY_FM_BOUNDS = 64;

/**
 * Drain all zero-branching constraints from `queue` into `state`, then run
 * equivalence-preserving unit propagation and tautology subsumption on pending
 * `Or` / `neq` clauses until fixpoint.
 *
 * Returns `null` when the branch is proven UNSAT, or the simplified `pending`
 * array otherwise. When `checkEarlyFM` is true and new linear bounds were added
 * while branching clauses remain, runs a bounded Fourier-Motzkin check to prune
 * transitive linear contradictions before splitting unrelated disjunctions.
 */
function drainAndPropagate(
    queue: Expr[],
    state: BranchState,
    sorts: Map<string, Sort>,
    checkEarlyFM: boolean = true,
): Expr[] | null {
    let pending: Expr[] = [];
    const work = [...queue];
    const startBoundsSize = state.linBounds.size;

    const drainWork = (): boolean => {
        for (let wi = 0; wi < work.length; wi++) {
            const c = work[wi]!;
            if (c.tag === "bool_const") {
                if (!c.value) return false;
                continue;
            }
            if (c.tag === "bool_binop" && c.op === "and") {
                for (const sub of c.args) work.push(sub);
                continue;
            }
            if (c.tag === "bool_var" || (c.tag === "bool_not" && c.operand.tag === "bool_var")) {
                if (addAtomToBranch(state, c, sorts) === "unsat") return false;
                continue;
            }
            if (c.tag === "cmp" || c.tag === "eq") {
                if (!findFirstIte(c)) {
                    if (addAtomToBranch(state, c, sorts) === "unsat") return false;
                    continue;
                }
                pending.push(c);
                continue;
            }
            if (c.tag === "neq") {
                if (!findFirstIte(c) && isNumericExpr(c.left) && isNumericExpr(c.right)) {
                    const neqStatus = checkNumericNeq(state, c, sorts);
                    if (neqStatus === "unsat") return false;
                    if (neqStatus === "tautology") continue;
                    pending.push(c);
                    continue;
                }
                if (!findFirstIte(c)) {
                    if (addAtomToBranch(state, c, sorts) === "unsat") return false;
                    continue;
                }
                pending.push(c);
                continue;
            }
            if (c.tag === "bool_binop" && c.op === "or") {
                pending.push(c);
                continue;
            }
            if (addAtomToBranch(state, c, sorts) === "unsat") return false;
        }
        work.length = 0;
        return true;
    };

    if (!drainWork()) return null;

    // Fixpoint unit propagation & tautology subsumption on pending Or / neq clauses
    if (pending.length > 0 && (state.linBounds.size > 0 || state.boolAssign.size > 0)) {
        let propagated = true;
        while (propagated && pending.length > 0) {
            propagated = false;
            const nextPending: Expr[] = [];
            for (let i = 0; i < pending.length; i++) {
                const p = pending[i]!;
                if (p.tag === "bool_binop" && p.op === "or") {
                    let satisfied = false;
                    const kept: Expr[] = [];
                    for (const d of p.args) {
                        const ev = evalExprUnderState(d, state, sorts);
                        if (ev === "true") {
                            satisfied = true;
                            break;
                        }
                        if (ev !== "false") {
                            kept.push(d);
                        }
                    }
                    if (satisfied) continue;
                    if (kept.length === 0) return null;
                    if (kept.length === 1) {
                        work.push(kept[0]!);
                        propagated = true;
                        continue;
                    }
                    nextPending.push(kept.length === p.args.length ? p : mkBoolOr(kept));
                } else if (
                    p.tag === "neq" &&
                    !findFirstIte(p) &&
                    isNumericExpr(p.left) &&
                    isNumericExpr(p.right)
                ) {
                    const neqStatus = checkNumericNeq(state, p, sorts);
                    if (neqStatus === "unsat") return null;
                    if (neqStatus === "tautology") continue;
                    nextPending.push(p);
                } else {
                    nextPending.push(p);
                }
            }
            pending = nextPending;
            if (propagated && !drainWork()) return null;
        }
    }

    // Early transitive linear UNSAT check before splitting remaining branches
    if (
        checkEarlyFM &&
        pending.length > 0 &&
        state.linBounds.size >= 2 &&
        state.linBounds.size <= MAX_EARLY_FM_BOUNDS &&
        state.linBounds.size > startBoundsSize
    ) {
        const fm = runFourierMotzkin([...state.linBounds.values()].map(e => e.ineq), sorts);
        if (fm.status === "unsat") return null;
    }

    return pending;
}

/**
 * 100%-sound flat non-branching linear UNSAT fast-path.
 * Collects ONLY top-level non-branching Boolean and linear constraints (handling
 * pre-NNF `Not(cmp)` and De Morgan `Not(Or(...))` as well) and checks whether
 * that conjunction subset alone is UNSAT via Fourier-Motzkin.
 */
function tryFlatLinearUnsat(clauses: Expr[], sorts: Map<string, Sort>): boolean {
    const state = createEmptyBranchState();
    const stack: Expr[] = [];
    for (let i = clauses.length - 1; i >= 0; i--) stack.push(clauses[i]!);

    while (stack.length > 0) {
        const c = stack.pop()!;
        if (c.tag === "bool_const") {
            if (!c.value) return true;
            continue;
        }
        if (c.tag === "bool_binop" && c.op === "and") {
            for (let i = c.args.length - 1; i >= 0; i--) stack.push(c.args[i]!);
            continue;
        }
        if (c.tag === "bool_not") {
            const inner = c.operand;
            if (inner.tag === "bool_const") {
                if (inner.value) return true;
                continue;
            }
            if (inner.tag === "bool_var") {
                if (addAtomToBranch(state, c, sorts) === "unsat") return true;
                continue;
            }
            if (inner.tag === "bool_not") {
                stack.push(inner.operand);
                continue;
            }
            if (inner.tag === "bool_binop" && inner.op === "or") {
                for (let i = inner.args.length - 1; i >= 0; i--) {
                    stack.push({ tag: "bool_not", operand: inner.args[i]! });
                }
                continue;
            }
            if (inner.tag === "bool_binop" && inner.op === "implies") {
                stack.push({ tag: "bool_not", operand: inner.args[1]! });
                stack.push(inner.args[0]!);
                continue;
            }
            if (inner.tag === "cmp" && !findFirstIte(inner)) {
                const flipped: Record<string, "lt" | "gt" | "le" | "ge"> = {
                    lt: "ge", ge: "lt", gt: "le", le: "gt",
                };
                const atom: Expr = { tag: "cmp", op: flipped[inner.op]!, left: inner.left, right: inner.right };
                if (addAtomToBranch(state, atom, sorts) === "unsat") return true;
                continue;
            }
            if (inner.tag === "neq" && !findFirstIte(inner) && !isBoolExpr(inner.left) && !isBoolExpr(inner.right)) {
                const atom: Expr = { tag: "eq", left: inner.left, right: inner.right };
                if (addAtomToBranch(state, atom, sorts) === "unsat") return true;
                continue;
            }
            continue;
        }
        if (c.tag === "bool_var") {
            if (addAtomToBranch(state, c, sorts) === "unsat") return true;
            continue;
        }
        if ((c.tag === "cmp" || c.tag === "eq") && !findFirstIte(c)) {
            if (c.tag === "eq" && (isBoolExpr(c.left) || isBoolExpr(c.right))) continue;
            if (addAtomToBranch(state, c, sorts) === "unsat") return true;
            continue;
        }
    }

    if (state.linBounds.size < 2) return false;
    const linIneqs: LinIneq[] = [...state.linBounds.values()].map(e => e.ineq);
    return runFourierMotzkin(linIneqs, sorts).status === "unsat";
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
            // implies (short-circuit: false ==> _ is true)
            const a = evalExact(expr.args[0]!, env);
            if (a === false) return true;
            if (typeof a !== "boolean") return null;
            const b = evalExact(expr.args[1]!, env);
            return typeof b === "boolean" ? b : null;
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
 * Sound UNSAT-only bounded branch prover shared by all over-approximation passes.
 * Returns `true` ONLY when every reachable branch is proven UNSAT via linear
 * Fourier-Motzkin or interval contradiction within the leaf/step budget.
 * Returns `false` on any feasible leaf or budget abort so callers fall through safely.
 */
function proveAllBranchesUnsat(
    constraints: Expr[],
    sorts: Map<string, Sort>,
    maxLeaves: number = MAX_ABS_LEAVES,
    maxSteps: number = MAX_ABS_STEPS,
): boolean {
    let absLeaves = 0;
    let absSteps = 0;
    let aborted = false;

    const proveAllUnsat = (queue: Expr[], state: BranchState): boolean => {
        if (aborted) return false;
        absSteps++;
        if (absSteps > maxSteps) {
            aborted = true;
            return false;
        }

        const pending = drainAndPropagate(queue, state, sorts, true);
        if (pending === null) return true;

        if (pending.length === 0) {
            absLeaves++;
            if (absLeaves > maxLeaves) {
                aborted = true;
                return false;
            }
            const linIneqs: LinIneq[] = [...state.linBounds.values()].map(e => e.ineq);
            const fm = runFourierMotzkin(linIneqs, sorts);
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
        const recheck = checkNumericNeq(state, neqExpr, sorts);
        if (recheck === "unsat") return true;
        if (recheck === "tautology") return proveAllUnsat(rest, state);

        if (!proveAllUnsat([{ tag: "cmp", op: "lt", left: neqExpr.left, right: neqExpr.right }, ...rest], cloneBranchState(state))) {
            return false;
        }
        return proveAllUnsat([{ tag: "cmp", op: "gt", left: neqExpr.left, right: neqExpr.right }, ...rest], state);
    };

    return proveAllUnsat(constraints, createEmptyBranchState()) && !aborted;
}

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

    return proveAllBranchesUnsat([...absBounds, ...abstracted], absSorts);
}

// =============================================================================
// Variable-Partitioned Additive Separability for Sums of Coupled ITEs
// =============================================================================

const MAX_SEP_ADDENDS = 256;
const MAX_SEP_COMP_VARS = 3;
const MAX_SEP_COMP_ITES = 12;
const MAX_SEP_COMP_LEAVES = 64;
const MAX_SEP_COMP_STEPS = 512;
const MAX_SEP_FM_INEQS = 128;

function exprNumericSort(e: Expr): "Int" | "Real" {
    switch (e.tag) {
        case "real_const":
        case "real_var":
            return "Real";
        case "binop":
        case "unop":
            return e.sort === "Real" ? "Real" : "Int";
        case "ite":
            return exprNumericSort(e.thenExpr) === "Real" || exprNumericSort(e.elseExpr) === "Real"
                ? "Real"
                : "Int";
        default:
            return "Int";
    }
}

function isConstNumericExpr(e: Expr): boolean {
    const l = toLinear(e);
    return l !== null && l.coeffs.size === 0;
}

function negateNumericExpr(e: Expr): Expr {
    if (e.tag === "int_const") return { tag: "int_const", value: -e.value };
    if (e.tag === "real_const") return { tag: "real_const", value: -e.value };
    if (e.tag === "unop" && e.op === "neg") return e.operand;
    return { tag: "unop", op: "neg", operand: e, sort: exprNumericSort(e) };
}

function countItes(e: Expr): number {
    switch (e.tag) {
        case "ite":
            return 1 + countItes(e.cond) + countItes(e.thenExpr) + countItes(e.elseExpr);
        case "binop":
            return countItes(e.left) + countItes(e.right);
        case "unop":
            return countItes(e.operand);
        case "cmp":
        case "eq":
        case "neq":
            return countItes(e.left) + countItes(e.right);
        case "bool_not":
            return countItes(e.operand);
        case "bool_binop": {
            let n = 0;
            for (const a of e.args) n += countItes(a);
            return n;
        }
        default:
            return 0;
    }
}

function isAdditiveNode(e: Expr): boolean {
    return (
        (e.tag === "binop" && (e.op === "add" || e.op === "sub")) ||
        (e.tag === "unop" && e.op === "neg")
    );
}

/**
 * Flatten an additive numeric expression across `+`, binary `-`, unary `-`,
 * and constant scalar distribution `c * (a + b)` into a list of signed addends.
 * Returns `false` if the addend count exceeds `maxAddends`.
 */
function flattenAdditive(
    e: Expr,
    sign: 1 | -1,
    out: Expr[],
    maxAddends: number = MAX_SEP_ADDENDS,
): boolean {
    if (out.length > maxAddends) return false;
    if (e.tag === "binop" && e.op === "add") {
        return flattenAdditive(e.left, sign, out, maxAddends) && flattenAdditive(e.right, sign, out, maxAddends);
    }
    if (e.tag === "binop" && e.op === "sub") {
        return flattenAdditive(e.left, sign, out, maxAddends)
            && flattenAdditive(e.right, (sign === 1 ? -1 : 1), out, maxAddends);
    }
    if (e.tag === "unop" && e.op === "neg") {
        return flattenAdditive(e.operand, (sign === 1 ? -1 : 1), out, maxAddends);
    }
    if (e.tag === "binop" && e.op === "mul") {
        let constFactor: Expr | null = null;
        let inner: Expr | null = null;
        if (isConstNumericExpr(e.left) && isAdditiveNode(e.right)) {
            constFactor = e.left;
            inner = e.right;
        } else if (isConstNumericExpr(e.right) && isAdditiveNode(e.left)) {
            constFactor = e.right;
            inner = e.left;
        }
        if (constFactor && inner) {
            const innerAddends: Expr[] = [];
            if (!flattenAdditive(inner, 1, innerAddends, maxAddends - out.length)) {
                return false;
            }
            const signedConst = sign === 1 ? constFactor : negateNumericExpr(constFactor);
            for (const term of innerAddends) {
                const sort: Sort = exprNumericSort(signedConst) === "Real" || exprNumericSort(term) === "Real"
                    ? "Real"
                    : "Int";
                out.push({ tag: "binop", op: "mul", left: signedConst, right: term, sort });
                if (out.length > maxAddends) return false;
            }
            return true;
        }
    }
    out.push(sign === 1 ? e : negateNumericExpr(e));
    return out.length <= maxAddends;
}

function buildAdditiveSum(terms: Expr[]): Expr {
    if (terms.length === 0) return INT_ZERO_EXPR;
    let acc = terms[0]!;
    for (let i = 1; i < terms.length; i++) {
        const next = terms[i]!;
        const sort: Sort = exprNumericSort(acc) === "Real" || exprNumericSort(next) === "Real"
            ? "Real"
            : "Int";
        acc = { tag: "binop", op: "add", left: acc, right: next, sort };
    }
    return acc;
}

/**
 * Project a linear polytope + defining equality `targetVar == lin` onto
 * `targetVar` by Fourier-Motzkin elimination of all other variables.
 * Returns sound rational bounds `{ min, max }` (`null` on an unbounded/aborted side).
 */
function boundLinearInPolytope(
    lin: LinExpr,
    branchIneqs: LinIneq[],
    baseSorts: Map<string, Sort>,
    allInt: boolean,
): { min: Rat | null; max: Rat | null } {
    const targetVar = "__sep_proj_v";
    const localSorts = new Map(baseSorts);
    localSorts.set(targetVar, allInt ? "Int" : "Real");

    // targetVar - lin <= 0  and  lin - targetVar <= 0
    const diffPos = linAdd(linVar(targetVar), lin, -1);
    const diffNeg = linAdd(lin, linVar(targetVar), -1);
    const initial: LinIneq[] = [
        ...branchIneqs,
        { coeffs: diffPos.coeffs, bound: ratNeg(diffPos.constant), strict: false },
        { coeffs: diffNeg.coeffs, bound: ratNeg(diffNeg.constant), strict: false },
    ];

    const initMap = new Map<string, { ineq: LinIneq; negKey: string }>();
    for (const iq of initial) {
        if (isContradiction(iq)) return { min: null, max: null };
        if (iq.coeffs.size === 0) continue;
        const norm = normalizeLinIneq(iq, localSorts);
        if (insertNormalizedIneq(initMap, norm) === "unsat") {
            return { min: null, max: null };
        }
    }

    let current = [...initMap.values()].map(e => e.ineq);

    while (true) {
        const varCounts = new Map<string, { pos: number; neg: number }>();
        for (const iq of current) {
            for (const [v, c] of iq.coeffs) {
                if (v === targetVar) continue;
                const cnt = varCounts.get(v) ?? { pos: 0, neg: 0 };
                if (c.n > 0n) cnt.pos++;
                else cnt.neg++;
                varCounts.set(v, cnt);
            }
        }
        if (varCounts.size === 0) break;

        let bestVar = "";
        let bestCost = Infinity;
        for (const [v, cnt] of varCounts) {
            const cost = cnt.pos * cnt.neg;
            if (bestVar === "" || cost < bestCost) {
                bestVar = v;
                bestCost = cost;
            }
        }

        const pos: LinIneq[] = [];
        const neg: LinIneq[] = [];
        const nextMap = new Map<string, { ineq: LinIneq; negKey: string }>();

        for (const iq of current) {
            const c = iq.coeffs.get(bestVar);
            if (!c) {
                const norm = normalizeLinIneq(iq, localSorts);
                if (insertNormalizedIneq(nextMap, norm) === "unsat") {
                    return { min: null, max: null };
                }
            } else if (c.n > 0n) {
                pos.push(iq);
            } else {
                neg.push(iq);
            }
        }

        for (const p of pos) {
            const cp = p.coeffs.get(bestVar)!;
            for (const n of neg) {
                const cn = ratNeg(n.coeffs.get(bestVar)!);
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
                if (isContradiction(combined)) return { min: null, max: null };
                if (coeffs.size === 0) continue;
                const norm = normalizeLinIneq(combined, localSorts);
                if (insertNormalizedIneq(nextMap, norm) === "unsat") {
                    return { min: null, max: null };
                }
                if (nextMap.size > MAX_SEP_FM_INEQS) {
                    return { min: null, max: null };
                }
            }
        }

        current = [...nextMap.values()].map(e => e.ineq);
    }

    let min: Rat | null = null;
    let max: Rat | null = null;
    for (const iq of current) {
        if (iq.coeffs.size !== 1) continue;
        const c = iq.coeffs.get(targetVar);
        if (!c) continue;
        const rhs = ratDiv(iq.bound, c);
        if (c.n > 0n) {
            const hi = allInt
                ? mkRat(iq.strict ? (rhs.d === 1n ? rhs.n - 1n : ratFloor(rhs)) : ratFloor(rhs))
                : rhs;
            if (max === null || ratCmp(hi, max) < 0) max = hi;
        } else {
            const lo = allInt
                ? mkRat(iq.strict ? (rhs.d === 1n ? rhs.n + 1n : ratCeil(rhs)) : ratCeil(rhs))
                : rhs;
            if (min === null || ratCmp(lo, min) > 0) min = lo;
        }
    }

    return { min, max };
}

type ComponentBoundsResult =
    | { unsat: true }
    | { unsat: false; min: Rat | null; max: Rat | null; allInt: boolean }
    | null;

/**
 * Compute sound lower/upper bounds `[min, max]` for a small variable-isolated
 * component expression `compExpr` subject to background constraints `bgConstraints`
 * over the same variables.
 *
 * Only excludes branches mathematically proven UNSAT via linear FM or interval
 * contradiction, guaranteeing `[min, max]` is a 100% sound over-approximation.
 */
function computeComponentBounds(
    compExpr: Expr,
    bgConstraints: Expr[],
    sorts: Map<string, Sort>,
): ComponentBoundsResult {
    const allInt = exprNumericSort(compExpr) === "Int";
    let leaves = 0;
    let steps = 0;
    let aborted = false;
    let hasLeaf = false;
    let min: Rat | null = null;
    let max: Rat | null = null;

    const mergeLeafBounds = (leafMin: Rat | null, leafMax: Rat | null) => {
        if (!hasLeaf) {
            min = leafMin;
            max = leafMax;
            hasLeaf = true;
            return;
        }
        if (min === null || leafMin === null) min = null;
        else if (ratCmp(leafMin, min) < 0) min = leafMin;
        if (max === null || leafMax === null) max = null;
        else if (ratCmp(leafMax, max) > 0) max = leafMax;
    };

    const exploreComp = (curExpr: Expr, queue: Expr[], state: BranchState): void => {
        if (aborted) return;
        steps++;
        if (steps > MAX_SEP_COMP_STEPS) {
            aborted = true;
            return;
        }

        const pending: Expr[] = [];
        const work = [...queue];
        for (let wi = 0; wi < work.length; wi++) {
            const c = work[wi]!;
            if (c.tag === "bool_const") {
                if (!c.value) return;
                continue;
            }
            if (c.tag === "bool_binop" && c.op === "and") {
                for (const sub of c.args) work.push(sub);
                continue;
            }
            if (c.tag === "bool_var" || (c.tag === "bool_not" && c.operand.tag === "bool_var")) {
                if (addAtomToBranch(state, c, sorts) === "unsat") return;
                continue;
            }
            if (c.tag === "cmp" || c.tag === "eq") {
                if (!findFirstIte(c)) {
                    if (addAtomToBranch(state, c, sorts) === "unsat") return;
                    continue;
                }
                pending.push(c);
                continue;
            }
            if (c.tag === "neq") {
                if (!findFirstIte(c) && isNumericExpr(c.left) && isNumericExpr(c.right)) {
                    const neqStatus = checkNumericNeq(state, c, sorts);
                    if (neqStatus === "unsat") return;
                    if (neqStatus === "tautology") continue;
                    pending.push(c);
                    continue;
                }
                if (!findFirstIte(c)) {
                    if (addAtomToBranch(state, c, sorts) === "unsat") return;
                    continue;
                }
                pending.push(c);
                continue;
            }
            if (c.tag === "bool_binop" && c.op === "or") {
                pending.push(c);
                continue;
            }
            if (addAtomToBranch(state, c, sorts) === "unsat") return;
        }

        // Split ITEs inside the component expression first
        const exprIte = findFirstIte(curExpr);
        if (exprIte) {
            const thenExpr = replaceFirstIte(curExpr, exprIte, exprIte.thenExpr);
            const elseExpr = replaceFirstIte(curExpr, exprIte, exprIte.elseExpr);
            exploreComp(thenExpr, [toNNF(exprIte.cond, false), ...pending], cloneBranchState(state));
            if (aborted) return;
            exploreComp(elseExpr, [toNNF(exprIte.cond, true), ...pending], state);
            return;
        }

        // Early pruning: if curExpr is a constant already inside [min, max],
        // remaining branch splits cannot widen the bounds regardless of feasibility.
        const linCheck = toLinear(curExpr);
        if (
            hasLeaf &&
            linCheck &&
            linCheck.coeffs.size === 0 &&
            (min === null || ratCmp(linCheck.constant, min) >= 0) &&
            (max === null || ratCmp(linCheck.constant, max) <= 0)
        ) {
            return;
        }

        if (pending.length === 0) {
            leaves++;
            if (leaves > MAX_SEP_COMP_LEAVES) {
                aborted = true;
                return;
            }
            const linIneqs: LinIneq[] = [...state.linBounds.values()].map(e => e.ineq);
            const fm = runFourierMotzkin(linIneqs, sorts);
            if (fm.status === "unsat") return;
            if (state.hasNonLinear && checkIntervalUnsat(state.atoms, fm.singleVarIneqs)) return;

            if (!linCheck) {
                aborted = true;
                return;
            }
            if (linCheck.coeffs.size === 0) {
                mergeLeafBounds(linCheck.constant, linCheck.constant);
            } else {
                const proj = boundLinearInPolytope(linCheck, linIneqs, sorts, allInt);
                mergeLeafBounds(proj.min, proj.max);
            }
            return;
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
            exploreComp(curExpr, [toNNF(ite.cond, false), toNNF(thenAtom, false), ...rest], cloneBranchState(state));
            if (aborted) return;
            exploreComp(curExpr, [toNNF(ite.cond, true), toNNF(elseAtom, false), ...rest], state);
            return;
        }

        if (pickKind === "or") {
            const orExpr = chosen as Extract<Expr, { tag: "bool_binop" }>;
            for (let i = 0; i < orExpr.args.length; i++) {
                const nextState = i === orExpr.args.length - 1 ? state : cloneBranchState(state);
                exploreComp(curExpr, [orExpr.args[i]!, ...rest], nextState);
                if (aborted) return;
            }
            return;
        }

        const neqExpr = chosen as Extract<Expr, { tag: "neq" }>;
        const recheck = checkNumericNeq(state, neqExpr, sorts);
        if (recheck === "unsat") return;
        if (recheck === "tautology") {
            exploreComp(curExpr, rest, state);
            return;
        }
        exploreComp(curExpr, [{ tag: "cmp", op: "lt", left: neqExpr.left, right: neqExpr.right }, ...rest], cloneBranchState(state));
        if (aborted) return;
        exploreComp(curExpr, [{ tag: "cmp", op: "gt", left: neqExpr.left, right: neqExpr.right }, ...rest], state);
    };

    exploreComp(compExpr, bgConstraints, createEmptyBranchState());
    if (aborted) return null;
    if (!hasLeaf) return { unsat: true };
    return { unsat: false, min, max, allInt };
}

/**
 * 100% SOUND over-approximation fast path for variable-partitioned separable sums of ITEs:
 *
 * When a constraint contains an additive sum of terms across independent variable groups
 * (e.g. `count_a(p1..p7) + count_b(p1..p7) + count_c(p1..p7) <= 7` where each variable `p_i`
 * has 3 mutually-exclusive ITEs), partitions the addends into connected components by shared
 * free variables (via union-find), computes exact sound local bounds `[min_k, max_k]` for each
 * small component (incorporating any top-level parameter bounds over that component's variables),
 * replaces each component sum with a bounded fresh variable `s_k`, and checks UNSAT linearly.
 *
 * Returns `true` ONLY when proven UNSAT. Returns `false` otherwise so the exact solver runs.
 */
function trySeparableIteSumUnsat(
    working: Expr[],
    baseSorts: Map<string, Sort>,
): boolean {
    // Collect small-variable top-level background constraints (e.g. 0 <= p_i < 4)
    const topConjuncts: { expr: Expr; vars: Set<string> }[] = [];
    const stack = [...working].reverse();
    while (stack.length > 0) {
        const item = stack.pop()!;
        if (item.tag === "bool_binop" && item.op === "and") {
            for (let i = item.args.length - 1; i >= 0; i--) stack.push(item.args[i]!);
        } else if (item.tag !== "bool_const") {
            const vars = new Set(collectVariables(item).keys());
            if (vars.size > 0 && vars.size <= MAX_SEP_COMP_VARS) {
                topConjuncts.push({ expr: item, vars });
            }
        }
    }

    const sepSorts = new Map(baseSorts);
    const compVarCache = new Map<string, Expr>();
    const sepBounds: Expr[] = [];
    let sepCounter = 0;
    let provenUnsat = false;

    const getBgForVars = (compVars: Set<string>): Expr[] => {
        const out: Expr[] = [];
        for (const tc of topConjuncts) {
            let subset = true;
            for (const v of tc.vars) {
                if (!compVars.has(v)) { subset = false; break; }
            }
            if (subset) out.push(tc.expr);
        }
        return out;
    };

    const abstractSeparableSum = (expr: Expr): Expr | null => {
        if (provenUnsat) return null;
        const addends: Expr[] = [];
        if (!flattenAdditive(expr, 1, addends) || addends.length < 2) return null;

        const constAddends: Expr[] = [];
        const varAddends: { term: Expr; vars: string[] }[] = [];
        for (const term of addends) {
            const vars = [...collectVariables(term).keys()];
            if (vars.length === 0) constAddends.push(term);
            else varAddends.push({ term, vars });
        }
        if (varAddends.length < 2) return null;

        // Union-find over free variable names
        const parent = new Map<string, string>();
        const find = (x: string): string => {
            let cur = x;
            while (parent.get(cur) !== cur) {
                const p = parent.get(cur)!;
                parent.set(cur, parent.get(p)!);
                cur = p;
            }
            return cur;
        };
        const union = (a: string, b: string) => {
            const ra = find(a);
            const rb = find(b);
            if (ra !== rb) parent.set(ra, rb);
        };

        for (const va of varAddends) {
            const first = va.vars[0]!;
            if (!parent.has(first)) parent.set(first, first);
            for (let i = 1; i < va.vars.length; i++) {
                const v = va.vars[i]!;
                if (!parent.has(v)) parent.set(v, v);
                union(first, v);
            }
        }

        const compMap = new Map<string, { terms: Expr[]; vars: Set<string>; iteCount: number }>();
        let totalItes = 0;
        let maxCompItes = 0;

        for (const va of varAddends) {
            const root = find(va.vars[0]!);
            let comp = compMap.get(root);
            if (!comp) {
                comp = { terms: [], vars: new Set(), iteCount: 0 };
                compMap.set(root, comp);
            }
            comp.terms.push(va.term);
            for (const v of va.vars) comp.vars.add(v);
            const cItes = countItes(va.term);
            comp.iteCount += cItes;
            totalItes += cItes;
            if (comp.iteCount > maxCompItes) maxCompItes = comp.iteCount;
        }

        // Trigger only when >= 2 independent variable components and coupled/many ITEs
        if (compMap.size < 2 || totalItes === 0 || (maxCompItes < 2 && totalItes <= 4)) {
            return null;
        }

        let abstractedAny = false;
        const rebuiltTerms: Expr[] = [...constAddends];

        for (const comp of compMap.values()) {
            if (
                comp.iteCount === 0 ||
                comp.vars.size > MAX_SEP_COMP_VARS ||
                comp.iteCount > MAX_SEP_COMP_ITES
            ) {
                rebuiltTerms.push(...comp.terms);
                continue;
            }

            const key = comp.terms.map(exprKey).sort().join(" + ");
            const cached = compVarCache.get(key);
            if (cached) {
                rebuiltTerms.push(cached);
                abstractedAny = true;
                continue;
            }

            const compExpr = buildAdditiveSum(comp.terms);
            const bg = getBgForVars(comp.vars);
            const bounds = computeComponentBounds(compExpr, bg, baseSorts);
            if (bounds && bounds.unsat) {
                provenUnsat = true;
                return null;
            }
            if (bounds && (bounds.min !== null || bounds.max !== null)) {
                const sName = `__sep_${sepCounter++}`;
                const sSort: Sort = bounds.allInt ? "Int" : "Real";
                const sVar: Expr = sSort === "Int"
                    ? { tag: "int_var", name: sName }
                    : { tag: "real_var", name: sName };
                const loBound = bounds.min !== null ? mkRatBoundExpr(sVar, bounds.min, "ge") : null;
                const hiBound = bounds.max !== null ? mkRatBoundExpr(sVar, bounds.max, "le") : null;
                if (loBound || hiBound) {
                    sepSorts.set(sName, sSort);
                    if (loBound) sepBounds.push(loBound);
                    if (hiBound) sepBounds.push(hiBound);
                    compVarCache.set(key, sVar);
                    rebuiltTerms.push(sVar);
                    abstractedAny = true;
                    continue;
                }
            }

            rebuiltTerms.push(...comp.terms);
        }

        if (!abstractedAny) return null;
        return buildAdditiveSum(rebuiltTerms);
    };

    const rewriteExpr = (e: Expr): Expr => {
        if (provenUnsat) return e;
        switch (e.tag) {
            case "cmp":
            case "eq":
            case "neq": {
                if (
                    isNumericExpr(e.left) &&
                    isNumericExpr(e.right) &&
                    countItes(e.left) + countItes(e.right) > 0
                ) {
                    const diffSort: Sort = exprNumericSort(e.left) === "Real" || exprNumericSort(e.right) === "Real"
                        ? "Real"
                        : "Int";
                    const diff: Expr = { tag: "binop", op: "sub", left: e.left, right: e.right, sort: diffSort };
                    const absDiff = abstractSeparableSum(diff);
                    if (absDiff) {
                        const zero: Expr = diffSort === "Real"
                            ? { tag: "real_const", value: 0 }
                            : INT_ZERO_EXPR;
                        return { ...e, left: absDiff, right: zero };
                    }
                }
                const left = rewriteExpr(e.left);
                const right = rewriteExpr(e.right);
                return left === e.left && right === e.right ? e : { ...e, left, right };
            }
            case "binop": {
                if (e.op === "add" || e.op === "sub") {
                    const abs = abstractSeparableSum(e);
                    if (abs) return abs;
                }
                const left = rewriteExpr(e.left);
                const right = rewriteExpr(e.right);
                return left === e.left && right === e.right ? e : { ...e, left, right };
            }
            case "unop": {
                const abs = abstractSeparableSum(e);
                if (abs) return abs;
                const operand = rewriteExpr(e.operand);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "bool_not": {
                const operand = rewriteExpr(e.operand);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "bool_binop": {
                let changed = false;
                const args = e.args.map(a => {
                    const na = rewriteExpr(a);
                    if (na !== a) changed = true;
                    return na;
                });
                return changed ? { ...e, args } : e;
            }
            case "ite": {
                const cond = rewriteExpr(e.cond);
                const thenExpr = rewriteExpr(e.thenExpr);
                const elseExpr = rewriteExpr(e.elseExpr);
                return cond === e.cond && thenExpr === e.thenExpr && elseExpr === e.elseExpr
                    ? e
                    : { ...e, cond, thenExpr, elseExpr };
            }
            default:
                return e;
        }
    };

    const abstracted = working.map(rewriteExpr);
    if (provenUnsat) return true;
    if (compVarCache.size === 0) return false;

    const combined = [...sepBounds, ...abstracted];
    if (proveAllBranchesUnsat(combined, sepSorts)) return true;
    return tryBoundedIteRangeUnsat(combined, sepSorts);
}

// =============================================================================
// Sound Nonlinear Arithmetic Over-Approximation (div / mod / nonlinear mul)
// =============================================================================

const MAX_NL_ABS_LEAVES = 128;
const MAX_NL_ABS_STEPS = 1024;

function isConstNonZeroIntDivisor(e: Expr): boolean {
    const l = toLinear(e);
    return (
        l !== null &&
        l.coeffs.size === 0 &&
        l.constant.d === 1n &&
        l.constant.n !== 0n &&
        l.constant.n >= MIN_SAFE_BIG &&
        l.constant.n <= MAX_SAFE_BIG
    );
}

function isConstNonZeroRealDivisor(e: Expr): boolean {
    const l = toLinear(e);
    return l !== null && l.coeffs.size === 0 && l.constant.n !== 0n;
}

function flattenTopAnd(list: Expr[]): Expr[] {
    const out: Expr[] = [];
    const stack = [...list].reverse();
    while (stack.length > 0) {
        const item = stack.pop()!;
        if (item.tag === "bool_binop" && item.op === "and") {
            for (let i = item.args.length - 1; i >= 0; i--) {
                stack.push(item.args[i]!);
            }
        } else if (item.tag === "bool_const" && item.value) {
            continue;
        } else {
            out.push(item);
        }
    }
    return out;
}

/**
 * Returns true if `e` contains any nonlinear arithmetic sub-term (post-Step-1b:
 * variable-variable `mul`, `mod`, `Int` `div`, non-constant-divisor `Real` `div`,
 * or non-finite numeric constants).
 */
function exprHasNonLinear(e: Expr): boolean {
    switch (e.tag) {
        case "int_const":
        case "real_const":
            return numToRat(e.value) === null;
        case "unop":
            return exprHasNonLinear(e.operand);
        case "binop":
            if (exprHasNonLinear(e.left) || exprHasNonLinear(e.right)) return true;
            if (e.op === "mod") return true;
            if (e.op === "div") {
                if (e.sort === "Real") return !isConstNonZeroRealDivisor(e.right);
                return true;
            }
            if (e.op === "mul") {
                return !isConstNumericExpr(e.left) && !isConstNumericExpr(e.right);
            }
            return false;
        case "cmp":
        case "eq":
        case "neq":
            return exprHasNonLinear(e.left) || exprHasNonLinear(e.right);
        case "bool_not":
            return exprHasNonLinear(e.operand);
        case "bool_binop":
            return e.args.some(exprHasNonLinear);
        case "ite":
            return exprHasNonLinear(e.cond) || exprHasNonLinear(e.thenExpr) || exprHasNonLinear(e.elseExpr);
        default:
            return false;
    }
}

/**
 * Partition conjunction clauses into variable-disjoint connected components via
 * Union-Find over free variables. Components are returned purely-linear first,
 * ordered smallest-first so independent linear contradictions prove UNSAT fast.
 */
function partitionConnectedComponents(clauses: Expr[]): { clauses: Expr[]; hasNonLinear: boolean }[] {
    const n = clauses.length;
    if (n === 0) return [];

    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;

    const find = (x: number): number => {
        let cur = x;
        while (parent[cur]! !== cur) {
            parent[cur] = parent[parent[cur]!]!;
            cur = parent[cur]!;
        }
        return cur;
    };
    const union = (a: number, b: number) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[ra] = rb;
    };

    const firstByVar = new Map<string, number>();
    for (let i = 0; i < n; i++) {
        for (const v of collectVariables(clauses[i]!).keys()) {
            const first = firstByVar.get(v);
            if (first === undefined) firstByVar.set(v, i);
            else union(first, i);
        }
    }

    const groups = new Map<number, { clauses: Expr[]; hasNonLinear: boolean }>();
    for (let i = 0; i < n; i++) {
        const root = find(i);
        let g = groups.get(root);
        if (!g) {
            g = { clauses: [], hasNonLinear: false };
            groups.set(root, g);
        }
        const c = clauses[i]!;
        g.clauses.push(c);
        if (!g.hasNonLinear && exprHasNonLinear(c)) g.hasNonLinear = true;
    }

    return [...groups.values()].sort((a, b) => {
        if (a.hasNonLinear !== b.hasNonLinear) return a.hasNonLinear ? 1 : -1;
        return a.clauses.length - b.clauses.length;
    });
}

/**
 * 100%-sound UNSAT check for a single clause subset / connected component.
 * Returns `true` ONLY when proven mathematically UNSAT; never returns false UNSAT.
 */
function proveComponentUnsat(
    compClauses: Expr[],
    sorts: Map<string, Sort>,
): boolean {
    if (compClauses.some(c => c.tag === "bool_const" && !c.value)) return true;
    if (proveAllBranchesUnsat(compClauses, sorts, MAX_NL_ABS_LEAVES, MAX_NL_ABS_STEPS)) {
        return true;
    }
    if (tryBoundedIteRangeUnsat(compClauses, sorts)) {
        return true;
    }
    return trySeparableIteSumUnsat(compClauses, sorts);
}

/**
 * 100% SOUND over-approximation fast path for nonlinear arithmetic (`/` with
 * variable divisor, `%`, or nonlinear `*`):
 *
 * Replaces each nonlinear arithmetic sub-term with a fresh unconstrained Int/Real
 * variable while preserving structural sharing (identical sub-terms map to the
 * SAME fresh variable via `exprKey`), then solves each resulting connected
 * component independently.
 *
 * Proves contracts like `clamp((a * 100 + half) / denom, 0, 100) => 0 <= result <= 100`
 * in < 1ms without Z3. Returns `true` ONLY when the abstracted system is UNSAT
 * (which mathematically guarantees the original system is UNSAT). Returns `false`
 * on any feasible/unknown result so the exact/interval/concrete solver runs.
 */
function tryNonlinearOverApproxUnsat(
    working: Expr[],
    baseSorts: Map<string, Sort>,
): boolean {
    const absSorts = new Map(baseSorts);
    const nlVarMap = new Map<string, Expr>();
    let nlCounter = 0;

    const getOrCreateNlVar = (rebuilt: Expr, sort: Sort): Expr => {
        const key = `${sort}:${exprKey(rebuilt)}`;
        const existing = nlVarMap.get(key);
        if (existing) return existing;
        const name = `__nl_${nlCounter++}`;
        absSorts.set(name, sort);
        const v: Expr = sort === "Real"
            ? { tag: "real_var", name }
            : { tag: "int_var", name };
        nlVarMap.set(key, v);
        return v;
    };

    const abstractPass = (e: Expr, abstractAllIntDiv: boolean): Expr => {
        switch (e.tag) {
            case "real_const": {
                if (numToRat(e.value) === null) {
                    return getOrCreateNlVar(e, "Real");
                }
                return e;
            }
            case "binop": {
                const left = abstractPass(e.left, abstractAllIntDiv);
                const right = abstractPass(e.right, abstractAllIntDiv);
                const rebuilt: Extract<Expr, { tag: "binop" }> =
                    left === e.left && right === e.right ? e : { ...e, left, right };
                const sort: Sort = rebuilt.sort === "Real" ? "Real" : "Int";

                if (rebuilt.op === "mod") {
                    return getOrCreateNlVar(rebuilt, sort);
                }
                if (rebuilt.op === "div") {
                    if (rebuilt.sort === "Real") {
                        if (!isConstNonZeroRealDivisor(rebuilt.right)) {
                            return getOrCreateNlVar(rebuilt, sort);
                        }
                        return rebuilt;
                    }
                    // Int division: keep constant-divisor total Int div for exact linearization on pass 1
                    if (!abstractAllIntDiv && isConstNonZeroIntDivisor(rebuilt.right) && isTotalIntExpr(rebuilt.left)) {
                        return rebuilt;
                    }
                    return getOrCreateNlVar(rebuilt, sort);
                }
                if (rebuilt.op === "mul") {
                    if (!isConstNumericExpr(rebuilt.left) && !isConstNumericExpr(rebuilt.right)) {
                        return getOrCreateNlVar(rebuilt, sort);
                    }
                    return rebuilt;
                }
                return rebuilt;
            }
            case "unop": {
                const operand = abstractPass(e.operand, abstractAllIntDiv);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "cmp":
            case "eq":
            case "neq": {
                const left = abstractPass(e.left, abstractAllIntDiv);
                const right = abstractPass(e.right, abstractAllIntDiv);
                return left === e.left && right === e.right ? e : { ...e, left, right };
            }
            case "bool_not": {
                const operand = abstractPass(e.operand, abstractAllIntDiv);
                return operand === e.operand ? e : { ...e, operand };
            }
            case "bool_binop": {
                let changed = false;
                const args = e.args.map(a => {
                    const na = abstractPass(a, abstractAllIntDiv);
                    if (na !== a) changed = true;
                    return na;
                });
                return changed ? { ...e, args } : e;
            }
            case "ite": {
                const cond = abstractPass(e.cond, abstractAllIntDiv);
                const thenExpr = abstractPass(e.thenExpr, abstractAllIntDiv);
                const elseExpr = abstractPass(e.elseExpr, abstractAllIntDiv);
                return cond === e.cond && thenExpr === e.thenExpr && elseExpr === e.elseExpr
                    ? e
                    : { ...e, cond, thenExpr, elseExpr };
            }
            default:
                return e;
        }
    };

    // Pass 1: abstract nonlinear div/mod/mul bottom-up (preserving newly-total const Int divs)
    let absWorking = working.map(c => abstractPass(c, false));
    if (nlVarMap.size === 0) return false;

    // Linearize any constant-divisor Int divisions that became total after pass 1
    absWorking = rewriteConstIntDiv(absWorking, absSorts);

    // Pass 2: abstract any remaining unrewritten Int div (e.g. divisor 0 or overflow)
    absWorking = flattenTopAnd(absWorking.map(c => toNNF(abstractPass(c, true), false)));

    // Partition abstracted clauses into connected components so unrelated
    // nonlinear bindings (which often disconnect once `mul`/`div` is abstracted)
    // cannot exhaust branch budgets on the linear goal component.
    const components = partitionConnectedComponents(absWorking);
    for (const comp of components) {
        if (proveComponentUnsat(comp.clauses, absSorts)) {
            return true;
        }
    }
    return false;
}

/**
 * 100%-sound UNSAT slicing for mixed linear/nonlinear constraint sets:
 *   1. Connected-component decomposition: if any purely-linear variable-disjoint
 *      component is UNSAT, the whole conjunction is mathematically UNSAT.
 *   2. Linear-clause-subset UNSAT check: dropping all clauses that contain
 *      nonlinear ops (even when they share parameters like `age >= 0` with the
 *      integer goal) is a strictly weaker conjunction; if any connected component
 *      of the remaining linear clauses is UNSAT, the full conjunction is UNSAT.
 *   3. Per-component nonlinear over-approximation when >= 2 components exist.
 */
function trySlicedUnsat(
    working: Expr[],
    sorts: Map<string, Sort>,
): boolean {
    if (working.length < 2) return false;
    // Fast-path skip: flat purely-linear conjunctions with no nonlinear ops or
    // disjunctions/ITEs are solved directly in microseconds by Step 2.
    let hasNonLinear = false;
    let hasBranching = false;
    for (let i = 0; i < working.length; i++) {
        const c = working[i]!;
        if (!hasNonLinear && exprHasNonLinear(c)) hasNonLinear = true;
        if (!hasBranching && (c.tag === "bool_binop" || c.tag === "ite")) hasBranching = true;
        if (hasNonLinear) break;
    }
    if (!hasNonLinear && !hasBranching) return false;

    const components = partitionConnectedComponents(working);

    // 1. Disjoint purely-linear connected components (smallest first)
    if (components.length >= 2) {
        for (const comp of components) {
            if (!comp.hasNonLinear && proveComponentUnsat(comp.clauses, sorts)) {
                return true;
            }
        }
    }

    // 2. Linear-clause-subset UNSAT check (breaks links through shared params like `age >= 0`)
    const linearOnly = working.filter(c => !exprHasNonLinear(c));
    if (linearOnly.length > 0 && linearOnly.length < working.length) {
        const linearComponents = partitionConnectedComponents(linearOnly);
        for (const comp of linearComponents) {
            if (proveComponentUnsat(comp.clauses, sorts)) {
                return true;
            }
        }
    }

    // 3. Per-component nonlinear over-approximation for multi-component systems
    if (components.length >= 2) {
        for (const comp of components) {
            if (comp.hasNonLinear && tryNonlinearOverApproxUnsat(comp.clauses, sorts)) {
                return true;
            }
        }
    }

    return false;
}

function ratToExpr(r: Rat, targetSort: Sort): Expr | null {
    if (r.n < MIN_SAFE_BIG || r.n > MAX_SAFE_BIG || r.d > MAX_SAFE_BIG) return null;
    if (r.d === 1n) {
        return targetSort === "Int"
            ? { tag: "int_const", value: Number(r.n) }
            : { tag: "real_const", value: Number(r.n) };
    }
    if (targetSort === "Int") return null;
    return {
        tag: "binop",
        op: "div",
        left: { tag: "real_const", value: Number(r.n) },
        right: { tag: "real_const", value: Number(r.d) },
        sort: "Real",
    };
}

function substituteKnownModel(
    expr: Expr,
    numModel: Map<string, Rat>,
    boolAssign: Map<string, boolean>,
): Expr {
    switch (expr.tag) {
        case "int_var": {
            const v = numModel.get(expr.name);
            if (!v) return expr;
            return ratToExpr(v, "Int") ?? expr;
        }
        case "real_var": {
            const v = numModel.get(expr.name);
            if (!v) return expr;
            return ratToExpr(v, "Real") ?? expr;
        }
        case "bool_var": {
            const b = boolAssign.get(expr.name);
            return b !== undefined ? { tag: "bool_const", value: b } : expr;
        }
        case "binop":
            return {
                ...expr,
                left: substituteKnownModel(expr.left, numModel, boolAssign),
                right: substituteKnownModel(expr.right, numModel, boolAssign),
            };
        case "unop":
            return { ...expr, operand: substituteKnownModel(expr.operand, numModel, boolAssign) };
        case "cmp":
        case "eq":
        case "neq":
            return {
                ...expr,
                left: substituteKnownModel(expr.left, numModel, boolAssign),
                right: substituteKnownModel(expr.right, numModel, boolAssign),
            };
        case "bool_not":
            return { ...expr, operand: substituteKnownModel(expr.operand, numModel, boolAssign) };
        case "bool_binop":
            return { ...expr, args: expr.args.map(a => substituteKnownModel(a, numModel, boolAssign)) };
        case "ite":
            return {
                ...expr,
                cond: substituteKnownModel(expr.cond, numModel, boolAssign),
                thenExpr: substituteKnownModel(expr.thenExpr, numModel, boolAssign),
                elseExpr: substituteKnownModel(expr.elseExpr, numModel, boolAssign),
            };
        default:
            return expr;
    }
}

// =============================================================================
// Structural ITE Abstraction, Goal-Directed UNSAT Slicing & Exact ITE CSE
// =============================================================================

/**
 * Compute structural keys bottom-up in O(AST size) using a memo map so deeply
 * nested shared ITEs never trigger quadratic string recomputation.
 */
function exprKeyMemo(e: Expr, memo: Map<Expr, string>): string {
    const hit = memo.get(e);
    if (hit !== undefined) return hit;
    let k: string;
    switch (e.tag) {
        case "int_const": k = `i:${e.value}`; break;
        case "real_const": k = `r:${e.value}`; break;
        case "bool_const": k = `b:${e.value}`; break;
        case "int_var": k = `iv:${e.name}`; break;
        case "real_var": k = `rv:${e.name}`; break;
        case "bool_var": k = `bv:${e.name}`; break;
        case "unop": k = `(-${e.sort}:${exprKeyMemo(e.operand, memo)})`; break;
        case "binop": k = `(${e.op}:${e.sort}:${exprKeyMemo(e.left, memo)},${exprKeyMemo(e.right, memo)})`; break;
        case "cmp": k = `(${e.op}:${exprKeyMemo(e.left, memo)},${exprKeyMemo(e.right, memo)})`; break;
        case "eq": k = `(eq:${exprKeyMemo(e.left, memo)},${exprKeyMemo(e.right, memo)})`; break;
        case "neq": k = `(neq:${exprKeyMemo(e.left, memo)},${exprKeyMemo(e.right, memo)})`; break;
        case "bool_not": k = `(!${exprKeyMemo(e.operand, memo)})`; break;
        case "bool_binop": k = `(${e.op}:${e.args.map(a => exprKeyMemo(a, memo)).join(",")})`; break;
        case "ite": k = `(ite:${exprKeyMemo(e.cond, memo)}?${exprKeyMemo(e.thenExpr, memo)}:${exprKeyMemo(e.elseExpr, memo)})`; break;
    }
    memo.set(e, k);
    return k;
}

/**
 * Replace every maximal `ite` sub-expression with a shared unconstrained variable
 * keyed by structural identity (`exprKeyMemo`).
 *
 * 100% SOUND over-approximation for UNSAT: any model of the original clauses
 * extends to a model of the abstracted clauses by assigning each fresh variable
 * the value of its ITE. Thus `UNSAT(abstracted) => UNSAT(original)`.
 */
function abstractSharedItesForUnsat(
    tracked: GuardedClause[],
    baseSorts: Map<string, Sort>,
): { clauses: GuardedClause[]; sorts: Map<string, Sort>; abstractedCount: number } {
    const keyMemo = new Map<Expr, string>();
    const absSorts = new Map(baseSorts);
    const iteVarMap = new Map<string, Expr>();
    let counter = 0;

    const rewrite = (e: Expr): Expr => {
        if (e.tag === "ite") {
            const sort: Sort = isBoolExpr(e) ? "Bool" : exprNumericSort(e);
            const key = `${sort}:${exprKeyMemo(e, keyMemo)}`;
            const existing = iteVarMap.get(key);
            if (existing) return existing;
            const name = `__ite_u_${counter++}`;
            absSorts.set(name, sort);
            const v: Expr =
                sort === "Bool"
                    ? { tag: "bool_var", name }
                    : sort === "Real"
                        ? { tag: "real_var", name }
                        : { tag: "int_var", name };
            iteVarMap.set(key, v);
            return v;
        }
        switch (e.tag) {
            case "binop": {
                const left = rewrite(e.left);
                const right = rewrite(e.right);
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
            default:
                return e;
        }
    };

    const clauses: GuardedClause[] = [];
    for (const tc of tracked) {
        const expr = rewrite(tc.expr);
        if (expr === tc.expr) {
            clauses.push(tc);
        } else {
            const allVars = new Set(collectVariables(expr).keys());
            // For guarded Or clauses `Or(negGuards..., consequent)`, the last disjunct
            // is the consequent; recompute its free vars after ITE abstraction.
            const conseqExpr =
                tc.isGuarded && expr.tag === "bool_binop" && expr.op === "or" && expr.args.length >= 2
                    ? expr.args[expr.args.length - 1]!
                    : expr;
            const consequentVars =
                conseqExpr === expr
                    ? allVars
                    : new Set(collectVariables(conseqExpr).keys());
            clauses.push({ expr, consequentVars, allVars, isGuarded: tc.isGuarded, isGoal: tc.isGoal });
        }
    }

    return { clauses, sorts: absSorts, abstractedCount: iteVarMap.size };
}

/**
 * 100%-sound goal-directed UNSAT slicing over `GuardedClause[]`.
 *
 * Pass 1 (consequent closure): starts from clauses originating from the negated
 * goal and pulls in only clauses whose consequent mentions a relevant variable,
 * pruning dead output fields (e.g. sibling record fields) and unrelated auxiliary
 * axioms.
 *
 * Pass 2 (1-hop guard-axiom closure): expands relevant variables with guard vars
 * of Pass-1 clauses so branch-reachability axioms (e.g. `bytes_byte_at` bounds
 * used in an `if` guard) are included when needed.
 *
 * Returns `true` ONLY when a subset of `clauses` is mathematically proven UNSAT.
 */
function runGoalSlicePasses(
    clauses: GuardedClause[],
    sorts: Map<string, Sort>,
    allowFullCheck: boolean,
): boolean {
    const n = clauses.length;
    if (n === 0) return false;

    const selected = new Uint8Array(n);
    const relVars = new Set<string>();
    let selectedCount = 0;

    for (let i = 0; i < n; i++) {
        if (clauses[i]!.isGoal) {
            selected[i] = 1;
            selectedCount++;
            for (const v of clauses[i]!.allVars) relVars.add(v);
        }
    }
    if (selectedCount === 0) return false;

    const closeConsequents = (): void => {
        let added = true;
        while (added) {
            added = false;
            for (let i = 0; i < n; i++) {
                if (selected[i]) continue;
                const c = clauses[i]!;
                let hit = false;
                for (const v of c.consequentVars) {
                    if (relVars.has(v)) {
                        hit = true;
                        break;
                    }
                }
                if (hit) {
                    selected[i] = 1;
                    selectedCount++;
                    for (const v of c.consequentVars) relVars.add(v);
                    added = true;
                }
            }
        }
    };

    const collectSelectedExprs = (): Expr[] => {
        const out: Expr[] = [];
        for (let i = 0; i < n; i++) {
            if (selected[i]) out.push(clauses[i]!.expr);
        }
        return out;
    };

    // Pass 0: strict-subset closure (only clauses whose consequentVars ⊆ relVars).
    // Prevents unrelated multi-variable bridging constraints (e.g. `data_start + size + 2 <= len`)
    // from dragging extra variables and branching clauses into self-contained 1-var / k-var proofs.
    let pass0Added = false;
    for (let i = 0; i < n; i++) {
        if (selected[i]) continue;
        const c = clauses[i]!;
        if (c.consequentVars.size === 0) continue;
        let isSubset = true;
        for (const v of c.consequentVars) {
            if (!relVars.has(v)) {
                isSubset = false;
                break;
            }
        }
        if (isSubset) {
            selected[i] = 1;
            selectedCount++;
            pass0Added = true;
        }
    }
    if (pass0Added && (selectedCount < n || allowFullCheck)) {
        const slice0 = collectSelectedExprs();
        if (tryFlatLinearUnsat(slice0, sorts)) return true;
        if (proveAllBranchesUnsat(slice0, sorts, MAX_NL_ABS_LEAVES, MAX_NL_ABS_STEPS)) {
            return true;
        }
    }

    // Pass 1: consequent-only closure
    const countAfterPass0 = selectedCount;
    closeConsequents();
    if ((selectedCount > countAfterPass0 || !pass0Added) && (selectedCount < n || allowFullCheck)) {
        const slice1 = collectSelectedExprs();
        if (tryFlatLinearUnsat(slice1, sorts)) return true;
        if (proveAllBranchesUnsat(slice1, sorts, MAX_NL_ABS_LEAVES, MAX_NL_ABS_STEPS)) {
            return true;
        }
    }

    // Pass 2: 1-hop guard-axiom closure (include axioms for variables in selected guards)
    const countAfterPass1 = selectedCount;
    for (let i = 0; i < n; i++) {
        if (selected[i]) {
            for (const v of clauses[i]!.allVars) relVars.add(v);
        }
    }
    closeConsequents();
    if (selectedCount > countAfterPass1 && (selectedCount < n || allowFullCheck)) {
        const slice2 = collectSelectedExprs();
        if (tryFlatLinearUnsat(slice2, sorts)) return true;
        if (proveAllBranchesUnsat(slice2, sorts, MAX_NL_ABS_LEAVES, MAX_NL_ABS_STEPS)) {
            return true;
        }
    }

    return false;
}

/**
 * 100%-sound combined structural-ITE-abstraction + goal-directed UNSAT fast-path.
 *
 * 1. If any clause contains an `ite`, abstracts structurally identical maximal
 *    ITEs to shared fresh variables, checks flat linear UNSAT immediately (proves
 *    contradictions like `E >= 0 && E < 0` on cloned ITEs in < 0.05 ms), and runs
 *    goal-directed slicing over the abstracted clauses.
 * 2. When no ITEs exist (or ITE values are needed), runs goal-directed slicing
 *    directly on the exact clauses when enough clauses exist to benefit from pruning.
 */
function tryGoalSlicedUnsat(
    tracked: GuardedClause[],
    sorts: Map<string, Sort>,
): boolean {
    if (tracked.length < 2) return false;

    const abs = abstractSharedItesForUnsat(tracked, sorts);
    if (abs.abstractedCount > 0) {
        const absExprs = abs.clauses.map(c => c.expr);
        if (tryFlatLinearUnsat(absExprs, abs.sorts)) return true;
        if (runGoalSlicePasses(abs.clauses, abs.sorts, true)) return true;
    }

    if (tracked.length >= 6) {
        if (runGoalSlicePasses(tracked, sorts, false)) return true;
    }

    return false;
}

/**
 * Exact bottom-up Common Subexpression Elimination (CSE) for repeated `ite`
 * sub-expressions. Whenever an `ite` occurs >= 2 times across `working`, lifts it
 * ONCE into a fresh definitional variable `__cse_k == ite` and replaces every
 * occurrence with `__cse_k`.
 *
 * 100% equisatisfiable (preserves both UNSAT and SAT models identically) and
 * prevents exponential re-splitting of cloned let-bound / inlined ITE trees.
 */
function cseRepeatedItes(working: Expr[], sorts: Map<string, Sort>): Expr[] {
    const keyMemo = new Map<Expr, string>();
    const iteCounts = new Map<string, number>();

    const countWalk = (e: Expr): void => {
        switch (e.tag) {
            case "ite": {
                countWalk(e.cond);
                countWalk(e.thenExpr);
                countWalk(e.elseExpr);
                const k = exprKeyMemo(e, keyMemo);
                iteCounts.set(k, (iteCounts.get(k) ?? 0) + 1);
                break;
            }
            case "binop": countWalk(e.left); countWalk(e.right); break;
            case "unop": countWalk(e.operand); break;
            case "cmp": case "eq": case "neq": countWalk(e.left); countWalk(e.right); break;
            case "bool_not": countWalk(e.operand); break;
            case "bool_binop": for (const a of e.args) countWalk(a); break;
            default: break;
        }
    };

    for (const c of working) countWalk(c);

    let hasRepeated = false;
    for (const cnt of iteCounts.values()) {
        if (cnt >= 2) {
            hasRepeated = true;
            break;
        }
    }
    if (!hasRepeated) return working;

    const cseVarByOrigKey = new Map<string, Expr>();
    const defConstraints: Expr[] = [];
    let cseCounter = 0;

    const rewrite = (e: Expr): Expr => {
        switch (e.tag) {
            case "ite": {
                const origKey = exprKeyMemo(e, keyMemo);
                const existing = cseVarByOrigKey.get(origKey);
                if (existing) return existing;

                const cond = rewrite(e.cond);
                const thenExpr = rewrite(e.thenExpr);
                const elseExpr = rewrite(e.elseExpr);
                const rebuilt: Expr =
                    cond === e.cond && thenExpr === e.thenExpr && elseExpr === e.elseExpr
                        ? e
                        : { ...e, cond, thenExpr, elseExpr };

                if ((iteCounts.get(origKey) ?? 0) >= 2) {
                    const sort: Sort = isBoolExpr(rebuilt) ? "Bool" : exprNumericSort(rebuilt);
                    const name = `__cse_${cseCounter++}`;
                    sorts.set(name, sort);
                    const v: Expr =
                        sort === "Bool"
                            ? { tag: "bool_var", name }
                            : sort === "Real"
                                ? { tag: "real_var", name }
                                : { tag: "int_var", name };
                    cseVarByOrigKey.set(origKey, v);
                    if (sort === "Bool") {
                        defConstraints.push(toNNF({ tag: "eq", left: v, right: rebuilt }, false));
                    } else {
                        defConstraints.push({ tag: "eq", left: v, right: rebuilt });
                    }
                    return v;
                }
                return rebuilt;
            }
            case "binop": {
                const left = rewrite(e.left);
                const right = rewrite(e.right);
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
            default:
                return e;
        }
    };

    const rewritten = working.map(rewrite);
    if (defConstraints.length === 0) return working;
    return flattenTopAnd([...rewritten, ...defConstraints]);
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

        // Step 0: Track goal clauses (last added constraint is typically Not(post/pre))
        // and run a 100%-sound pre-substitution flat linear UNSAT check whenever
        // branching or ITE-equality constraints exist (prevents Step 1 from cloning
        // complex ITEs into trivial contradictory linear bounds).
        const prefixFlat = this.constraints.length > 1
            ? flattenTopAnd(this.constraints.slice(0, -1))
            : [];
        const goalFlat = flattenTopAnd([this.constraints[this.constraints.length - 1]!]);
        let rawWorking: Expr[] = [...prefixFlat, ...goalFlat];
        let rawIsGoal: boolean[] = [
            ...prefixFlat.map(() => false),
            ...goalFlat.map(() => true),
        ];

        const hasComplexRaw = rawWorking.some(c =>
            c.tag === "bool_binop" ||
            c.tag === "ite" ||
            (c.tag === "eq" && findFirstIte(c) !== null),
        );
        if (hasComplexRaw && tryFlatLinearUnsat(rawWorking, sorts)) {
            return { status: "unsat" };
        }

        // Step 1: Eliminate top-level defining equalities
        // (e.g. `result == body` for Int, Real, AND Bool) BEFORE `toNNF` expands Bool `eq`.
        const substitutions: [string, Expr][] = [];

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
                    const eqWasGoal = rawIsGoal[i]!;
                    substitutions.push([varName, defExpr]);
                    rawWorking.splice(i, 1);
                    rawIsGoal.splice(i, 1);
                    const nextRaw: Expr[] = [];
                    const nextGoal: boolean[] = [];
                    for (let j = 0; j < rawWorking.length; j++) {
                        const w = rawWorking[j]!;
                        const wGoal = rawIsGoal[j]! || (eqWasGoal && occursIn(varName, w));
                        const subbed = substituteExpr(w, varName, defExpr);
                        const flat = flattenTopAnd([subbed]);
                        for (const f of flat) {
                            nextRaw.push(f);
                            nextGoal.push(wGoal);
                        }
                    }
                    rawWorking = nextRaw;
                    rawIsGoal = nextGoal;
                    changed = true;
                    break;
                }
            }
        }

        // Step 1b: Linearize constant-divisor integer divisions (`expr / K`, truncated toward zero)
        const preDivLen = rawWorking.length;
        rawWorking = rewriteConstIntDiv(rawWorking, sorts);
        while (rawIsGoal.length < rawWorking.length) rawIsGoal.push(false);
        if (rawWorking.length < preDivLen) rawIsGoal.length = rawWorking.length;

        // Convert remaining constraints to NNF while distributing `Implies(cond, And(...))`
        // into per-field guarded clauses without Cartesian blowup.
        const trackedWorking = flattenImpliesAndTracked(
            rawWorking.map((expr, i) => ({ expr, isGoal: rawIsGoal[i] ?? false })),
        );
        const working = trackedWorking.map(t => t.expr);
        if (working.some(c => c.tag === "bool_const" && !c.value)) {
            return { status: "unsat" };
        }

        // Step 1b2: Fast flat linear UNSAT check when branching clauses remain
        const hasBranching = working.some(
            c =>
                (c.tag === "bool_binop" && c.op === "or") ||
                c.tag === "neq" ||
                findFirstIte(c) !== null,
        );
        if (hasBranching && tryFlatLinearUnsat(working, sorts)) {
            return { status: "unsat" };
        }

        // Step 1b3: 100%-sound structural ITE abstraction + goal-directed UNSAT slicing
        // Proves cloned-ITE contradictions (`E >= 0 && E < 0`) and multi-field record
        // postconditions (`result.body_start >= 0`) without splitting unrelated branches.
        if (hasBranching && tryGoalSlicedUnsat(trackedWorking, sorts)) {
            return { status: "unsat" };
        }

        // Step 1c: 100%-sound UNSAT slicing (connected components + linear-clause subset)
        // Proves pure linear goals UNSAT immediately even when unrelated nonlinear Float/Int
        // bindings exist in the same function (both disjoint and sharing params like `age >= 0`).
        if (trySlicedUnsat(working, sorts)) {
            return { status: "unsat" };
        }

        // Step 1d: Fast 100%-sound bounded-ITE range-abstraction UNSAT check (avoids DNF explosion
        // on sums of independent multi-branch constant-leaf helper ITEs)
        if (tryBoundedIteRangeUnsat(working, sorts)) {
            return { status: "unsat" };
        }

        // Step 1e: Fast 100%-sound variable-partitioned additive separability UNSAT check
        // (groups coupled ITEs per independent variable component and bounds each component)
        if (trySeparableIteSumUnsat(working, sorts)) {
            return { status: "unsat" };
        }

        // Step 1f: Fast 100%-sound nonlinear arithmetic over-approximation UNSAT check
        // (abstracts variable-divisor div/mod/nonlinear mul to shared fresh variables)
        if (tryNonlinearOverApproxUnsat(working, sorts)) {
            return { status: "unsat" };
        }

        // Step 2: Priority-staged DFS branch exploration with exact bottom-up ITE CSE,
        // unit propagation, and incremental pruning
        const exploreWorking = hasBranching ? cseRepeatedItes(working, sorts) : working;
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

            // Phase 1: Drain zero-branching constraints, run unit propagation & early FM pruning
            const pending = drainAndPropagate(queue, state, sorts, true);
            if (pending === null) return null;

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

        const satHit = explore(exploreWorking, createEmptyBranchState());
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

        // If FM succeeded, back-substitute an exact witness and verify against ALL original constraints.
        // Even when `state.hasNonLinear` is true, verifying a candidate model via `verifyModelAgainstAll`
        // is 100% sound and recovers fast SAT counterexamples for broken linear goals alongside unrelated
        // nonlinear Float/Int bindings.
        if (fm.status === "feasible" && fm.trace) {
            const numModel = backSubstituteFM(fm.trace, sorts);
            if (numModel) {
                const combined = new Map<string, ExactVal>(boolAssign);
                for (const [k, v] of numModel) combined.set(k, v);
                for (const [k, s] of sorts) {
                    if (!combined.has(k)) combined.set(k, s === "Bool" ? false : RAT_ZERO);
                }
                const verified = verifyModelAgainstAll(this.constraints, combined, substitutions);
                if (verified) return { status: "sat", model: verified };

                // 1-pass residual refinement: substitute FM-determined vars into nonlinear atoms
                // (e.g. `roundFloat(rate * age)` once `rate` and `age` are concrete) and solve the
                // resulting linear residual for remaining unconstrained vars like `__roundFloat_0`.
                if (state.hasNonLinear) {
                    const residualIneqs: LinIneq[] = [];
                    for (const atom of substAtoms) {
                        const sub = substituteKnownModel(atom, numModel, boolAssign);
                        residualIneqs.push(...atomToLinIneqs(sub));
                    }
                    if (residualIneqs.length > 0) {
                        const resFm = runFourierMotzkin(residualIneqs, sorts);
                        if (resFm.status === "feasible" && resFm.trace) {
                            const resModel = backSubstituteFM(resFm.trace, sorts);
                            if (resModel) {
                                const refined = new Map<string, ExactVal>(combined);
                                for (const [k, v] of resModel) refined.set(k, v);
                                const verifiedRefined = verifyModelAgainstAll(
                                    this.constraints,
                                    refined,
                                    substitutions,
                                );
                                if (verifiedRefined) return { status: "sat", model: verifiedRefined };
                            }
                        }
                    }
                }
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

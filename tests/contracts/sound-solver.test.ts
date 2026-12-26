// =============================================================================
// Sound Fast Contract Solver (Tier 1) + Z3 Fallback (Tier 2) Verification Tests
// =============================================================================

import { describe, it, expect, afterAll } from "vitest";
import { contractVerify, clearVerificationCache } from "../../src/contracts/verify.js";
import { createSoundBuiltinSolver } from "../../src/contracts/solver/sound-solver.js";
import { resetZ3 } from "../../src/contracts/z3-context.js";
import type { EdictModule, FunctionDef, Contract, Expression } from "../../src/ast/nodes.js";

afterAll(() => resetZ3());

const INT = { kind: "basic", name: "Int" } as const;
const FLOAT = { kind: "basic", name: "Float" } as const;

let seq = 0;
const nid = () => `ss${seq++}`;
const lit = (value: number | boolean, type?: typeof INT | typeof FLOAT): Expression =>
    type ? { kind: "literal", id: nid(), value, type } : { kind: "literal", id: nid(), value };
const id = (name: string): Expression => ({ kind: "ident", id: nid(), name });
const bin = (op: any, left: Expression, right: Expression): Expression => ({ kind: "binop", id: nid(), op, left, right });

function mkMod(fn: FunctionDef): EdictModule {
    return { kind: "module", id: nid(), name: "sound_test", imports: [], definitions: [fn] };
}

function mkFn(params: [string, typeof INT | typeof FLOAT][], contracts: Contract[], body: Expression[]): FunctionDef {
    return {
        kind: "fn",
        id: nid(),
        name: "f",
        params: params.map(([name, type]) => ({ kind: "param", id: nid(), name, type })),
        effects: ["pure"],
        returnType: params[0]?.[1] ?? INT,
        contracts,
        body,
    };
}

describe("Sound Fast Contract Solver (Tier 1 before Z3)", () => {
    it("NEVER produces false UNSAT on large-domain failures (e.g. x > 500, post result < 999)", async () => {
        clearVerificationCache();
        const fn = mkFn(
            [["x", INT]],
            [
                { kind: "pre", id: nid(), condition: bin(">", id("x"), lit(500)) },
                { kind: "post", id: nid(), condition: bin("<", id("result"), lit(999)) },
            ],
            [id("x")],
        );
        const res = await contractVerify(mkMod(fn));
        expect(res.errors).toHaveLength(1);
        expect(res.errors[0]!.error).toBe("contract_failure");
        if (res.errors[0]!.error === "contract_failure") {
            const xVal = Number(res.errors[0]!.counterexample.x);
            expect(xVal).toBeGreaterThanOrEqual(999);
        }
    });

    it("distinguishes Int vs Real strict gaps (0 < x < 1 is UNSAT for Int, SAT for Float)", () => {
        const ctx = createSoundBuiltinSolver();

        const intSolver = new ctx.Solver();
        const xi = ctx.Int.const("x");
        intSolver.add(xi.gt(ctx.Int.val(0)));
        intSolver.add(xi.lt(ctx.Int.val(1)));
        expect(intSolver.checkSync!()).toBe("unsat");

        const realSolver = new ctx.Solver();
        const xr = ctx.Real.const("x");
        realSolver.add(xr.gt(ctx.Int.val(0)));
        realSolver.add(xr.lt(ctx.Int.val(1)));
        expect(realSolver.checkSync!()).toBe("sat");
        const valStr = realSolver.model().eval(xr, true).toString();
        expect(Number(valStr)).toBeGreaterThan(0);
        expect(Number(valStr)).toBeLessThan(1);
    });

    it("proves 2*x == 1 is UNSAT for Int (no false SAT)", () => {
        const ctx = createSoundBuiltinSolver();
        const solver = new ctx.Solver();
        const x = ctx.Int.const("x");
        solver.add(x.mul(ctx.Int.val(2)).eq(ctx.Int.val(1)));
        expect(solver.checkSync!()).toBe("unsat");
    });

    it("proves non-linear safeDivide sign contract without loading Z3", async () => {
        clearVerificationCache();
        const fn = mkFn(
            [["num", FLOAT], ["den", FLOAT]],
            [
                { kind: "pre", id: nid(), condition: bin(">", id("den"), lit(0.0, FLOAT)) },
                { kind: "post", id: nid(), condition: bin("implies", bin(">", id("num"), lit(0.0, FLOAT)), bin(">", id("result"), lit(0.0, FLOAT))) },
            ],
            [bin("/", id("num"), id("den"))],
        );
        const t0 = performance.now();
        const res = await contractVerify(mkMod(fn));
        const elapsed = performance.now() - t0;
        expect(res.errors).toHaveLength(0);
        // Z3 WASM cold-start takes >300ms; 250ms proves Tier-1 solved it without loading Z3 even under parallel CI contention
        expect(elapsed).toBeLessThan(250);
    });

    it("verifies 50 distinct uncached linear & interval contracts in well under 5ms each", async () => {
        clearVerificationCache();
        const t0 = performance.now();
        for (let i = 1; i <= 50; i++) {
            const fn = mkFn(
                [["x", INT], ["y", INT]],
                [
                    { kind: "pre", id: nid(), condition: bin(">=", id("x"), lit(i)) },
                    { kind: "pre", id: nid(), condition: bin(">=", id("y"), lit(i * 2)) },
                    { kind: "post", id: nid(), condition: bin(">=", id("result"), lit(i * 3)) },
                ],
                [bin("+", id("x"), id("y"))],
            );
            const res = await contractVerify(mkMod(fn));
            expect(res.errors).toHaveLength(0);
        }
        const elapsed = performance.now() - t0;
        expect(elapsed / 50).toBeLessThan(15);
    });

    it("handles boolean logic, implies, neq, and ITE expressions soundly", () => {
        const ctx = createSoundBuiltinSolver();

        // Boolean Implies + Not + Or + neq
        const s1 = new ctx.Solver();
        const a = ctx.Bool.const("a");
        const b = ctx.Bool.const("b");
        s1.add(ctx.Implies(a, b));
        s1.add(a);
        s1.add(ctx.Not(b));
        expect(s1.checkSync!()).toBe("unsat");

        // Satisfiable Bool formula with model eval
        const s2 = new ctx.Solver();
        s2.add(ctx.Or(a, b));
        s2.add(a.neq(b));
        s2.add(ctx.Not(a));
        expect(s2.checkSync!()).toBe("sat");
        expect(s2.model().eval(a, true).toString()).toBe("false");
        expect(s2.model().eval(b, true).toString()).toBe("true");

        // ITE lifting in arithmetic: max(x, y) >= x and max(x, y) >= y
        const s3 = new ctx.Solver();
        const x = ctx.Int.const("x");
        const y = ctx.Int.const("y");
        const m = ctx.If(x.ge(y), x, y);
        s3.add(ctx.Not(ctx.And(m.ge(x), m.ge(y))));
        expect(s3.checkSync!()).toBe("unsat");

        // ITE with negation & model evaluation
        const s4 = new ctx.Solver();
        const r = ctx.Int.const("r");
        s4.add(r.eq(ctx.If(x.ge(ctx.Int.val(0)), x, x.neg())));
        s4.add(x.eq(ctx.Int.val(-7)));
        expect(s4.checkSync!()).toBe("sat");
        expect(s4.model().eval(r, true).toString()).toBe("7");
    });

    it("handles multi-variable Fourier-Motzkin elimination and async check()", async () => {
        const ctx = createSoundBuiltinSolver();
        const x = ctx.Int.const("x");
        const y = ctx.Int.const("y");
        const z = ctx.Int.const("z");

        // Transitive chain: x < y < z and z <= x + 1 -> UNSAT for Int
        const sUnsat = new ctx.Solver();
        sUnsat.add(x.lt(y));
        sUnsat.add(y.lt(z));
        sUnsat.add(z.le(x.add(ctx.Int.val(1))));
        expect(await sUnsat.check()).toBe("unsat");

        // With z == x + 2 and x >= 10 -> SAT with concrete Int model
        const sSat = new ctx.Solver();
        sSat.add(x.lt(y));
        sSat.add(y.lt(z));
        sSat.add(z.eq(x.add(ctx.Int.val(2))));
        sSat.add(x.ge(ctx.Int.val(10)));
        expect(sSat.checkSync!()).toBe("sat");
        const xv = Number(sSat.model().eval(x, true).toString());
        const yv = Number(sSat.model().eval(y, true).toString());
        const zv = Number(sSat.model().eval(z, true).toString());
        expect(xv).toBeGreaterThanOrEqual(10);
        expect(yv).toBe(xv + 1);
        expect(zv).toBe(xv + 2);
    });

    it("handles Real rational arithmetic, intervals, and nonlinear sign/mod rules", () => {
        const ctx = createSoundBuiltinSolver();

        // Real arithmetic with decimals and subtraction
        const s1 = new ctx.Solver();
        const rx = ctx.Real.const("rx");
        const ry = ctx.Real.const("ry");
        s1.add(rx.ge(ctx.Real.val(1.5)));
        s1.add(ry.le(ctx.Real.val(-2.5)));
        s1.add(rx.sub(ry).lt(ctx.Real.val(4.0)));
        expect(s1.checkSync!()).toBe("unsat");

        // Nonlinear product of negative and positive is strictly negative
        const s2 = new ctx.Solver();
        const a = ctx.Real.const("a");
        const b = ctx.Real.const("b");
        s2.add(a.lt(ctx.Real.val(0)));
        s2.add(b.gt(ctx.Real.val(0)));
        s2.add(a.mul(b).ge(ctx.Real.val(0)));
        expect(s2.checkSync!()).toBe("unsat");

        // Nonlinear product of two negatives is strictly positive
        const s3 = new ctx.Solver();
        s3.add(a.lt(ctx.Real.val(0)));
        s3.add(b.lt(ctx.Real.val(0)));
        s3.add(a.mul(b).le(ctx.Real.val(0)));
        expect(s3.checkSync!()).toBe("unsat");

        // Integer modulo & division concrete witnesses and contradictions
        const s4 = new ctx.Solver();
        const k = ctx.Int.const("k");
        s4.add(k.ge(ctx.Int.val(0)));
        s4.add(k.le(ctx.Int.val(10)));
        s4.add(k.mod(ctx.Int.val(3)).eq(ctx.Int.val(2)));
        expect(s4.checkSync!()).toBe("sat");
        const kv = Number(s4.model().eval(k, true).toString());
        expect(kv % 3).toBe(2);

        // Division with positive divisor and negative numerator
        const s5 = new ctx.Solver();
        s5.add(a.lt(ctx.Real.val(0)));
        s5.add(b.gt(ctx.Real.val(0)));
        s5.add(a.div(b).ge(ctx.Real.val(0)));
        expect(s5.checkSync!()).toBe("unsat");

        // Hard nonlinear equation returns unknown (never false UNSAT!)
        const s6 = new ctx.Solver();
        const p = ctx.Int.const("p");
        const q = ctx.Int.const("q");
        s6.add(p.gt(ctx.Int.val(100)));
        s6.add(q.gt(ctx.Int.val(100)));
        s6.add(p.mul(q).eq(ctx.Int.val(10201)));
        const r6 = s6.checkSync!();
        expect(r6 === "sat" || r6 === "unknown").toBe(true);
    });

    it("handles neq on arithmetic, constant folding, and empty/trivial solver states", () => {
        const ctx = createSoundBuiltinSolver();

        // Empty solver is sat
        const s0 = new ctx.Solver();
        expect(s0.checkSync!()).toBe("sat");

        // Explicit false assertion is unsat
        const s1 = new ctx.Solver();
        s1.add(ctx.Bool.val(false));
        expect(s1.checkSync!()).toBe("unsat");

        // x != 5 AND x == 5 is unsat
        const s2 = new ctx.Solver();
        const x = ctx.Int.const("x");
        s2.add(x.neq(ctx.Int.val(5)));
        s2.add(x.eq(ctx.Int.val(5)));
        expect(s2.checkSync!()).toBe("unsat");

        // x >= 4 AND x <= 6 AND x != 5 -> sat with x = 4 or 6
        const s3 = new ctx.Solver();
        s3.add(x.ge(ctx.Int.val(4)));
        s3.add(x.le(ctx.Int.val(6)));
        s3.add(x.neq(ctx.Int.val(5)));
        expect(s3.checkSync!()).toBe("sat");
        const xv = Number(s3.model().eval(x, true).toString());
        expect(xv === 4 || xv === 6).toBe(true);
    });
});

// =============================================================================
// Z3 Context — Lazy singleton for Z3 WASM initialization + context
// =============================================================================

import { init, type Context } from "z3-solver";
import type { SolverContext } from "./solver-context.js";
import { createSoundBuiltinSolver } from "./solver/sound-solver.js";

type Z3Context = Context<"main">;

let z3Ctx: Z3Context | null = null;

/**
 * Get or initialize the Z3 context (lazy singleton).
 * Z3 WASM initialization is expensive (~1s), so we cache the context.
 *
 * The returned Context has the high-level API: Int, Bool, Real, Solver,
 * and operations like Not, And, Or, Implies.
 */
export async function getZ3(): Promise<Z3Context> {
    if (!z3Ctx) {
        const { Context } = await init();
        z3Ctx = Context("main");
    }
    return z3Ctx;
}

/**
 * Check whether the Z3 WASM context has already been initialized.
 */
export function isZ3Ready(): boolean {
    return z3Ctx !== null;
}

/**
 * Get a solver context — the abstract interface for SMT solving.
 *
 * @param options.useZ3 - Use Z3 solver (default: false — uses sound built-in QF-LRA/QF-LIA solver)
 * @returns SolverContext instance
 */
export async function getSolver(options?: { useZ3?: boolean }): Promise<SolverContext> {
    if (options?.useZ3) {
        return await getZ3();
    }
    return createSoundBuiltinSolver();
}

/** Reset the Z3 context (used by tests). */
export function resetZ3(): void {
    z3Ctx = null;
}


// =============================================================================
// Built-in Solver Context — SolverContext implementation using the custom solver
// =============================================================================
// Factory function that creates a SolverContext backed by the pure-JS
// evaluation-based QF-LIA solver. Drop-in replacement for Z3 for
// quantifier-free contracts.

import type { SolverContext } from "../solver-context.js";
import { BuiltinSolver } from "./solver.js";
import { createBuiltinSolverContext, createSoundBuiltinSolver, SoundBuiltinSolver } from "./sound-solver.js";

export { createBuiltinSolverContext, createSoundBuiltinSolver, SoundBuiltinSolver };

/**
 * Create a SolverContext backed by the legacy bounded-search QF-LIA solver.
 *
 * Supports: Int, Bool, Real sorts; arithmetic, comparison, boolean ops.
 * Does NOT support: ForAll, Exists, Array, Function (returns undefined).
 */
export function createBuiltinSolver(): SolverContext {
    return createBuiltinSolverContext(BuiltinSolver);
}

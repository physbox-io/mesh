/**
 * Where the cloth's constraint passes run: the backend behind xpbd's
 * substep. `cpu` is the solver's own code, the reference everything else is
 * measured against; a GPU backend (plans/cloth-webgpu-solver.md) runs the
 * same passes as kernels. Everything outside the passes (building, sewing,
 * carry-over, contact, telemetry) stays in ClothSim, whichever runs them.
 *
 * A backend is chosen when a ClothSim is built (`setClothBackend`), and
 * holds that sim's arrays for its life: they are never replaced after the
 * build.
 */

import {
  solveBendsRange, solveDistancesRange, solveLimitsRange, solvePassPlan, solveRodBendsRange, solveRodLinksRange,
  type ConstraintArrays, type PassPlan,
} from './clothKernels';
import { PAR_H2, PAR_TIME, CMD_PASS, type ClothPool } from './clothPool';

/** `cpu`: the solver's own order, the reference. */
export type ClothBackendKind = 'cpu';

export interface ClothSolveBackend {
  readonly kind: ClothBackendKind;
  /** Every constraint's Lagrange multiplier back to zero: once a substep (and once a settle pass), before its passes. */
  resetLambdas(): void;
  /** One stretch pass, in place on the cloth's positions: distances, elastics, limits, boning, bends. */
  pass(h2: number, time: number): void;
  /** One settle pass's constraints: distances, limits, boning, bends (no elastics: they wind in over the run). */
  settlePass(h2: number): void;
}

/** The helper threads a pass may be split over, and the calling thread's own share (null: run it whole, alone). */
export type PassShare = () => { pool: ClothPool; mine: PassPlan } | null;

let wanted: ClothBackendKind = 'cpu';

/** The backend cloth built from now on runs on. */
export function setClothBackend(kind: ClothBackendKind): void { wanted = kind; }
export function clothBackendWanted(): ClothBackendKind { return wanted; }

/** The backend for a cloth of `n` particles with these arrays. */
export function clothBackend(S: ConstraintArrays, n: number, whole: PassPlan, share: PassShare): ClothSolveBackend {
  void n; void wanted;
  return new CpuBackend(S, whole, share);
}

/** The solver's own loops (clothKernels), over the helper threads when they hold the cloth. */
class CpuBackend implements ClothSolveBackend {
  readonly kind = 'cpu' as const;
  private S: ConstraintArrays; private whole: PassPlan; private share: PassShare;
  constructor(S: ConstraintArrays, whole: PassPlan, share: PassShare) { this.S = S; this.whole = whole; this.share = share; }

  resetLambdas() {
    const S = this.S;
    S.edgeLambda.fill(0);
    S.elasticLambda.fill(0);
    S.rodBendLambda.fill(0);
    S.bendLambda.fill(0);
  }

  /** Split by island over the helper threads when there are (two islands share no particle, so the order within each is all there is to keep). */
  pass(h2: number, time: number) {
    const sh = this.share();
    if (!sh) { solvePassPlan(this.S, this.whole, h2, time); return; }
    sh.pool.params[PAR_H2] = h2; sh.pool.params[PAR_TIME] = time;
    sh.pool.start(CMD_PASS);
    solvePassPlan(this.S, sh.mine, h2, time);
    sh.pool.join();
  }

  settlePass(h2: number) {
    const S = this.S;
    solveDistancesRange(S, 0, S.edgeRest.length, h2);
    solveLimitsRange(S, 0, S.limitRest.length);
    solveRodLinksRange(S, 0, S.rodLinkRest.length);
    solveRodBendsRange(S, 0, S.rodBendRest.length, h2);
    solveBendsRange(S, 0, S.bendAlpha.length, h2);
  }
}

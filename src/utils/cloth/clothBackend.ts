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
  solveBendsRange, solveDistancesRange, solveLimitsRange, solvePassPlan, solveRodBendsRange, solveRodLinksRange, solveTacksRange,
  type ConstraintArrays, type PassPlan, type TackArrays,
} from './clothKernels';
import { CTL_I0, CTL_I1, PAR_H2, PAR_TIME, CMD_PASS, type ClothPool } from './clothPool';
import { ColouredBackend, resetColouredLambdas, solveColouredPass, type ColouredData } from './clothColoured';

/**
 * `cpu`: the solver's own order, the reference. `coloured`: the GPU's
 * schedule on the CPU (clothColoured), `coloured-f32` the same in single
 * precision, as GPU storage holds it.
 */
export type ClothBackendKind = 'cpu' | 'coloured' | 'coloured-f32';

export interface ClothSolveBackend {
  readonly kind: ClothBackendKind;
  /** Every constraint's Lagrange multiplier back to zero: once a substep (and once a settle pass), before its passes. */
  resetLambdas(): void;
  /** One stretch pass, in place on the cloth's positions: distances, elastics, limits, boning, bends. */
  pass(h2: number, time: number, saveBendCurC?: boolean): void;
  /** One settle pass's constraints: distances, limits, boning, bends (no elastics: they wind in over the run). */
  settlePass(h2: number, saveBendCurC?: boolean): void;
  /** Every tack drawn to its place (only those whose point is in `only`, if given). */
  tacks(only: Uint8Array | null): void;
}

/** The helper threads a pass may be split over, and the calling thread's own share (null: run it whole, alone). */
export type PassShare = () => { pool: ClothPool; mine: PassPlan } | null;

/** Graph-coloured parallel share when a single-island garment has helper threads attached. */
export type ColourShare = () => { pool: ClothPool; data: ColouredData; minSplit: number } | null;

let wanted: ClothBackendKind = 'cpu';
let wantedIterations = 1;

/**
 * The backend cloth built from now on runs on, and how many times each of its
 * passes runs the constraints (1: as the solver always has; more converges
 * further, as a GPU can afford).
 */
export function setClothBackend(kind: ClothBackendKind, iterations = 1): void { wanted = kind; wantedIterations = Math.max(1, Math.floor(iterations)); }
export function clothBackendWanted(): ClothBackendKind { return wanted; }

/** The backend for a cloth with these arrays. */
export function clothBackend(
  S: ConstraintArrays,
  n: number,
  whole: PassPlan,
  T: TackArrays,
  share: PassShare,
  colourShare?: ColourShare,
  shared = false,
): ClothSolveBackend {
  if (wanted !== 'cpu') {
    const poolOf = colourShare ? () => { const c = colourShare(); return c ? { pool: c.pool, minSplit: c.minSplit } : null; } : undefined;
    return new ColouredBackend(S, n, T, wanted === 'coloured-f32', wantedIterations, shared, poolOf);
  }
  return new CpuBackend(S, whole, T, share, colourShare ?? null, wantedIterations);
}

/** The solver's own loops (clothKernels), over the helper threads when they hold the cloth. */
class CpuBackend implements ClothSolveBackend {
  readonly kind = 'cpu' as const;
  private S: ConstraintArrays; private whole: PassPlan; private T: TackArrays; private share: PassShare; private colourShare: ColourShare | null; private iterations: number;
  constructor(S: ConstraintArrays, whole: PassPlan, T: TackArrays, share: PassShare, colourShare: ColourShare | null, iterations: number) {
    this.S = S; this.whole = whole; this.T = T; this.share = share; this.colourShare = colourShare; this.iterations = iterations;
  }

  tacks(only: Uint8Array | null) { solveTacksRange(this.T, 0, this.T.tackP.length, only); }

  resetLambdas() {
    const S = this.S;
    S.edgeLambda.fill(0);
    S.elasticLambda.fill(0);
    S.rodBendLambda.fill(0);
    S.bendLambda.fill(0);
    const cs = this.colourShare?.();
    if (cs) resetColouredLambdas(cs.data.C);
  }

  /** Split by island when there are multiple islands, or by graph-coloured slices for a single-island garment on helpers. */
  pass(h2: number, time: number, saveBendCurC = true) {
    for (let it = 0; it < this.iterations; it++) {
      const save = saveBendCurC && it === this.iterations - 1;
      const sh = this.share();
      if (sh) {
        sh.pool.ctl[CTL_I0] = 0;
        sh.pool.ctl[CTL_I1] = save ? 1 : 0;
        sh.pool.params[PAR_H2] = h2; sh.pool.params[PAR_TIME] = time;
        sh.pool.start(CMD_PASS);
        solvePassPlan(this.S, sh.mine, h2, time, true, save);
        sh.pool.join();
        continue;
      }
      const cs = this.colourShare?.();
      if (cs) {
        solveColouredPass(this.S, cs.data, h2, time, true, cs.pool, cs.minSplit, save);
        continue;
      }
      solvePassPlan(this.S, this.whole, h2, time, true, save);
    }
  }

  settlePass(h2: number, saveBendCurC = true) {
    const S = this.S;
    for (let it = 0; it < this.iterations; it++) {
      const save = saveBendCurC && it === this.iterations - 1;
      const sh = this.share();
      if (sh) {
        sh.pool.ctl[CTL_I0] = 1;
        sh.pool.ctl[CTL_I1] = save ? 1 : 0;
        sh.pool.params[PAR_H2] = h2;
        sh.pool.start(CMD_PASS);
        solvePassPlan(S, sh.mine, h2, 0, false, save);
        sh.pool.join();
        continue;
      }
      const cs = this.colourShare?.();
      if (cs) {
        solveColouredPass(S, cs.data, h2, 0, false, cs.pool, cs.minSplit, save);
        continue;
      }
      solveDistancesRange(S, 0, S.edgeRest.length, h2);
      solveLimitsRange(S, 0, S.limitRest.length);
      solveRodLinksRange(S, 0, S.rodLinkRest.length);
      solveRodBendsRange(S, 0, S.rodBendRest.length, h2);
      solveBendsRange(S, 0, S.bendAlpha.length, h2, save);
    }
  }
}

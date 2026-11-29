/**
 * The GPU solver's schedule on the CPU: each kind's constraints coloured
 * (clothColour) and solved colour by colour, as one dispatch a colour would
 * solve them, optionally with positions and multipliers rounded to single
 * precision after every pass, as GPU storage holds them. It is the reference
 * the WGSL kernels are checked against, and runs anywhere tests run.
 *
 * The constraint arrays are its own copies in colour order; the
 * multipliers and curvatures ClothSim reads (telemetry) are written back to
 * the sim's own after every pass, in its order.
 */

import { colourConstraints } from './clothColour';
import {
  solveBendsRange, solveDistancesRange, solveElasticsRange, solveLimitsRange, solveRodBendsRange, solveRodLinksRange, solveTacksRange,
  type ConstraintArrays, type TackArrays,
} from './clothKernels';
import type { ClothSolveBackend } from './clothBackend';

type Arr = Float64Array | Int32Array | Int8Array | Uint8Array;

/** `A` with its records of `size` reordered by `order`. */
function permute<T extends Arr>(A: T, size: number, order: Int32Array): T {
  const out = new (A.constructor as new (n: number) => T)(A.length);
  for (let r = 0; r < order.length; r++) for (let q = 0; q < size; q++) out[size * r + q] = A[size * order[r] + q];
  return out;
}

export class ColouredBackend implements ClothSolveBackend {
  readonly kind: 'coloured' | 'coloured-f32';
  private S: ConstraintArrays;
  private C: ConstraintArrays;
  /** Each kind's colour starts. */
  private dist: Int32Array; private elastic: Int32Array; private limit: Int32Array; private rodLink: Int32Array; private rodBend: Int32Array; private bend: Int32Array;
  private edgeOrder: Int32Array; private bendOrder: Int32Array;
  private f32: boolean;
  private iterations: number;
  /** The tacks in colour order, and where each colour starts. */
  private T: TackArrays; private tack: Int32Array;

  constructor(S: ConstraintArrays, n: number, T: TackArrays, f32: boolean, iterations = 1) {
    this.S = S; this.f32 = f32; this.iterations = iterations;
    const tp = new Int32Array(4 * T.tackP.length);
    for (let i = 0; i < T.tackP.length; i++) tp.set([T.tackP[i], T.tackA[i], T.tackB[i], T.tackC[i]], 4 * i);
    const tc = colourConstraints(tp, 4, n), to = tc.order;
    this.tack = tc.start;
    this.T = {
      x: T.x, w: T.w, extra: T.extra,
      tackP: permute(T.tackP, 1, to), tackA: permute(T.tackA, 1, to), tackB: permute(T.tackB, 1, to), tackC: permute(T.tackC, 1, to),
      tackW0: permute(T.tackW0, 1, to), tackW1: permute(T.tackW1, 1, to), tackW2: permute(T.tackW2, 1, to), tackOff: permute(T.tackOff, 1, to), tackLift: permute(T.tackLift, 1, to),
    };
    this.kind = f32 ? 'coloured-f32' : 'coloured';
    const e = colourConstraints(S.edges, 2, n), el = colourConstraints(S.elastics, 2, n), li = colourConstraints(S.limits, 2, n);
    const rl = colourConstraints(S.rodLinks, 2, n), rb = colourConstraints(S.rodBends, 3, n), b = colourConstraints(S.bends, 4, n);
    this.dist = e.start; this.elastic = el.start; this.limit = li.start; this.rodLink = rl.start; this.rodBend = rb.start; this.bend = b.start;
    this.edgeOrder = e.order; this.bendOrder = b.order;
    this.C = {
      x: S.x, w: S.w,
      edges: permute(S.edges, 2, e.order), edgeRest: permute(S.edgeRest, 1, e.order), edgeMin: permute(S.edgeMin, 1, e.order), edgeAlpha: permute(S.edgeAlpha, 1, e.order), edgeLambda: new Float64Array(S.edgeLambda.length),
      elastics: permute(S.elastics, 2, el.order), elasticFlat: permute(S.elasticFlat, 1, el.order), elasticRest: permute(S.elasticRest, 1, el.order), elasticAlpha: permute(S.elasticAlpha, 1, el.order), elasticLambda: new Float64Array(S.elasticLambda.length),
      limits: permute(S.limits, 2, li.order), limitRest: permute(S.limitRest, 1, li.order),
      rodLinks: permute(S.rodLinks, 2, rl.order), rodLinkRest: permute(S.rodLinkRest, 1, rl.order),
      rodBends: permute(S.rodBends, 3, rb.order), rodBendRest: permute(S.rodBendRest, 1, rb.order), rodBendAlpha: permute(S.rodBendAlpha, 1, rb.order), rodBendLambda: new Float64Array(S.rodBendLambda.length), rodBendDir: permute(S.rodBendDir, 3, rb.order),
      bends: permute(S.bends, 4, b.order), bendWeights: permute(S.bendWeights, 4, b.order), bendAlpha: permute(S.bendAlpha, 1, b.order), bendRest: permute(S.bendRest, 1, b.order), bendSign: permute(S.bendSign, 1, b.order), bendLambda: new Float64Array(S.bendLambda.length), bendCurC: permute(S.bendCurC, 1, b.order),
    };
  }

  tacks(only: Uint8Array | null) {
    this.each(this.tack, (a, b) => solveTacksRange(this.T, a, b, only));
    if (this.f32) { const x = this.T.x; for (let i = 0; i < x.length; i++) x[i] = Math.fround(x[i]); }
  }

  /** How many colours (dispatches) each kind takes. */
  colours() {
    const c = (s: Int32Array) => s.length - 1;
    return { dist: c(this.dist), elastic: c(this.elastic), limit: c(this.limit), rodLink: c(this.rodLink), rodBend: c(this.rodBend), bend: c(this.bend) };
  }

  resetLambdas() {
    const C = this.C;
    C.edgeLambda.fill(0); C.elasticLambda.fill(0); C.rodBendLambda.fill(0); C.bendLambda.fill(0);
    this.S.edgeLambda.fill(0); this.S.elasticLambda.fill(0); this.S.rodBendLambda.fill(0); this.S.bendLambda.fill(0);
  }

  pass(h2: number, time: number) {
    const C = this.C;
    for (let it = 0; it < this.iterations; it++) {
      this.each(this.dist, (a, b) => solveDistancesRange(C, a, b, h2));
      this.each(this.elastic, (a, b) => solveElasticsRange(C, a, b, h2, time));
      this.solveRest(h2);
    }
  }

  settlePass(h2: number) {
    const C = this.C;
    for (let it = 0; it < this.iterations; it++) {
      this.each(this.dist, (a, b) => solveDistancesRange(C, a, b, h2));
      this.solveRest(h2);
    }
  }

  /** Limits, boning and bends, then what a pass leaves: single precision, and the sim's own copies of what it reads. */
  private solveRest(h2: number) {
    const C = this.C;
    this.each(this.limit, (a, b) => solveLimitsRange(C, a, b));
    this.each(this.rodLink, (a, b) => solveRodLinksRange(C, a, b));
    this.each(this.rodBend, (a, b) => solveRodBendsRange(C, a, b, h2));
    this.each(this.bend, (a, b) => solveBendsRange(C, a, b, h2));
    if (this.f32) {
      for (const A of [C.x, C.edgeLambda, C.elasticLambda, C.rodBendLambda, C.bendLambda]) for (let i = 0; i < A.length; i++) A[i] = Math.fround(A[i]);
    }
    const S = this.S, eo = this.edgeOrder, bo = this.bendOrder;
    for (let r = 0; r < eo.length; r++) S.edgeLambda[eo[r]] = C.edgeLambda[r];
    for (let r = 0; r < bo.length; r++) { S.bendLambda[bo[r]] = C.bendLambda[r]; S.bendCurC[bo[r]] = C.bendCurC[r]; }
  }

  /** One call a colour: a dispatch, on the GPU. */
  private each(start: Int32Array, solve: (a: number, b: number) => void) {
    for (let c = 0; c + 1 < start.length; c++) solve(start[c], start[c + 1]);
  }
}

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
  BEND, DIST, ELASTIC, LIMIT, ROD_BEND, ROD_LINK, solveConstraintKindRange, solveTacksRange,
  type ConstraintArrays, type TackArrays,
} from './clothKernels';
import { CMD_COLOUR_SLICE, CTL_I0, CTL_I1, CTL_I2, CTL_I3, CTL_I4, PAR_H2, PAR_TIME, shareArray, type ClothPool } from './clothPool';
import type { ClothSolveBackend } from './clothBackend';

type Arr = Float64Array | Int32Array | Int8Array | Uint8Array;

/** `A` with its records of `size` reordered by `order`, optionally in shared memory for helper threads. */
function permute<T extends Arr>(A: T, size: number, order: Int32Array, shared = false): T {
  const out = new (A.constructor as new (n: number) => T)(A.length);
  for (let r = 0; r < order.length; r++) for (let q = 0; q < size; q++) out[size * r + q] = A[size * order[r] + q];
  return shared ? shareArray(out) : out;
}

/** Graph-coloured constraint arrays and each kind's colour-start offsets, ready for parallel per-colour CPU slices. */
export interface ColouredData {
  C: ConstraintArrays;
  dist: Int32Array;
  elastic: Int32Array;
  limit: Int32Array;
  rodLink: Int32Array;
  rodBend: Int32Array;
  bend: Int32Array;
  edgeOrder: Int32Array;
  bendOrder: Int32Array;
}

/** Colours every constraint kind of `S` and permutes them into colour order (in shared memory when `shared` is true). */
export function buildColouredConstraints(S: ConstraintArrays, n: number, shared = false): ColouredData {
  const e = colourConstraints(S.edges, 2, n), el = colourConstraints(S.elastics, 2, n), li = colourConstraints(S.limits, 2, n);
  const rl = colourConstraints(S.rodLinks, 2, n), rb = colourConstraints(S.rodBends, 3, n), b = colourConstraints(S.bends, 4, n);
  const allocF64 = (len: number) => (shared ? shareArray(new Float64Array(len)) : new Float64Array(len));
  const C: ConstraintArrays = {
    x: S.x, w: S.w,
    edges: permute(S.edges, 2, e.order, shared), edgeRest: permute(S.edgeRest, 1, e.order, shared), edgeMin: permute(S.edgeMin, 1, e.order, shared), edgeAlpha: permute(S.edgeAlpha, 1, e.order, shared), edgeLambda: allocF64(S.edgeLambda.length),
    elastics: permute(S.elastics, 2, el.order, shared), elasticFlat: permute(S.elasticFlat, 1, el.order, shared), elasticRest: permute(S.elasticRest, 1, el.order, shared), elasticAlpha: permute(S.elasticAlpha, 1, el.order, shared), elasticLambda: allocF64(S.elasticLambda.length),
    limits: permute(S.limits, 2, li.order, shared), limitRest: permute(S.limitRest, 1, li.order, shared),
    rodLinks: permute(S.rodLinks, 2, rl.order, shared), rodLinkRest: permute(S.rodLinkRest, 1, rl.order, shared),
    rodBends: permute(S.rodBends, 3, rb.order, shared), rodBendRest: permute(S.rodBendRest, 1, rb.order, shared), rodBendAlpha: permute(S.rodBendAlpha, 1, rb.order, shared), rodBendLambda: allocF64(S.rodBendLambda.length), rodBendDir: permute(S.rodBendDir, 3, rb.order, shared),
    bends: permute(S.bends, 4, b.order, shared), bendWeights: permute(S.bendWeights, 4, b.order, shared), bendAlpha: permute(S.bendAlpha, 1, b.order, shared), bendRest: permute(S.bendRest, 1, b.order, shared), bendSign: permute(S.bendSign, 1, b.order, shared), bendLambda: allocF64(S.bendLambda.length), bendCurC: permute(S.bendCurC, 1, b.order, shared),
  };
  return { C, dist: e.start, elastic: el.start, limit: li.start, rodLink: rl.start, rodBend: rb.start, bend: b.start, edgeOrder: e.order, bendOrder: b.order };
}

/** Solves one constraint kind colour-by-colour, splitting colours of at least `minSplit` constraints across `pool` when available. */
export function solveColouredKind(C: ConstraintArrays, start: Int32Array, kind: number, h2: number, time: number, pool: ClothPool | null, minSplit: number, saveBendCurC = true) {
  const parts = pool ? pool.helpers + 1 : 1;
  for (let c = 0; c + 1 < start.length; c++) {
    const c0 = start[c], c1 = start[c + 1], count = c1 - c0;
    if (pool && count >= minSplit) {
      pool.ctl[CTL_I0] = kind;
      pool.ctl[CTL_I1] = c0;
      pool.ctl[CTL_I2] = c1;
      pool.ctl[CTL_I3] = parts;
      pool.ctl[CTL_I4] = saveBendCurC ? 1 : 0;
      pool.params[PAR_H2] = h2;
      pool.params[PAR_TIME] = time;
      pool.start(CMD_COLOUR_SLICE);
      const a1 = c0 + Math.floor(count / parts);
      if (c0 < a1) solveConstraintKindRange(C, kind, c0, a1, h2, time, saveBendCurC);
      pool.join();
    } else if (count > 0) {
      solveConstraintKindRange(C, kind, c0, c1, h2, time, saveBendCurC);
    }
  }
}

/** Copies multipliers and curvatures ClothSim telemetry reads back from colour order into the sim's order. */
export function writeBackColoured(S: ConstraintArrays, d: ColouredData) {
  const C = d.C, eo = d.edgeOrder, bo = d.bendOrder;
  for (let r = 0; r < eo.length; r++) S.edgeLambda[eo[r]] = C.edgeLambda[r];
  for (let r = 0; r < bo.length; r++) { S.bendLambda[bo[r]] = C.bendLambda[r]; S.bendCurC[bo[r]] = C.bendCurC[r]; }
}

/** Zeros all coloured constraint multipliers. */
export function resetColouredLambdas(C: ConstraintArrays) {
  C.edgeLambda.fill(0); C.elasticLambda.fill(0); C.rodBendLambda.fill(0); C.bendLambda.fill(0);
}

/** Runs one coloured stretch or settle pass across `pool` (or on this thread when `pool` is null). */
export function solveColouredPass(S: ConstraintArrays, d: ColouredData, h2: number, time: number, withElastics: boolean, pool: ClothPool | null, minSplit: number, saveBendCurC = true) {
  const C = d.C;
  solveColouredKind(C, d.dist, DIST, h2, time, pool, minSplit);
  if (withElastics) solveColouredKind(C, d.elastic, ELASTIC, h2, time, pool, minSplit);
  solveColouredKind(C, d.limit, LIMIT, h2, time, pool, minSplit);
  solveColouredKind(C, d.rodLink, ROD_LINK, h2, time, pool, minSplit);
  solveColouredKind(C, d.rodBend, ROD_BEND, h2, time, pool, minSplit);
  solveColouredKind(C, d.bend, BEND, h2, time, pool, minSplit, saveBendCurC);
  writeBackColoured(S, d);
}

export class ColouredBackend implements ClothSolveBackend {
  readonly kind: 'coloured' | 'coloured-f32';
  private S: ConstraintArrays;
  readonly data: ColouredData;
  private f32: boolean;
  private iterations: number;
  private colourPool: (() => { pool: ClothPool; minSplit: number } | null) | null;
  /** The tacks in colour order, and where each colour starts. */
  private T: TackArrays; private tack: Int32Array;

  constructor(S: ConstraintArrays, n: number, T: TackArrays, f32: boolean, iterations = 1, shared = false, colourPool?: () => { pool: ClothPool; minSplit: number } | null) {
    this.S = S; this.f32 = f32; this.iterations = iterations; this.colourPool = colourPool ?? null;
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
    this.data = buildColouredConstraints(S, n, shared);
  }

  tacks(only: Uint8Array | null) {
    for (let c = 0; c + 1 < this.tack.length; c++) solveTacksRange(this.T, this.tack[c], this.tack[c + 1], only);
    if (this.f32) { const x = this.T.x; for (let i = 0; i < x.length; i++) x[i] = Math.fround(x[i]); }
  }

  /** How many colours (dispatches) each kind takes. */
  colours() {
    const c = (s: Int32Array) => s.length - 1;
    const d = this.data;
    return { dist: c(d.dist), elastic: c(d.elastic), limit: c(d.limit), rodLink: c(d.rodLink), rodBend: c(d.rodBend), bend: c(d.bend) };
  }

  resetLambdas() {
    resetColouredLambdas(this.data.C);
    this.S.edgeLambda.fill(0); this.S.elasticLambda.fill(0); this.S.rodBendLambda.fill(0); this.S.bendLambda.fill(0);
  }

  pass(h2: number, time: number, saveBendCurC = true) {
    const cp = this.colourPool?.() ?? null;
    for (let it = 0; it < this.iterations; it++) {
      const save = saveBendCurC && it === this.iterations - 1;
      solveColouredPass(this.S, this.data, h2, time, true, cp?.pool ?? null, cp?.minSplit ?? 64, save);
      this.roundF32();
    }
  }

  settlePass(h2: number, saveBendCurC = true) {
    const cp = this.colourPool?.() ?? null;
    for (let it = 0; it < this.iterations; it++) {
      const save = saveBendCurC && it === this.iterations - 1;
      solveColouredPass(this.S, this.data, h2, 0, false, cp?.pool ?? null, cp?.minSplit ?? 64, save);
      this.roundF32();
    }
  }

  private roundF32() {
    if (!this.f32) return;
    const C = this.data.C;
    for (const A of [C.x, C.edgeLambda, C.elasticLambda, C.rodBendLambda, C.bendLambda]) for (let i = 0; i < A.length; i++) A[i] = Math.fround(A[i]);
    writeBackColoured(this.S, this.data);
  }
}

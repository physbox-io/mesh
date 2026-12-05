/**
 * The cloth's constraints as the GPU solves them: every kind's records in
 * one buffer, each kind in colour order (clothColour), and the pass as a
 * list of dispatches. A colour large enough to fill the GPU is one dispatch
 * of a thread a constraint ("wide"); a run of small colours, of any kinds,
 * is one dispatch of a single workgroup that solves them in turn behind
 * barriers ("batch"): a dispatch costs a few microseconds however little it
 * does, and the last colours of each kind hold a handful of constraints.
 *
 * Record (RECORD_WORDS 32-bit words, matching `Rec` in clothPassWgsl):
 *   p: 4 particle indices (unused = 0)  k: 4 floats (boning's tracked direction; tack barycentrics + offset)
 *   rest (bends: signed rest dihedral angle in rad), alt (distances: slack floor; elastics: flat length), alpha, sign
 *
 * Pure data, no WebGPU: built and tested anywhere.
 */

import { colourConstraints } from '../clothColour';
import { BEND, DIST, ELASTIC, LIMIT, ROD_BEND, ROD_LINK, type ConstraintArrays } from '../clothKernels';

export const RECORD_WORDS = 12;

/**
 * Kinds solved outside the stretch pass, after clothKernels' six: stitches
 * (p a b; rest = gap, alt = closing gap, alpha = sew time, sign = held 1/0)
 * and tacks (p = point, a, b, c; k = barycentric w0 w1 w2 and offset; sign = lift 1/0).
 */
export const STITCH = 6, TACK = 7, STITCH_SETTLE = 8, TACK_CLAMP = 9, BEND_SAVE = 10;

/** What sews the cloth together, as ClothSim holds it. */
export interface SewArrays {
  stitches: Int32Array; stitchGap: Float64Array; stitchSew: Float64Array; stitchClose: Float64Array; stitchOn: Uint8Array;
  tackP: Int32Array; tackA: Int32Array; tackB: Int32Array; tackC: Int32Array;
  tackW0: Float64Array; tackW1: Float64Array; tackW2: Float64Array; tackOff: Float64Array; tackLift: Uint8Array;
}

/** Records start..end-1 of one colour of one kind. */
export interface Segment { kind: number; start: number; end: number }
export type DispatchGroup = { wide: Segment } | { batch: Segment[] };

/** Most segments one batch dispatch carries (its uniform's size, clothPassWgsl's BATCH_SEGMENTS). */
export const BATCH_SEGMENTS = 64;

export interface GpuPack {
  /** RECORD_WORDS words a record, as u32 / f32 views of one buffer. */
  words: ArrayBuffer;
  count: number;
  /** Every colour of every kind, in the order a pass solves them. */
  segments: Segment[];
  /** Each kind's first record, and its constraints' own indices in record order (to map multipliers back). */
  kindBase: number[];
  order: Int32Array[];
}

/** Packs a cloth's constraint arrays (n particles), and its stitches and tacks if given. */
export function packConstraints(S: ConstraintArrays, n: number, sew?: SewArrays): GpuPack {
  const tacks = new Int32Array(4 * (sew?.tackP.length ?? 0));
  if (sew) for (let i = 0; i < sew.tackP.length; i++) tacks.set([sew.tackP[i], sew.tackA[i], sew.tackB[i], sew.tackC[i]], 4 * i);
  const kinds: [number, Int32Array, number][] = [[DIST, S.edges, 2], [ELASTIC, S.elastics, 2], [LIMIT, S.limits, 2], [ROD_LINK, S.rodLinks, 2], [ROD_BEND, S.rodBends, 3], [BEND, S.bends, 4],
    [STITCH, sew?.stitches ?? new Int32Array(0), 2], [TACK, tacks, 4]];
  const colourings = kinds.map(([, P, stride]) => colourConstraints(P, stride, n));
  const count = colourings.reduce((s, c) => s + c.order.length, 0);
  const words = new ArrayBuffer(4 * RECORD_WORDS * count), U = new Uint32Array(words), F = new Float32Array(words);
  const segments: Segment[] = [], kindBase: number[] = [], order: Int32Array[] = [];
  let r = 0;
  kinds.forEach(([kind, P, stride], ki) => {
    const { order: ord, start } = colourings[ki];
    kindBase[kind] = r; order[kind] = ord;
    for (let c = 0; c + 1 < start.length; c++) segments.push({ kind, start: r + start[c], end: r + start[c + 1] });
    for (let q = 0; q < ord.length; q++, r++) {
      const k = ord[q], o = RECORD_WORDS * r;
      for (let t = 0; t < stride; t++) U[o + t] = P[stride * k + t];
      switch (kind) {
        case DIST: F[o + 8] = S.edgeRest[k]; F[o + 9] = S.edgeMin[k]; F[o + 10] = S.edgeAlpha[k]; break;
        case ELASTIC: F[o + 8] = S.elasticRest[k]; F[o + 9] = S.elasticFlat[k]; F[o + 10] = S.elasticAlpha[k]; break;
        case LIMIT: F[o + 8] = S.limitRest[k]; break;
        case ROD_LINK: F[o + 8] = S.rodLinkRest[k]; break;
        case ROD_BEND:
          for (let t = 0; t < 3; t++) F[o + 4 + t] = S.rodBendDir[3 * k + t];
          F[o + 8] = S.rodBendRest[k]; F[o + 10] = S.rodBendAlpha[k]; break;
        case STITCH:
          F[o + 8] = sew!.stitchGap[k]; F[o + 9] = sew!.stitchClose[k]; F[o + 10] = sew!.stitchSew[k]; F[o + 11] = sew!.stitchOn[k] ? 1 : 0; break;
        case TACK:
          F[o + 4] = sew!.tackW0[k]; F[o + 5] = sew!.tackW1[k]; F[o + 6] = sew!.tackW2[k]; F[o + 7] = sew!.tackOff[k]; F[o + 11] = sew!.tackLift[k] ? 1 : 0; break;
        default:
          for (let t = 0; t < 4; t++) F[o + 4 + t] = S.bendWeights[4 * k + t];
          F[o + 8] = S.bendRest[k]; F[o + 10] = S.bendAlpha[k]; F[o + 11] = S.bendSign[k];
      }
    }
  });
  return { words, count, segments, kindBase, order };
}

/** The stretch pass's kinds, and a settle pass's (no elastics: they wind in over the run). */
export const PASS_KINDS: ReadonlySet<number> = new Set([DIST, ELASTIC, LIMIT, ROD_LINK, ROD_BEND, BEND]);
export const SETTLE_KINDS: ReadonlySet<number> = new Set([DIST, LIMIT, ROD_LINK, ROD_BEND, BEND]);

/**
 * The dispatches that solve the kinds in `only`: colours of more than
 * `batchMax` constraints wide, runs of smaller ones batched (at most
 * BATCH_SEGMENTS a batch).
 */
export function passGroups(segments: Segment[], batchMax: number, only: ReadonlySet<number> = PASS_KINDS): DispatchGroup[] {
  const out: DispatchGroup[] = [];
  let run: Segment[] = [];
  const flush = () => { if (run.length) out.push({ batch: run }); run = []; };
  for (const s of segments) {
    if (!only.has(s.kind) || s.end <= s.start) continue;
    if (s.end - s.start > batchMax) { flush(); out.push({ wide: s }); continue; }
    run.push(s);
    if (run.length === BATCH_SEGMENTS) flush();
  }
  flush();
  return out;
}

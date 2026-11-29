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
 *   p: 4 particle indices (unused = 0)  k: 4 floats (bend weights; boning's tracked direction)
 *   rest, alt (distances: the slack band's floor; elastics: the flat length), alpha, sign (bends)
 *
 * Pure data, no WebGPU: built and tested anywhere.
 */

import { colourConstraints } from '../clothColour';
import { BEND, DIST, ELASTIC, LIMIT, ROD_BEND, ROD_LINK, type ConstraintArrays } from '../clothKernels';

export const RECORD_WORDS = 12;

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

/** Packs a cloth's constraint arrays (n particles). */
export function packConstraints(S: ConstraintArrays, n: number): GpuPack {
  const kinds: [number, Int32Array, number][] = [[DIST, S.edges, 2], [ELASTIC, S.elastics, 2], [LIMIT, S.limits, 2], [ROD_LINK, S.rodLinks, 2], [ROD_BEND, S.rodBends, 3], [BEND, S.bends, 4]];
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
        default:
          for (let t = 0; t < 4; t++) F[o + 4 + t] = S.bendWeights[4 * k + t];
          F[o + 8] = S.bendRest[k]; F[o + 10] = S.bendAlpha[k]; F[o + 11] = S.bendSign[k];
      }
    }
  });
  return { words, count, segments, kindBase, order };
}

/**
 * A pass's dispatches: colours of more than `batchMax` constraints wide, runs
 * of smaller ones batched (at most BATCH_SEGMENTS a batch). `skip` leaves out
 * kinds (a settle pass has no elastics).
 */
export function passGroups(segments: Segment[], batchMax: number, skip: ReadonlySet<number> = new Set()): DispatchGroup[] {
  const out: DispatchGroup[] = [];
  let run: Segment[] = [];
  const flush = () => { if (run.length) out.push({ batch: run }); run = []; };
  for (const s of segments) {
    if (skip.has(s.kind) || s.end <= s.start) continue;
    if (s.end - s.start > batchMax) { flush(); out.push({ wide: s }); continue; }
    run.push(s);
    if (run.length === BATCH_SEGMENTS) flush();
  }
  flush();
  return out;
}

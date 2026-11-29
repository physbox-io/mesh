// The GPU solver's packing and dispatch plan (utils/cloth/gpu/clothGpuPack):
// every constraint packed once, each kind in colour order with none of a
// colour sharing a particle, and a pass's colours grouped into wide
// dispatches and batches in the order the pass solves them.

import { describe, expect, it } from 'vitest';
import { BATCH_SEGMENTS, PASS_KINDS, RECORD_WORDS, packConstraints, passGroups, type Segment } from '../src/utils/cloth/gpu/clothGpuPack';
import { BEND, DIST, ELASTIC, LIMIT, type ConstraintArrays } from '../src/utils/cloth/clothKernels';

/** A g x g grid's arrays: edges, two-apart limits, hinges across each diagonal, and a row of elastics. */
function gridArrays(g: number): { S: ConstraintArrays; n: number } {
  const id = (i: number, j: number) => i * g + j, n = g * g;
  const E: number[] = [], L: number[] = [], B: number[] = [], EL: number[] = [];
  for (let i = 0; i < g; i++) for (let j = 0; j < g; j++) {
    if (j + 1 < g) E.push(id(i, j), id(i, j + 1));
    if (i + 1 < g) E.push(id(i, j), id(i + 1, j));
    if (i + 1 < g && j + 1 < g) { E.push(id(i, j), id(i + 1, j + 1)); B.push(id(i, j), id(i + 1, j + 1), id(i, j + 1), id(i + 1, j)); }
    if (j + 2 < g) L.push(id(i, j), id(i, j + 2));
    if (i === 0 && j + 1 < g) EL.push(id(i, j), id(i, j + 1));
  }
  const f = (m: number, v = 0) => new Float64Array(m).fill(v);
  const ne = E.length / 2, nb = B.length / 4, nel = EL.length / 2;
  const S = {
    x: f(3 * n), w: f(n, 1),
    edges: Int32Array.from(E), edgeRest: Float64Array.from({ length: ne }, (_, k) => 0.01 + k * 1e-6), edgeMin: f(ne, 0.009), edgeAlpha: f(ne, 1e-8), edgeLambda: f(ne),
    elastics: Int32Array.from(EL), elasticFlat: f(nel, 0.01), elasticRest: f(nel, 0.008), elasticAlpha: f(nel, 1e-6), elasticLambda: f(nel),
    limits: Int32Array.from(L), limitRest: f(L.length / 2, 0.02),
    rodLinks: new Int32Array(0), rodLinkRest: f(0), rodBends: new Int32Array(0), rodBendRest: f(0), rodBendAlpha: f(0), rodBendLambda: f(0), rodBendDir: f(0),
    bends: Int32Array.from(B), bendWeights: Float64Array.from({ length: 4 * nb }, (_, k) => [1, 1, -1, -1][k % 4]), bendAlpha: f(nb, 1e-4), bendRest: f(nb), bendSign: Int8Array.from({ length: nb }, (_, k) => (k % 3) - 1), bendLambda: f(nb), bendCurC: f(nb),
  } as ConstraintArrays;
  return { S, n };
}

describe('GPU constraint packing', () => {
  it('packs every constraint once, by kind in solve order, each colour sharing no particle', () => {
    const { S, n } = gridArrays(20);
    const pack = packConstraints(S, n);
    expect(pack.count).toBe(S.edgeRest.length + S.elasticRest.length + S.limitRest.length + S.bendAlpha.length);
    const U = new Uint32Array(pack.words), F = new Float32Array(pack.words);
    const kinds = pack.segments.map((s) => s.kind);
    expect(kinds).toEqual([...kinds].sort((a, b) => a - b));
    let next = 0;
    for (const s of pack.segments) {
      expect(s.start).toBe(next); next = s.end;
      const stride = s.kind === BEND ? 4 : 2, seen = new Set<number>();
      for (let r = s.start; r < s.end; r++) for (let q = 0; q < stride; q++) {
        const p = U[RECORD_WORDS * r + q];
        expect(seen.has(p)).toBe(false); seen.add(p);
      }
    }
    expect(next).toBe(pack.count);
    // Each record carries its own constraint's data.
    for (const [kind, rest, P] of [[DIST, S.edgeRest, S.edges], [ELASTIC, S.elasticRest, S.elastics], [LIMIT, S.limitRest, S.limits]] as const) {
      const base = pack.kindBase[kind], ord = pack.order[kind];
      for (let q = 0; q < ord.length; q++) {
        const o = RECORD_WORDS * (base + q), k = ord[q];
        expect(F[o + 8]).toBeCloseTo(rest[k], 9);
        expect([U[o], U[o + 1]]).toEqual([P[2 * k], P[2 * k + 1]]);
      }
    }
    const bo = pack.kindBase[BEND], k0 = pack.order[BEND][0];
    expect(F[RECORD_WORDS * bo + 11]).toBe(S.bendSign[k0]);
  });
});

describe('GPU dispatch plan', () => {
  const seg = (kind: number, start: number, size: number): Segment => ({ kind, start, end: start + size });

  it('gives large colours a dispatch each and batches runs of small ones, in order', () => {
    const segs = [seg(DIST, 0, 1000), seg(DIST, 1000, 10), seg(DIST, 1010, 5), seg(LIMIT, 1015, 900), seg(LIMIT, 1915, 3), seg(BEND, 1918, 2)];
    const g = passGroups(segs, 100, PASS_KINDS);
    expect(g).toEqual([{ wide: segs[0] }, { batch: [segs[1], segs[2]] }, { wide: segs[3] }, { batch: [segs[4], segs[5]] }]);
    expect(passGroups(segs, 0).every((d) => 'wide' in d)).toBe(true);
    expect(passGroups(segs, Infinity)).toEqual([{ batch: segs }]);
  });

  it('leaves out kinds not asked for and empty colours, and caps a batch\'s length', () => {
    const segs = Array.from({ length: BATCH_SEGMENTS + 5 }, (_, i) => seg(i % 2 ? ELASTIC : DIST, i, 1));
    segs.push(seg(BEND, 999, 0));
    const g = passGroups(segs, 10);
    expect(g.length).toBe(2);
    expect(g.flatMap((d) => ('batch' in d ? d.batch : [d.wide])).length).toBe(BATCH_SEGMENTS + 5);
    const settle = passGroups(segs, 10, new Set([DIST]));
    expect(settle.flatMap((d) => ('batch' in d ? d.batch : [d.wide])).every((s) => s.kind === DIST)).toBe(true);
  });
});

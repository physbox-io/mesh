/**
 * A piece's shape as worn, from samples of it: places on its flat outline
 * and where each is in 3D (GarmentAttachment.worn). Any other flat point is
 * put where the samples round it say, barycentric in a triangulation of
 * them; past their hull (an outline drawn out further since), carried on
 * linearly from the nearest triangle. What a detached piece starts as, the
 * same shape as the piece it was, whatever it is meshed at now.
 */

import { delaunay } from './delaunay';

type V2 = [number, number];

/** Barycentric weights of `q` in triangle (a, b, c), unclamped (outside it, one or two negative). */
function bary(q: number[], a: number[], b: number[], c: number[]): [number, number, number] | null {
  const v0x = b[0] - a[0], v0y = b[1] - a[1], v1x = c[0] - a[0], v1y = c[1] - a[1], v2x = q[0] - a[0], v2y = q[1] - a[1];
  const den = v0x * v1y - v1x * v0y;
  if (Math.abs(den) < 1e-14) return null;
  const v = (v2x * v1y - v1x * v2y) / den, w = (v0x * v2y - v2x * v0y) / den;
  return [1 - v - w, v, w];
}

/** Where each flat point is in 3D, from the samples [u, v, x, y, z]. Null for fewer than three samples not all in a line. */
export function wornInterpolator(samples: number[][]): ((q: number[]) => number[]) | null {
  if (samples.length < 3) return null;
  const uv: V2[] = samples.map((s) => [s[0], s[1]]);
  const tris = delaunay(uv);
  const kept: number[] = [];
  for (let t = 0; t + 2 < tris.length; t += 3) if (bary(uv[tris[t]], uv[tris[t]], uv[tris[t + 1]], uv[tris[t + 2]])) kept.push(tris[t], tris[t + 1], tris[t + 2]);
  if (!kept.length) return null;
  return (q: number[]) => {
    // The triangle it is in; else the one it is least outside of.
    let best: [number, number, number] | null = null, bt = 0, worst = -Infinity;
    for (let t = 0; t < kept.length; t += 3) {
      const w = bary(q, uv[kept[t]], uv[kept[t + 1]], uv[kept[t + 2]]);
      if (!w) continue;
      const m = Math.min(w[0], w[1], w[2]);
      if (m > worst) { worst = m; best = w; bt = t; if (m >= 0) break; }
    }
    if (!best) return samples[0].slice(2, 5);
    const a = samples[kept[bt]], b = samples[kept[bt + 1]], c = samples[kept[bt + 2]];
    return [2, 3, 4].map((k) => best![0] * a[k] + best![1] * b[k] + best![2] * c[k]);
  };
}

/**
 * Samples of a meshed piece as it lies, at most `max` of them (every so many
 * of its points, its outline's always): [u, v, x, y, z], `toFrame` taking a
 * 3D point to the frame they are kept in. Rounded to 0.1 mm.
 */
export function wornSamples(uv: number[][], at: number[][], outline: number[], toFrame: (p: number[]) => number[], max = 400, tris?: number[], whole = 1500): { samples: number[][]; tris?: number[] } {
  const r = (v: number) => Math.round(v * 1e4) / 1e4;
  const onOutline = new Set(outline);
  const inner = uv.map((_, i) => i).filter((i) => !onOutline.has(i));
  // All of it, with its triangles, when it is small enough to keep as it is.
  const all = tris && uv.length <= whole;
  const room = Math.max(0, (all ? uv.length : max) - outline.length);
  const every = inner.length > room ? Math.ceil(inner.length / Math.max(1, room)) : 1;
  const pick = [...outline, ...inner.filter((_, k) => k % every === 0)];
  const samples = pick.map((i) => { const p = toFrame(at[i]); return [r(uv[i][0]), r(uv[i][1]), r(p[0]), r(p[1]), r(p[2])]; });
  if (!all || pick.length !== uv.length) return { samples };
  const at2 = new Map(pick.map((i, k) => [i, k]));
  return { samples, tris: tris!.map((i) => at2.get(i)!) };
}

/**
 * Samples moved off the body by a sculpt field (GarmentDraft.sculpt) as the
 * garment's own cloth is: each along its piece's normal, turned away from the
 * body's axis, by the field there. `sign` -1 takes a field's push back out
 * (what a piece detached from a sculpted garment is kept as, so building it
 * again pushes it out once).
 */
export function sculptWorn(samples: number[][], at: (p: number[]) => number, sign = 1): number[][] {
  if (samples.length < 3) return samples;
  const n = samples.map(() => [0, 0, 0]);
  const tris = delaunay(samples.map((s) => [s[0], s[1]] as V2));
  for (let t = 0; t + 2 < tris.length; t += 3) {
    const [a, b, c] = [samples[tris[t]], samples[tris[t + 1]], samples[tris[t + 2]]];
    const u = [b[2] - a[2], b[3] - a[3], b[4] - a[4]], v = [c[2] - a[2], c[3] - a[3], c[4] - a[4]];
    const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of [tris[t], tris[t + 1], tris[t + 2]]) for (let k = 0; k < 3; k++) n[i][k] += f[k];
  }
  return samples.map((s, i) => {
    const p = [s[2], s[3], s[4]], d = at(p);
    if (!d) return s;
    let m = n[i];
    const l = Math.hypot(m[0], m[1], m[2]);
    if (l < 1e-12) return s;
    m = m.map((v) => v / l);
    if (m[0] * p[0] + m[1] * p[1] < 0) m = m.map((v) => -v);
    const r = (v: number) => Math.round(v * 1e5) / 1e5;
    return [s[0], s[1], r(p[0] + sign * m[0] * d), r(p[1] + sign * m[1] * d), r(p[2] + sign * m[2] * d)];
  });
}

/**
 * Lines drawn on a garment reaching the pieces sewn on it: a `cut` drawn
 * across a piece placed as worn (GarmentAttachment.worn) cuts it as it cuts
 * the garment's own cloth, the smaller part taken away. The line is found on
 * the piece where it lies (its worn samples, a triangle at a time), carried
 * into its flat outline, and the outline cut along it; what its sewing and
 * joins name by outline index is carried onto the outline as cut. Done as
 * the garment is built: the draft keeps the line and the piece as drawn.
 */

import type { GarmentAttachment, GarmentCurve } from '../../types/cloth';
import { delaunay } from './delaunay';

type V2 = [number, number];
/** How far off a piece a line may run and still be on it, metres. */
const ON_PIECE = 0.02;
/** A line followed in steps this long, metres. */
const STEP = 0.004;

const area = (pts: number[][]) => { let s = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; s += p[0] * q[1] - q[0] * p[1]; } return s / 2; };

/** The flat place under a 3D point on a piece as worn, if it is near it. */
function flatUnder(worn: number[][]): (q: number[]) => V2 | null {
  const uv = worn.map((s) => [s[0], s[1]] as V2), tris = delaunay(uv);
  return (q) => {
    let best: { d: number; uv: V2 } | null = null;
    for (let t = 0; t + 2 < tris.length; t += 3) {
      const A = worn[tris[t]], B = worn[tris[t + 1]], C = worn[tris[t + 2]];
      const a = [A[2], A[3], A[4]], ab = [B[2] - a[0], B[3] - a[1], B[4] - a[2]], ac = [C[2] - a[0], C[3] - a[1], C[4] - a[2]], ap = [q[0] - a[0], q[1] - a[1], q[2] - a[2]];
      const dot = (x: number[], y: number[]) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
      const d1 = dot(ab, ap), d2 = dot(ac, ap), d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
      if (Math.abs(den) < 1e-16) continue;
      // Over the triangle itself: off the piece's edge is not on it (clamped there, a line ran round its edge).
      const v = (d5 * d1 - d4 * d2) / den, w = (d3 * d2 - d4 * d1) / den;
      if (v < -1e-9 || w < -1e-9 || v + w > 1 + 1e-9) continue;
      const p = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
      const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      if (!best || d < best.d) best = { d, uv: [A[0] * (1 - v - w) + B[0] * v + C[0] * w, A[1] * (1 - v - w) + B[1] * v + C[1] * w] };
    }
    return best && best.d < ON_PIECE ? best.uv : null;
  };
}

/** Where segment p-q crosses segment a-b: its share along p-q and along a-b. */
function cross(p: number[], q: number[], a: number[], b: number[]): { s: number; t: number } | null {
  const rx = q[0] - p[0], ry = q[1] - p[1], sx = b[0] - a[0], sy = b[1] - a[1], den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-16) return null;
  const s = ((a[0] - p[0]) * sy - (a[1] - p[1]) * sx) / den, t = ((a[0] - p[0]) * ry - (a[1] - p[1]) * rx) / den;
  return s >= 0 && s <= 1 && t >= 0 && t <= 1 ? { s, t } : null;
}

/**
 * The piece with the `cut` lines drawn across it cut off it (the smaller
 * side of each taken away), or as it was. Its outline indices (sewn,
 * tacked, joins) carried onto the outline as cut; `others`' joins to it too.
 */
export function cutAttached(a: GarmentAttachment, curves: GarmentCurve[], others: GarmentAttachment[] = []): { piece: GarmentAttachment; others: GarmentAttachment[]; cutBy: string[] } {
  let piece = a, rest = others;
  const cutBy: string[] = [];
  if (!a.worn || a.worn.length < 3) return { piece, others: rest, cutBy };
  const under = flatUnder(a.worn);
  for (const c of curves) {
    if (c.kind !== 'cut' || c.points.length < 2) continue;
    // The line in steps, each step's place on the piece.
    const pts = c.closed ? [...c.points, c.points[0]] : c.points;
    const flat: (V2 | null)[] = [];
    for (let k = 1; k < pts.length; k++) {
      const p = pts[k - 1], q = pts[k], n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) / STEP));
      for (let i = k === 1 ? 0 : 1; i <= n; i++) flat.push(under(p.map((v, j) => v + ((q[j] - v) * i) / n)));
    }
    // Its longest run on the piece, drawn on a little past each end so it crosses the outline.
    let best: V2[] = [], run: V2[] = [];
    for (const f of [...flat, null]) { if (f) run.push(f); else { if (run.length > best.length) best = run; run = []; } }
    if (best.length < 2) continue;
    const ext = (a0: V2, a1: V2): V2 => { const dx = a0[0] - a1[0], dy = a0[1] - a1[1], l = Math.hypot(dx, dy) || 1; return [a0[0] + (dx / l) * ON_PIECE * 1.5, a0[1] + (dy / l) * ON_PIECE * 1.5]; };
    const line: V2[] = [ext(best[0], best[1]), ...best, ext(best[best.length - 1], best[best.length - 2])];
    const out = piece.outline, n = out.length;
    // The first and last places it crosses the outline.
    const hits: { at: number; edge: number; t: number; p: V2 }[] = [];
    for (let k = 1; k < line.length; k++) for (let e = 0; e < n; e++) {
      const h = cross(line[k - 1], line[k], out[e], out[(e + 1) % n]);
      if (h) hits.push({ at: k - 1 + h.s, edge: e, t: h.t, p: [line[k - 1][0] + (line[k][0] - line[k - 1][0]) * h.s, line[k - 1][1] + (line[k][1] - line[k - 1][1]) * h.s] });
    }
    if (hits.length < 2) continue;
    hits.sort((x, y) => x.at - y.at);
    const A = hits[0], B = hits[hits.length - 1];
    // The line's own points between, no closer together than a mesh step's worth.
    const inner: V2[] = [];
    line.forEach((q, k) => {
      if (k <= A.at || k >= B.at) return;
      const last = inner[inner.length - 1] ?? A.p;
      if (Math.hypot(q[0] - last[0], q[1] - last[1]) >= 2 * STEP && Math.hypot(q[0] - B.p[0], q[1] - B.p[1]) >= STEP) inner.push(q);
    });
    // The two sides: A, round the outline to B, back along the line; and B round to A, along the line.
    const between = (from: number, to: number) => { const ids: number[] = []; for (let k = (from + 1) % n; ; k = (k + 1) % n) { ids.push(k); if (k === to) break; } return from === to ? [] : ids; };
    const sideOne = { ids: [-1, ...between(A.edge, B.edge), -1, ...inner.map(() => -1).reverse()], pts: [A.p, ...between(A.edge, B.edge).map((k) => out[k]), B.p, ...inner.slice().reverse()] };
    const sideTwo = { ids: [-1, ...between(B.edge, A.edge), -1, ...inner.map(() => -1)], pts: [B.p, ...between(B.edge, A.edge).map((k) => out[k]), A.p, ...inner] };
    const keep = Math.abs(area(sideOne.pts)) >= Math.abs(area(sideTwo.pts)) ? sideOne : sideTwo;
    if (keep.pts.length < 3) continue;
    const newOf = new Map<number, number>();
    keep.ids.forEach((id, i) => { if (id >= 0) newOf.set(id, i); });
    const m = keep.pts.length;
    // A stretch from i round to j, as cut: from its first point kept to its last; gone if none is.
    const stretch = (s: [number, number]): [number, number] | null => {
      const ids: number[] = [];
      for (let k = s[0]; ; k = (k + 1) % n) { ids.push(k); if (k === s[1] || ids.length > n) break; }
      const kept = ids.filter((k) => newOf.has(k));
      if (kept.length < 2) return null;
      // Run on to where the cut is, if it runs through it: the cut's end kept on that side.
      return [newOf.get(kept[0])!, newOf.get(kept[kept.length - 1])!];
    };
    const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
    const sewn = piece.sewn ? stretch(piece.sewn) : stretch([0, 1]);
    const tacked = (piece.tacked ?? []).map(stretch).filter((s): s is [number, number] => !!s);
    const joins = (piece.joins ?? []).flatMap((j) => {
      const sa = stretch(j.a), sb = !j.with ? stretch(j.b) : j.b;
      return sa && sb ? [{ ...j, a: sa, b: sb }] : [];
    });
    piece = {
      ...piece, outline: keep.pts.map((q) => [r6(q[0]), r6(q[1])] as V2),
      sewn: sewn ?? [0, 0],
      ...(tacked.length ? { tacked } : { tacked: undefined }),
      ...(joins.length ? { joins } : { joins: undefined }),
    };
    rest = rest.map((o) => (o.joins?.some((j) => j.with === a.name) ? { ...o, joins: o.joins.flatMap((j) => { if (j.with !== a.name) return [j]; const sb = stretch(j.b); return sb ? [{ ...j, b: sb }] : []; }) } : o));
    void m;
    cutBy.push(c.name);
  }
  return { piece, others: rest, cutBy };
}

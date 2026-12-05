/**
 * Lines drawn on a piece sewn on (GarmentCurve.on), placed as worn
 * (GarmentAttachment.worn), doing to it what they do to the garment's own
 * cloth: a `cut` across it takes the smaller side away; a `seam` across it
 * parts it in two sewn back together along the line; an `open` across it
 * parts it in two left apart, and one run in from an edge slits it there.
 * The line is found on the piece where it lies (its worn samples, a
 * triangle at a time) and carried into its flat outline; what its sewing
 * and joins name by outline index is carried onto the pieces as cut. Done
 * as the garment is built: the draft keeps the line and the piece as drawn.
 */

import type { BodyFormMeasurements, GarmentAttachment, GarmentCurve } from '../../types/cloth';
import { delaunay } from './delaunay';
import { resolveGarmentPoint, resolveWornPoints } from './garmentPoint';

type V2 = [number, number];
/** How far off a piece a line may run and still be on it, metres. */
const ON_PIECE = 0.02;
/** A line followed in steps this long, metres. */
const STEP = 0.004;

const area = (pts: number[][]) => { let s = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; s += p[0] * q[1] - q[0] * p[1]; } return s / 2; };

/** The flat place under a 3D point on a piece as worn, if it is near it. */
function flatUnder(worn: number[][], wornTris?: number[]): (q: number[]) => V2 | null {
  const uv = worn.map((s) => [s[0], s[1]] as V2);
  const tris = wornTris && wornTris.length >= 3 ? wornTris : delaunay(uv);
  // Count edge occurrences so convex interior ridges/vertices are accepted while
  // boundary edges/vertices still reject points off the piece's perimeter.
  const edgeCount = new Map<string, number>();
  const ek = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  for (let t = 0; t + 2 < tris.length; t += 3) {
    const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
    for (const [a, b] of [[i0, i1], [i1, i2], [i2, i0]]) edgeCount.set(ek(a, b), (edgeCount.get(ek(a, b)) ?? 0) + 1);
  }
  const bndVert = new Uint8Array(worn.length);
  for (const [k, c] of edgeCount) if (c === 1) { const [a, b] = k.split(',').map(Number); bndVert[a] = 1; bndVert[b] = 1; }
  return (q) => {
    let best: { d: number; uv: V2; onBoundary: boolean } | null = null;
    for (let t = 0; t + 2 < tris.length; t += 3) {
      const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
      const A = worn[i0], B = worn[i1], C = worn[i2];
      const a = [A[2], A[3], A[4]], ab = [B[2] - a[0], B[3] - a[1], B[4] - a[2]], ac = [C[2] - a[0], C[3] - a[1], C[4] - a[2]], ap = [q[0] - a[0], q[1] - a[1], q[2] - a[2]];
      const dot = (x: number[], y: number[]) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
      const d1 = dot(ab, ap), d2 = dot(ac, ap), d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
      if (Math.abs(den) < 1e-16) continue;
      // Over the triangle itself: off the piece's edge is not on it (clamped there, a line ran round its edge).
      let v = (d5 * d1 - d4 * d2) / den, w = (d3 * d2 - d4 * d1) / den;
      let onBoundary = false;
      if (v < -1e-9 || w < -1e-9 || v + w > 1 + 1e-9) {
        const seg = (p0: number[], p1: number[]) => {
          const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2], l2 = dx * dx + dy * dy + dz * dz;
          return l2 > 1e-16 ? Math.max(0, Math.min(1, ((q[0] - p0[0]) * dx + (q[1] - p0[1]) * dy + (q[2] - p0[2]) * dz) / l2)) : 0;
        };
        let cv = -1, cw = -1, cd = Infinity, cBnd = false;
        const tryCand = (vv: number, ww: number, bnd: boolean) => {
          const px = a[0] + ab[0] * vv + ac[0] * ww, py = a[1] + ab[1] * vv + ac[1] * ww, pz = a[2] + ab[2] * vv + ac[2] * ww;
          const d = Math.hypot(px - q[0], py - q[1], pz - q[2]);
          if (d < cd - 1e-12 || (Math.abs(d - cd) <= 1e-12 && cBnd && !bnd)) { cd = d; cv = vv; cw = ww; cBnd = bnd; }
        };
        const u01 = seg(a, [B[2], B[3], B[4]]);
        tryCand(u01, 0, u01 <= 1e-9 ? !!bndVert[i0] : u01 >= 1 - 1e-9 ? !!bndVert[i1] : (edgeCount.get(ek(i0, i1)) ?? 0) === 1);
        const u02 = seg(a, [C[2], C[3], C[4]]);
        tryCand(0, u02, u02 <= 1e-9 ? !!bndVert[i0] : u02 >= 1 - 1e-9 ? !!bndVert[i2] : (edgeCount.get(ek(i0, i2)) ?? 0) === 1);
        const u12 = seg([B[2], B[3], B[4]], [C[2], C[3], C[4]]);
        tryCand(1 - u12, u12, u12 <= 1e-9 ? !!bndVert[i1] : u12 >= 1 - 1e-9 ? !!bndVert[i2] : (edgeCount.get(ek(i1, i2)) ?? 0) === 1);
        v = cv; w = cw; onBoundary = cBnd;
      }
      const p = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
      const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      if (!best || d < best.d - 1e-12 || (Math.abs(d - best.d) <= 1e-12 && best.onBoundary && !onBoundary)) {
        best = { d, uv: [A[0] * (1 - v - w) + B[0] * v + C[0] * w, A[1] * (1 - v - w) + B[1] * v + C[1] * w], onBoundary };
      }
    }
    return best && !best.onBoundary && best.d < ON_PIECE ? best.uv : null;
  };
}

/** Where segment p-q crosses segment a-b: its share along p-q and along a-b. */
function cross(p: number[], q: number[], a: number[], b: number[]): { s: number; t: number } | null {
  const rx = q[0] - p[0], ry = q[1] - p[1], sx = b[0] - a[0], sy = b[1] - a[1], den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-16) return null;
  const s = ((a[0] - p[0]) * sy - (a[1] - p[1]) * sx) / den, t = ((a[0] - p[0]) * ry - (a[1] - p[1]) * rx) / den;
  return s >= 0 && s <= 1 && t >= 0 && t <= 1 ? { s, t } : null;
}

type Piece = GarmentAttachment;
/** How far apart the two lips of a slit are cut, metres. */
const SLIT = 0.001;
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** The line where it lies on a piece, in its flat frame: its longest run on it, and whether each end is inside it (the line ended there) or ran off it. */
function lineOn(c: GarmentCurve, under: (q: number[]) => V2 | null, form?: BodyFormMeasurements): { pts: V2[]; startIn: boolean; endIn: boolean } | null {
  const resolved = c.points.map((p) => resolveGarmentPoint(p, form));
  const pts = c.closed ? [...resolved, resolved[0]] : resolved;
  const flat: (V2 | null)[] = [];
  for (let k = 1; k < pts.length; k++) {
    const p = pts[k - 1], q = pts[k], n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) / STEP));
    for (let i = k === 1 ? 0 : 1; i <= n; i++) flat.push(under(p.map((v, j) => v + ((q[j] - v) * i) / n)));
  }
  let best: V2[] = [], bs = -1, run: V2[] = [], rs = 0;
  flat.forEach((f, i) => { if (f) { if (!run.length) rs = i; run.push(f); } if (!f || i === flat.length - 1) { if (run.length > best.length) { best = run; bs = rs; } run = []; } });
  if (best.length < 2) return null;
  const startIn = bs === 0 && !c.closed, endIn = bs + best.length === flat.length && !c.closed;
  const ext = (a0: V2, a1: V2): V2 => { const dx = a0[0] - a1[0], dy = a0[1] - a1[1], l = Math.hypot(dx, dy) || 1; return [a0[0] + (dx / l) * ON_PIECE * 1.5, a0[1] + (dy / l) * ON_PIECE * 1.5]; };
  // Drawn on a little past an end that ran off the piece, so it crosses the outline there.
  return { pts: [...(startIn ? [] : [ext(best[0], best[1])]), ...best, ...(endIn ? [] : [ext(best[best.length - 1], best[best.length - 2])])], startIn, endIn };
}

/** Where a line crosses an outline, in order along the line. */
function crossings(line: V2[], out: number[][]): { at: number; edge: number; p: V2 }[] {
  const n = out.length, hits: { at: number; edge: number; p: V2 }[] = [];
  for (let k = 1; k < line.length; k++) for (let e = 0; e < n; e++) {
    const h = cross(line[k - 1], line[k], out[e], out[(e + 1) % n]);
    if (h) hits.push({ at: k - 1 + h.s, edge: e, p: [line[k - 1][0] + (line[k][0] - line[k - 1][0]) * h.s, line[k - 1][1] + (line[k][1] - line[k - 1][1]) * h.s] });
  }
  return hits.sort((x, y) => x.at - y.at);
}

/** The line's points from `from` to `to` along it, no closer together than a couple of steps. */
function along(line: V2[], from: { at: number; p: V2 }, to: { at: number; p: V2 }): V2[] {
  const inner: V2[] = [];
  line.forEach((q, k) => {
    if (k <= from.at || k >= to.at) return;
    const last = inner[inner.length - 1] ?? from.p;
    if (Math.hypot(q[0] - last[0], q[1] - last[1]) >= 2 * STEP && Math.hypot(q[0] - to.p[0], q[1] - to.p[1]) >= STEP) inner.push(q);
  });
  return inner;
}

/** A stretch of the old outline (from i round to j) on a new one, `newOf` old index to new: from its first point kept to its last; null if fewer than two are. */
function restretch(s: [number, number], n: number, newOf: Map<number, number>): [number, number] | null {
  const ids: number[] = [];
  for (let k = s[0]; ; k = (k + 1) % n) { ids.push(k); if (k === s[1] || ids.length > n) break; }
  const kept = ids.filter((k) => newOf.has(k));
  return kept.length < 2 ? null : [newOf.get(kept[0])!, newOf.get(kept[kept.length - 1])!];
}

/** A piece on a new outline: its own sewing carried across by `newOf` (its sewn side lost: sewn nowhere). */
function onOutline(p: Piece, pts: V2[], newOf: Map<number, number>): Piece {
  const n = p.outline.length, st = (s: [number, number]) => restretch(s, n, newOf);
  const sewn = st(p.sewn ?? [0, 1]);
  const tacked = (p.tacked ?? []).map(st).filter((s): s is [number, number] => !!s);
  const joins = (p.joins ?? []).flatMap((j) => { const sa = st(j.a), sb = j.with ? j.b : st(j.b); return sa && sb ? [{ ...j, a: sa, b: sb }] : []; });
  const out: Piece = { ...p, outline: pts.map((q) => [r6(q[0]), r6(q[1])] as V2), sewn: sewn ?? [0, 0] };
  if (tacked.length) out.tacked = tacked; else delete out.tacked;
  if (joins.length) out.joins = joins; else delete out.joins;
  return out;
}

/**
 * The pieces sewn on with the lines drawn on each (GarmentCurve.on: a line
 * on a piece is that piece's, and pieces split from it) done to it. `list`
 * the draft's attached pieces; what comes back replaces them, a piece parted
 * in two followed by its other part (its name and the line's).
 */
export function linesOnAttached(list: Piece[], curves: GarmentCurve[], form?: BodyFormMeasurements): { list: Piece[]; done: string[] } {
  let pieces = list.slice();
  const done: string[] = [];
  for (const c of curves) {
    if (!c.on || c.points.length < 2 || (c.kind !== 'cut' && c.kind !== 'seam' && c.kind !== 'open')) continue;
    for (let i = 0; i < pieces.length; i++) {
      const a = pieces[i];
      if (!a.worn || a.worn.length < 3 || !(c.on === a.name || c.on.startsWith(`${a.name}_`))) continue;
      const line = lineOn(c, flatUnder(resolveWornPoints(a.worn, form), a.wornTris), form);
      if (!line) continue;
      const out = a.outline, n = out.length, hits = crossings(line.pts, out);
      const retarget = (others: Piece[], to: (j: NonNullable<Piece['joins']>[number]) => NonNullable<Piece['joins']>[number] | null) =>
        others.map((o) => (o.joins?.some((j) => j.with === a.name) ? { ...o, joins: o.joins.flatMap((j) => { if (j.with !== a.name) return [j]; const r = to(j); return r ? [r] : []; }) } : o));
      if (hits.length >= 2) {
        const A = hits[0], B = hits[hits.length - 1], inner = along(line.pts, A, B);
        const between = (from: number, to: number) => { const ids: number[] = []; if (from === to) return ids; for (let k = (from + 1) % n; ; k = (k + 1) % n) { ids.push(k); if (k === to) break; } return ids; };
        const b1 = between(A.edge, B.edge), b2 = between(B.edge, A.edge);
        const one = { ids: [-1, ...b1, -1, ...inner.map(() => -1)], pts: [A.p, ...b1.map((k) => out[k] as V2), B.p, ...inner.slice().reverse()], cutAt: b1.length + 1 };
        const two = { ids: [-1, ...b2, -1, ...inner.map(() => -1)], pts: [B.p, ...b2.map((k) => out[k] as V2), A.p, ...inner], cutAt: b2.length + 1 };
        const [big, small] = Math.abs(area(one.pts)) >= Math.abs(area(two.pts)) ? [one, two] : [two, one];
        if (big.pts.length < 3) continue;
        const map = (side: typeof one) => { const m = new Map<number, number>(); side.ids.forEach((id, k) => { if (id >= 0) m.set(id, k); }); return m; };
        const mBig = map(big), mSmall = map(small);
        const kept = onOutline(a, big.pts, mBig);
        if (c.kind === 'cut') {
          pieces = retarget(pieces, (j) => { const sb = restretch(j.b, n, mBig); return sb ? { ...j, b: sb } : null; });
          pieces[i] = kept;
        } else {
          const name = `${a.name}_${c.name}`;
          const other = onOutline({ ...a, name }, small.pts, mSmall);
          if (c.kind === 'seam') (kept.joins ??= []).push({ a: [big.cutAt, 0], b: [small.cutAt, 0], reversed: true, with: name });
          pieces = retarget(pieces, (j) => { const sb = restretch(j.b, n, mBig); if (sb) return { ...j, b: sb }; const ss = restretch(j.b, n, mSmall); return ss ? { ...j, b: ss, with: name } : null; });
          pieces[i] = kept;
          pieces.splice(i + 1, 0, other);
          i++;
        }
        done.push(c.name);
      } else if (hits.length === 1 && c.kind === 'open' && (line.startIn || line.endIn)) {
        // Slit in from an edge to where the line ends: its two lips a hair apart, meeting at its end.
        const pts = line.startIn ? line.pts.slice().reverse() : line.pts;
        const Ar = crossings(pts, out)[0];
        const lip = along(pts, Ar, { at: pts.length - 1, p: pts[pts.length - 1] });
        const tip = pts[pts.length - 1], path = [Ar.p, ...lip, tip];
        const side = (k: number, s: number): V2 => {
          const p = path[k], q = path[Math.min(path.length - 1, k + 1)], o = path[Math.max(0, k - 1)], dx = q[0] - o[0], dy = q[1] - o[1], l = Math.hypot(dx, dy) || 1;
          return [p[0] - (dy / l) * s * SLIT / 2, p[1] + (dx / l) * s * SLIT / 2];
        };
        const lipA = path.slice(0, -1).map((_, k) => side(k, 1)), lipB = path.slice(0, -1).map((_, k) => side(k, -1)).reverse();
        // Round the outline: up to the edge it enters by, in along one lip, out along the other.
        const e = Ar.edge, ins = [...lipA, tip, ...lipB];
        // Which lip is met first going round depends on which way the outline runs.
        const dir = [out[(e + 1) % n][0] - out[e][0], out[(e + 1) % n][1] - out[e][1]];
        const firstIsA = (lipA[0][0] - lipB[lipB.length - 1][0]) * dir[0] + (lipA[0][1] - lipB[lipB.length - 1][1]) * dir[1] < 0;
        const slit = firstIsA ? ins : ins.slice().reverse();
        const ptsNew: V2[] = [], newOf = new Map<number, number>();
        for (let k = 0; k < n; k++) { newOf.set(k, ptsNew.length); ptsNew.push(out[k] as V2); if (k === e) ptsNew.push(...slit); }
        pieces[i] = onOutline(a, ptsNew, newOf);
        pieces = retarget(pieces, (j) => { const sb = restretch(j.b, n, newOf); return sb ? { ...j, b: sb } : null; });
        done.push(c.name);
      }
    }
  }
  return { list: pieces, done };
}

/**
 * Traces a `kind: 'line'` curve `c` onto a placed mesh `(uv, pts, tris)` (where `pts` are in form-local 3D coordinates),
 * returning consecutive local vertex pairs `[a, b]` along the mesh's edges.
 */
export function traceLineOnMesh(c: GarmentCurve, uv: number[][], pts: number[][], tris: number[], form?: BodyFormMeasurements): [number, number][] {
  if (c.points.length < 2 || uv.length < 3 || tris.length < 3) return [];
  const samples = uv.map((q, i) => [q[0], q[1], pts[i][0], pts[i][1], pts[i][2]]);
  const line = lineOn({ ...c, closed: !!c.closed }, flatUnder(samples, tris), form);
  if (!line || line.pts.length < 2) return [];
  // Keep only interior samples inside the piece (drop the ON_PIECE overshoot extensions when open).
  const queryPts = c.closed
    ? line.pts
    : line.pts.slice(line.startIn ? 0 : 1, line.endIn ? line.pts.length : line.pts.length - 1);
  if (queryPts.length < 2) return [];

  const nbr: number[][] = uv.map(() => []);
  for (let t = 0; t < tris.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = tris[t + e], b = tris[t + ((e + 1) % 3)];
      if (!nbr[a].includes(b)) nbr[a].push(b);
      if (!nbr[b].includes(a)) nbr[b].push(a);
    }
  }
  const nearestUv = (q: V2) => {
    let best = 0, bd = Infinity;
    for (let i = 0; i < uv.length; i++) {
      const d = (uv[i][0] - q[0]) ** 2 + (uv[i][1] - q[1]) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  const waypoints: number[] = [];
  for (const q of queryPts) {
    const v = nearestUv(q);
    if (waypoints[waypoints.length - 1] !== v) waypoints.push(v);
  }
  if (c.closed && waypoints.length > 2 && waypoints[0] !== waypoints[waypoints.length - 1]) {
    waypoints.push(waypoints[0]);
  }
  if (waypoints.length < 2) return [];

  const chainVerts: number[] = [waypoints[0]];
  for (let w = 1; w < waypoints.length; w++) {
    const goal = waypoints[w];
    let cur = chainVerts[chainVerts.length - 1];
    if (cur === goal) continue;
    const seen = new Set<number>([cur]);
    for (let step = 0; step < 64 && cur !== goal; step++) {
      const gx = uv[goal][0], gy = uv[goal][1];
      let best = -1, bd = (uv[cur][0] - gx) ** 2 + (uv[cur][1] - gy) ** 2;
      for (const nb of nbr[cur]) {
        if (seen.has(nb)) continue;
        const d = (uv[nb][0] - gx) ** 2 + (uv[nb][1] - gy) ** 2;
        if (d < bd) { bd = d; best = nb; }
      }
      if (best < 0) {
        chainVerts.push(goal);
        break;
      }
      seen.add(best);
      chainVerts.push(best);
      cur = best;
    }
  }
  const segs: [number, number][] = [];
  for (let i = 1; i < chainVerts.length; i++) {
    const a = chainVerts[i - 1], b = chainVerts[i];
    if (a !== b) segs.push([a, b]);
  }
  return segs;
}

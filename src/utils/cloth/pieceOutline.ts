/**
 * A pattern piece's outline redrawn (GarmentOutline): points on it as cut
 * (`from`) moved to `to`. The outline between two of them is carried by the
 * pair (turned and stretched with the chord between them, so its curve
 * keeps its shape), and the cloth inside follows the outline smoothly (mean
 * value coordinates over it). What the garment is sewn from and what the
 * pattern draws are the piece so moved: one source for both.
 *
 * And what the 2D editor writes with: handles for a piece's outline, moved,
 * added and taken away, on a panel (as `outlines`) and on a piece sewn on
 * (its own `outline`, whose indices its sewing refers to).
 */

import type { GarmentAttachment, GarmentOutline } from '../../types/cloth';

type V2 = [number, number];

/** Where `q` goes under the similarity taking a to A and b to B (complex: A + (q - a) (B - A) / (b - a)). */
function similar(q: number[], a: number[], b: number[], A: number[], B: number[]): V2 {
  const fx = b[0] - a[0], fy = b[1] - a[1], tx = B[0] - A[0], ty = B[1] - A[1], d = fx * fx + fy * fy;
  const rx = q[0] - a[0], ry = q[1] - a[1];
  if (d < 1e-16) return [A[0] + rx, A[1] + ry];
  const kx = (tx * fx + ty * fy) / d, ky = (ty * fx - tx * fy) / d;
  return [A[0] + rx * kx - ry * ky, A[1] + rx * ky + ry * kx];
}

/** Each handle's place on the outline: the outline point nearest it. */
function anchors(uv: number[][], outline: number[], pts: number[][]): number[] {
  return pts.map((p) => {
    let best = 0, bd = Infinity;
    outline.forEach((l, k) => { const d = (uv[l][0] - p[0]) ** 2 + (uv[l][1] - p[1]) ** 2; if (d < bd) { bd = d; best = k; } });
    return best;
  });
}

/** Mean value coordinates of `q` in the closed polygon `poly` (null on a vertex: that vertex's index, negative-encoded). */
function meanValue(q: number[], poly: number[][]): number[] | number {
  const n = poly.length, d = poly.map((p) => [p[0] - q[0], p[1] - q[1]]), r = d.map((v) => Math.hypot(v[0], v[1]));
  for (let i = 0; i < n; i++) if (r[i] < 1e-12) return i;
  const tanHalf = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, cr = d[i][0] * d[j][1] - d[i][1] * d[j][0], dt = d[i][0] * d[j][0] + d[i][1] * d[j][1];
    const den = r[i] * r[j] + dt;
    // On the edge itself: between its two ends by how far along.
    if (Math.abs(cr) < 1e-14 && dt < 0) { const w = new Array(n).fill(0); w[i] = r[j] / (r[i] + r[j]); w[j] = r[i] / (r[i] + r[j]); return w; }
    tanHalf[i] = den > 1e-18 ? cr / den : Math.sign(cr) * 1e9;
  }
  const w = new Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) { w[i] = (tanHalf[(i - 1 + n) % n] + tanHalf[i]) / r[i]; sum += w[i]; }
  if (Math.abs(sum) < 1e-18) return w.map(() => 1 / n);
  return w.map((v) => v / sum);
}

/** True if two 2D segments (a, b) and (c, d) properly intersect (excluding shared endpoints). */
function segmentsCross(a: V2, b: V2, c: V2, d: V2): boolean {
  const ccw = (p: V2, q: V2, r: V2) => (r[1] - p[1]) * (q[0] - p[0]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = ccw(a, b, c), d2 = ccw(a, b, d);
  const d3 = ccw(c, d, a), d4 = ccw(c, d, b);
  return ((d1 > 1e-12 && d2 < -1e-12) || (d1 < -1e-12 && d2 > 1e-12))
    && ((d3 > 1e-12 && d4 < -1e-12) || (d3 < -1e-12 && d4 > 1e-12));
}

/** True if a closed 2D polygon has any non-adjacent edges that cross each other. */
export function hasSelfIntersection(poly: readonly V2[]): boolean {
  const n = poly.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = poly[i], b = poly[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsCross(a, b, poly[j], poly[(j + 1) % n])) return true;
    }
  }
  return false;
}

/**
 * The piece's points with its outline redrawn by `edits` (each its own
 * `from` and `to`, in the piece's flat frame); `uv` as it is where none
 * apply. `outline` in order round it. Guards against self-intersecting
 * outlines by damping over-stretched handle displacements.
 */
export function warpPiece(uv: [number, number][], outline: number[], edits: { from: number[][]; to: number[][] }[]): [number, number][] {
  let cur = uv;
  for (const e of edits) {
    const H = Math.min(e.from.length, e.to.length);
    if (H < 2 || outline.length < 3) continue;
    const pos = anchors(cur, outline, e.from.slice(0, H));
    // In order round the outline, one handle to a point.
    const order = Array.from({ length: H }, (_, h) => h).sort((a, b) => pos[a] - pos[b]).filter((h, i, all) => i === 0 || pos[h] !== pos[all[i - 1]]);
    if (order.length < 2) continue;
    const m = outline.length;
    const buildMoved = (scale: number) => {
      const moved = new Map<number, V2>();
      for (let i = 0; i < order.length; i++) {
        const a = order[i], b = order[(i + 1) % order.length];
        const ta: V2 = [e.from[a][0] + (e.to[a][0] - e.from[a][0]) * scale, e.from[a][1] + (e.to[a][1] - e.from[a][1]) * scale];
        const tb: V2 = [e.from[b][0] + (e.to[b][0] - e.from[b][0]) * scale, e.from[b][1] + (e.to[b][1] - e.from[b][1]) * scale];
        const span = (pos[b] - pos[a] + m) % m || m;
        for (let s = 0; s < span; s++) {
          const k = (pos[a] + s) % m, l = outline[k];
          moved.set(l, similar(cur[l], e.from[a], e.from[b], ta, tb));
        }
      }
      return moved;
    };
    let moved = buildMoved(1);
    const warpedPoly = outline.map((l) => moved.get(l)!);
    if (hasSelfIntersection(warpedPoly)) {
      // Binary-search the largest safe scale in [0, 1] that keeps the outline simple.
      let lo = 0, hi = 1;
      for (let iter = 0; iter < 10; iter++) {
        const mid = 0.5 * (lo + hi);
        const cand = buildMoved(mid);
        if (hasSelfIntersection(outline.map((l) => cand.get(l)!))) hi = mid;
        else { lo = mid; moved = cand; }
      }
      if (lo === 0) moved = buildMoved(0);
    }
    const poly = outline.map((l) => cur[l]), disp = outline.map((l) => { const q = moved.get(l)!; return [q[0] - cur[l][0], q[1] - cur[l][1]]; });
    cur = cur.map((q, i) => {
      const got = moved.get(i);
      if (got) return got;
      const w = meanValue(q, poly);
      if (typeof w === 'number') return [q[0] + disp[w][0], q[1] + disp[w][1]];
      let dx = 0, dy = 0;
      for (let k = 0; k < w.length; k++) { dx += w[k] * disp[k][0]; dy += w[k] * disp[k][1]; }
      return [q[0] + dx, q[1] + dy];
    });
  }
  return cur;
}

/** The outline entries for a piece: its own, and its mirror image's mirrored onto it (u turned). */
export function outlineEditsFor(list: GarmentOutline[] | undefined, piece: string, mate?: string): { from: number[][]; to: number[][] }[] {
  const out: { from: number[][]; to: number[][] }[] = [];
  const turn = (pts: number[][]) => pts.map((q) => [-q[0], q[1]]);
  for (const o of list ?? []) {
    if (o.piece === piece) out.push({ from: o.from, to: o.to });
    else if (mate && o.piece === mate && o.mirror !== false && !(list ?? []).some((p) => p.piece === piece)) out.push({ from: turn(o.from), to: turn(o.to) });
  }
  return out;
}

/** Ramer-Douglas-Peucker on a closed outline: the indices (into `pts`) kept, within `tol`, at most `max` (the furthest out kept first). */
export function simplifyClosed(pts: number[][], tol: number, max = 48): number[] {
  const n = pts.length;
  if (n <= 3) return pts.map((_, i) => i);
  // Start at the point furthest from the first, and the first.
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) { const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]); if (d > fd) { fd = d; far = i; } }
  const keep = new Set<number>([0, far]);
  const off = (i: number, a: number, b: number) => {
    const ax = pts[a][0], ay = pts[a][1], bx = pts[b][0] - ax, by = pts[b][1] - ay, l = Math.hypot(bx, by);
    const px = pts[i][0] - ax, py = pts[i][1] - ay;
    return l < 1e-12 ? Math.hypot(px, py) : Math.abs(px * by - py * bx) / l;
  };
  for (;;) {
    if (keep.size >= max) break;
    const ks = [...keep].sort((a, b) => a - b);
    let best = -1, bd = tol;
    for (let s = 0; s < ks.length; s++) {
      const a = ks[s], b = ks[(s + 1) % ks.length], span = (b - a + n) % n;
      for (let t = 1; t < span; t++) { const i = (a + t) % n, d = off(i, a, b); if (d > bd) { bd = d; best = i; } }
    }
    if (best < 0) break;
    keep.add(best);
  }
  return [...keep].sort((a, b) => a - b);
}

/**
 * Corner-first closed outline simplification: preserves sharp pattern corners
 * (turning angle >= `cornerAngleDeg`, e.g. shoulder/neckline/armhole/hem junctions)
 * first, then refines curved spans with RDP up to `max` (10–16 clean handles).
 */
export function simplifyCorners(pts: number[][], tol = 0.008, max = 14, cornerAngleDeg = 28): number[] {
  const n = pts.length;
  if (n <= 3) return pts.map((_, i) => i);
  const keep = new Set<number>();
  const cosThresh = Math.cos((cornerAngleDeg * Math.PI) / 180);
  // Detect sharp corners using local chord vectors (~2 steps when dense to ignore mesh jitter)
  const stride = n > 24 ? 2 : 1;
  const corners: { idx: number; turn: number }[] = [];
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - stride + n) % n];
    const cur = pts[i];
    const next = pts[(i + stride) % n];
    const ax = cur[0] - prev[0], ay = cur[1] - prev[1], al = Math.hypot(ax, ay);
    const bx = next[0] - cur[0], by = next[1] - cur[1], bl = Math.hypot(bx, by);
    if (al < 1e-9 || bl < 1e-9) continue;
    const cos = (ax * bx + ay * by) / (al * bl);
    if (cos < cosThresh) corners.push({ idx: i, turn: 1 - cos });
  }
  // Suppress adjacent duplicate corner hits, keeping the sharpest local peak
  corners.sort((a, b) => b.turn - a.turn);
  const minGap = Math.max(2, Math.floor(n / 18));
  for (const c of corners) {
    if (keep.size >= Math.max(4, max - 4)) break;
    let near = false;
    for (const k of keep) {
      const dist = Math.min((c.idx - k + n) % n, (k - c.idx + n) % n);
      if (dist < minGap) { near = true; break; }
    }
    if (!near) keep.add(c.idx);
  }
  if (keep.size < 2) {
    let far = 0, fd = -1;
    for (let i = 1; i < n; i++) {
      const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]);
      if (d > fd) { fd = d; far = i; }
    }
    keep.add(0);
    keep.add(far);
  }
  const off = (i: number, a: number, b: number) => {
    const ax = pts[a][0], ay = pts[a][1], bx = pts[b][0] - ax, by = pts[b][1] - ay, l = Math.hypot(bx, by);
    const px = pts[i][0] - ax, py = pts[i][1] - ay;
    return l < 1e-12 ? Math.hypot(px, py) : Math.abs(px * by - py * bx) / l;
  };
  for (;;) {
    if (keep.size >= max) break;
    const ks = [...keep].sort((a, b) => a - b);
    let best = -1, bd = tol;
    for (let s = 0; s < ks.length; s++) {
      const a = ks[s], b = ks[(s + 1) % ks.length], span = (b - a + n) % n;
      for (let t = 1; t < span; t++) {
        const i = (a + t) % n, d = off(i, a, b);
        if (d > bd) { bd = d; best = i; }
      }
    }
    if (best < 0) break;
    keep.add(best);
  }
  return [...keep].sort((a, b) => a - b);
}

/** Handles for a panel's outline as built: its entry's points where it has one, else corner-first simplified (10–16 handles). */
export function panelHandles(uv: number[][], outline: number[], entry?: GarmentOutline, maxHandles = 14): V2[] {
  if (entry) return entry.to.map((q) => [q[0], q[1]]);
  const pts = outline.map((l) => uv[l]);
  return simplifyCorners(pts, 0.008, maxHandles).map((i) => [pts[i][0], pts[i][1]]);
}

const r5 = (v: number) => Math.round(v * 1e5) / 1e5;

/** A panel's entry with handle `h` moved to `p` (a first edit starts from `handles` as they are). */
export function moveHandle(entry: GarmentOutline | undefined, piece: string, handles: V2[], h: number, p: number[]): GarmentOutline {
  const from = entry ? entry.from.map((q) => [q[0], q[1]] as V2) : handles.map((q) => [r5(q[0]), r5(q[1])] as V2);
  const to = (entry ? entry.to : from).map((q, i) => (i === h ? [r5(p[0]), r5(p[1])] : [q[0], q[1]]) as V2);
  return { ...(entry ?? {}), piece, from, to };
}

/** The segment of a closed polygon nearest `p`: the index it starts at, and how far along. */
function nearestSegment(poly: number[][], p: number[]): { k: number; t: number } {
  let best = { k: 0, t: 0, d: Infinity };
  for (let k = 0; k < poly.length; k++) {
    const a = poly[k], b = poly[(k + 1) % poly.length], bx = b[0] - a[0], by = b[1] - a[1], l2 = bx * bx + by * by;
    const t = l2 > 1e-16 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * bx + (p[1] - a[1]) * by) / l2)) : 0;
    const d = Math.hypot(a[0] + bx * t - p[0], a[1] + by * t - p[1]);
    if (d < best.d) best = { k, t, d };
  }
  return best;
}

/** A panel's entry with a handle added at `p` (on its outline as drawn), between the two it falls between. */
export function addHandle(entry: GarmentOutline | undefined, piece: string, handles: V2[], p: number[]): GarmentOutline {
  const from = entry ? entry.from.map((q) => [q[0], q[1]] as V2) : handles.map((q) => [r5(q[0]), r5(q[1])] as V2);
  const to = entry ? entry.to.map((q) => [q[0], q[1]] as V2) : from.map((q) => [q[0], q[1]] as V2);
  const { k } = nearestSegment(to, p), j = (k + 1) % to.length;
  // Where it was before the outline was moved: back through the pair's own similarity.
  const back = similar(p, to[k], to[j], from[k], from[j]);
  from.splice(k + 1, 0, [r5(back[0]), r5(back[1])]);
  to.splice(k + 1, 0, [r5(p[0]), r5(p[1])]);
  return { ...(entry ?? {}), piece, from, to };
}

/** A panel's entry with handle `h` taken away (that stretch of outline then follows the handles either side); null once none moves anything. */
export function removeHandle(entry: GarmentOutline | undefined, piece: string, handles: V2[], h: number): GarmentOutline | null {
  const base = entry ?? { piece, from: handles.map((q) => [q[0], q[1]] as V2), to: handles.map((q) => [q[0], q[1]] as V2) };
  if (base.from.length <= 3) return entry ?? null;
  const from = base.from.filter((_, i) => i !== h), to = base.to.filter((_, i) => i !== h);
  const still = from.some((q, i) => Math.hypot(q[0] - to[i][0], q[1] - to[i][1]) > 1e-6);
  return still || entry ? { ...base, from, to } : null;
}

// ---- A piece sewn on: its own outline, its sewing by outline index.

/** Outline index `i` once a point is put in at `k` (before what was there). */
const shiftIn = (i: number, k: number) => (i >= k ? i + 1 : i);
/** Outline index `i` once point `k` is taken out (a reference to it goes to the one before). */
const shiftOut = (i: number, k: number, n: number) => (i > k ? i - 1 : i === k ? (k - 1 + n) % n : i) % Math.max(1, n - 1);

/** Every outline index a piece's sewing refers to, remapped by `f` (its own, and others' joins `with` it). */
function remap(list: GarmentAttachment[], idx: number, f: (i: number) => number): GarmentAttachment[] {
  const name = list[idx].name;
  return list.map((a, j) => {
    if (j === idx) {
      const pair = (p: [number, number]) => [f(p[0]), f(p[1])] as [number, number];
      return {
        ...a,
        ...(a.sewn ? { sewn: pair(a.sewn) } : {}),
        ...(a.tacked ? { tacked: a.tacked.map(pair) } : {}),
        ...(a.joins ? { joins: a.joins.map((jn) => ({ ...jn, a: pair(jn.a), ...(!jn.with || jn.with === name ? { b: pair(jn.b) } : {}) })) } : {}),
      };
    }
    if (!a.joins?.some((jn) => jn.with === name)) return a;
    return { ...a, joins: a.joins.map((jn) => (jn.with === name ? { ...jn, b: [f(jn.b[0]), f(jn.b[1])] as [number, number] } : jn)) };
  });
}

/** The pieces with a point put into piece `idx`'s outline at `p`, on the side it is nearest. */
export function insertOutlinePoint(list: GarmentAttachment[], idx: number, p: number[]): GarmentAttachment[] {
  const a = list[idx], { k } = nearestSegment(a.outline, p), at = k + 1;
  const out = remap(list, idx, (i) => shiftIn(i, at));
  const outline = a.outline.slice();
  outline.splice(at, 0, [r5(p[0]), r5(p[1])]);
  out[idx] = { ...out[idx], outline };
  return out;
}

/** The pieces with point `k` of piece `idx`'s outline moved to `p`. */
export function moveOutlinePoint(list: GarmentAttachment[], idx: number, k: number, p: number[]): GarmentAttachment[] {
  return list.map((a, j) => (j === idx ? { ...a, outline: a.outline.map((q, i) => (i === k ? [r5(p[0]), r5(p[1])] : q) as [number, number]) } : a));
}

/** The pieces with point `k` taken out of piece `idx`'s outline (never under three). */
export function removeOutlinePoint(list: GarmentAttachment[], idx: number, k: number): GarmentAttachment[] {
  const a = list[idx], n = a.outline.length;
  if (n <= 3) return list;
  const out = remap(list, idx, (i) => shiftOut(i, k, n));
  out[idx] = { ...out[idx], outline: a.outline.filter((_, i) => i !== k) };
  return out;
}

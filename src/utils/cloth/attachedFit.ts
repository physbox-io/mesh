/**
 * A piece sewn round a line that goes round a part of the body (a limb, the
 * head) started worn over it (GarmentAttachment.fit), not hung from the line:
 * a sleeve down the arm from an armhole or a cuff, a hood up over the head
 * from a neckline. Nothing here knows what the piece is: the part is the
 * form's limb whose line passes through the loop the garment's line makes,
 * and the piece is laid along that limb from where the line goes round it,
 * each point at its own distance from the line on along the limb (on over
 * the limb's end, as over a crown), as far out from the limb's line as the
 * garment's line is there; then drawn toward its cut lengths and its joins
 * closed, kept clear of the form all the while.
 */

import type { LimbPath } from './limbPath';

type V3 = number[];
const sub = (a: V3, b: V3) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);

/** How much of a point's offset past an end of the sewn stretch it starts turned round the limb by. */
const PAST_END = 0.15;
/** How far out from its seam a pushed-back piece's far point is drawn to, past its fold, metres. */
const PUSHED_OFF = 0.05;
/** Off the garment near where it is sewn to it, metres. */
const NEAR_SEAM = 0.003;
/** How far each pass draws a fitted piece's point toward the middle of its neighbours. */
const SMOOTH = 0.05;

/** A limb's line, as the form frame has it, and the frame's way to the world's. */
export interface FitLimbs {
  paths: { name: string; path: LimbPath; length: number }[];
  toWorld: (p: number[]) => number[];
  fromWorld: (p: number[]) => number[];
}

/** Where a limb's line goes through a closed line (world points): the limb, and how far along its line (straight on before its root) that is. */
export interface FitAxis { name: string; path: LimbPath; length: number; s0: number; toWorld: (p: number[]) => number[]; fromWorld: (p: number[]) => number[] }

/** The limb whose line passes through the loop `pts` (world), nearest the loop's middle; null if none does. */
export function limbThrough(pts: number[][], limbs: FitLimbs): FitAxis | null {
  if (pts.length < 3) return null;
  const P = pts.map(limbs.fromWorld);
  const c = [0, 1, 2].map((k) => P.reduce((s, p) => s + p[k], 0) / P.length);
  // Newell's normal of the loop.
  const nrm = [0, 0, 0];
  for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; nrm[0] += (a[1] - b[1]) * (a[2] + b[2]); nrm[1] += (a[2] - b[2]) * (a[0] + b[0]); nrm[2] += (a[0] - b[0]) * (a[1] + b[1]); }
  const nl = len(nrm);
  if (nl < 1e-9) return null;
  const N = nrm.map((v) => v / nl);
  const e1 = Math.abs(N[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], u = (() => { const w = sub(e1, N.map((v) => v * dot(e1, N))); const l = len(w); return w.map((v) => v / l); })(), v = cross(N, u);
  const flat = P.map((p) => [dot(sub(p, c), u), dot(sub(p, c), v)]);
  const radius = Math.max(...flat.map((q) => Math.hypot(q[0], q[1])));
  let best: FitAxis | null = null, bestD = Infinity;
  for (const { name, path, length } of limbs.paths) {
    const step = 0.005;
    let prev = dot(sub(path.at(-0.15), c), N);
    for (let s = -0.15 + step; s <= length + 1e-9; s += step) {
      const h = dot(sub(path.at(s), c), N);
      if ((prev <= 0) !== (h <= 0)) {
        const s0 = s - step + (step * prev) / (prev - h || 1), q = sub(path.at(s0), c), at = [dot(q, u), dot(q, v)];
        // Inside the loop (winding number), and not far from its middle.
        let wind = 0;
        for (let i = 0; i < flat.length; i++) {
          const a = flat[i], b = flat[(i + 1) % flat.length];
          if (a[1] <= at[1]) { if (b[1] > at[1] && (b[0] - a[0]) * (at[1] - a[1]) - (at[0] - a[0]) * (b[1] - a[1]) > 0) wind++; }
          else if (b[1] <= at[1] && (b[0] - a[0]) * (at[1] - a[1]) - (at[0] - a[0]) * (b[1] - a[1]) < 0) wind--;
        }
        const d = Math.hypot(at[0], at[1]);
        if (wind !== 0 && d < radius && d < bestD) { bestD = d; best = { name, path, length, s0, toWorld: limbs.toWorld, fromWorld: limbs.fromWorld }; }
      }
      prev = h;
    }
  }
  return best;
}

/**
 * A straight line out through the loop `pts` (world) from its middle, square
 * to it, the way `out` points (the garment's outside there): what a piece
 * round a line that goes round no part of the body is laid along.
 */
export function straightThrough(pts: number[][], out: number[], limbs: Pick<FitLimbs, 'toWorld' | 'fromWorld'>): FitAxis | null {
  if (pts.length < 3) return null;
  const P = pts.map(limbs.fromWorld), c = [0, 1, 2].map((k) => P.reduce((s, p) => s + p[k], 0) / P.length);
  const nrm = [0, 0, 0];
  for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; nrm[0] += (a[1] - b[1]) * (a[2] + b[2]); nrm[1] += (a[2] - b[2]) * (a[0] + b[0]); nrm[2] += (a[0] - b[0]) * (a[1] + b[1]); }
  const nl = len(nrm);
  if (nl < 1e-9) return null;
  const o0 = limbs.fromWorld([0, 0, 0]), o1 = limbs.fromWorld(out), outF = sub(o1, o0);
  const N = nrm.map((v) => (v / nl) * (dot(nrm, outF) < 0 ? -1 : 1));
  const path = {
    length: 10, jointAt: 0, bend: 0, joints: [],
    at: (s: number) => c.map((v, k) => v + N[k] * s),
    tangent: () => N.slice(),
    carry: (v: number[]) => v.slice(),
  } as unknown as LimbPath;
  return { name: 'straight', path, length: 10, s0: 0, toWorld: limbs.toWorld, fromWorld: limbs.fromWorld };
}

/** How a point a distance `away` on from the line (world point `onLine`) lies along the limb, as worn, and the point of the limb's line it is out from: world. */
export function fitPoint(axis: FitAxis, onLine: number[], away: number, along: number, off = 0, scale = 1): { p: number[]; c: number[] } {
  const p = axis.fromWorld(onLine), { path, s0, length } = axis;
  const t0 = path.tangent(s0), rel = sub(p, path.at(s0));
  const radial = sub(rel, t0.map((x) => x * dot(rel, t0)));
  // A little further out than the line, as the piece's sewn side is tacked off its face: level with it, the garment's edge ran through its first triangles.
  const r0 = Math.max(1e-4, len(radial));
  const r = r0 * (away > 0 ? scale : 1) + off;
  let uh = radial.map((x) => x / r0);
  // Past an end of the stretch sewn on: round the limb a little that way
  // (all of `along`, a hood's top past its neck edge's front went round in
  // front of the face onto the other side), to be drawn out as it relaxes.
  if (Math.abs(along) > 1e-9) { const th = (PAST_END * along) / r, w = cross(t0, uh); uh = uh.map((x, k) => x * Math.cos(th) + w[k] * Math.sin(th)); }
  // From the line point's own place along the limb: a line that is not
  // square to it (a neckline lower at the front) is followed, not levelled.
  const sL = s0 + dot(rel, t0), s = sL + away, end = Math.max(sL, length);
  if (s <= end) {
    const ui = path.carry(uh, s0, s);
    const c = path.at(s);
    return { p: axis.toWorld(c.map((x, k) => x + ui[k] * r)), c: axis.toWorld(c) };
  }
  // On over the limb's end, as over a dome: round toward its tip, never past it.
  const ui = path.carry(uh, s0, end), te = path.tangent(end), ce = path.at(end);
  const psi = (Math.PI / 2) * (1 - Math.exp(-(s - end) / (r * Math.PI / 2)));
  return { p: axis.toWorld(ce.map((x, k) => x + te[k] * r * Math.sin(psi) + ui[k] * r * Math.cos(psi))), c: axis.toWorld(ce) };
}

/** What a fitted piece is, for drawing it to its cut lengths with what it is joined to. */
export interface FitRelaxPiece {
  start: number[][];
  uv: number[][];
  tris: number[];
  /** Its points that stay where they start (its sewn side). */
  fixed: Set<number>;
  /** Its points that should stay clear of the garment too (well away from where it is sewn). */
  farFromSeam: Set<number>;
}

/**
 * Fitted pieces drawn toward their cut lengths, their joins (`pairs`: piece
 * and point to piece and point) closed, each point kept `clear` off the form
 * (`clearOf`: the nearest point of a surface and its outward normal) and off
 * the garment where it is not near its seam. Whether they end clear of each other.
 */
export function relaxFitted(
  pieces: FitRelaxPiece[], pairs: [number, number, number, number][],
  clearOf: ((q: number[], reach?: number) => { p: number[]; n: number[]; h: number } | null)[], garment: ((q: number[], reach?: number) => { p: number[]; n: number[]; h: number; side: number } | null) | null,
  clear: number, passes = 150,
): boolean {
  const edges = pieces.map((pc) => {
    const out: [number, number, number][] = [], seen = new Set<number>();
    for (let t = 0; t < pc.tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = pc.tris[t + e], b = pc.tris[t + ((e + 1) % 3)], key = a < b ? a * 1e6 + b : b * 1e6 + a;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([a, b, Math.hypot(pc.uv[a][0] - pc.uv[b][0], pc.uv[a][1] - pc.uv[b][1])]);
    }
    return out;
  });
  const nbrs = pieces.map((pc, k) => { const nb: number[][] = pc.start.map(() => []); for (const [a, b] of edges[k]) { nb[a].push(b); nb[b].push(a); } return nb; });
  const pushOut = () => {
    pieces.forEach((pc) => pc.start.forEach((q, i) => {
      if (pc.fixed.has(i)) return;
      for (const s of clearOf) { const hit = s(q, 0.06); if (hit && hit.h < clear) for (let k = 0; k < 3; k++) q[k] = hit.p[k] + hit.n[k] * clear; }
      // Off the garment's outside: by `clear` away from its seam, by a layer's breadth near it.
      // Only over or under it, not out past its edge (on past a cuff, pushed off the edge, a sleeve's first rows were all drawn up to it).
      if (garment) { const c = pc.farFromSeam.has(i) ? clear : NEAR_SEAM, hit = garment(q, 0.05); if (hit && hit.h < c && hit.side < 0.5 * c) for (let k = 0; k < 3; k++) q[k] = hit.p[k] + hit.n[k] * c; }
    }));
  };
  for (let it = 0; it < passes; it++) {
    pieces.forEach((pc, k) => {
      const p = pc.start;
      for (const [a, b, l] of edges[k]) {
        const wa = pc.fixed.has(a) ? 0 : 1, wb = pc.fixed.has(b) ? 0 : 1;
        if (!wa && !wb) continue;
        const d = sub(p[b], p[a]), dl = len(d);
        if (dl < 1e-12) continue;
        const c = (dl - l) / dl / (wa + wb);
        for (let q = 0; q < 3; q++) { p[a][q] += wa * c * d[q]; p[b][q] -= wb * c * d[q]; }
      }
    });
    // Joins drawn shut, more firmly as the passes go.
    const w = Math.min(1, (it + 1) / (0.6 * passes));
    for (const [ka, a, kb, b] of pairs) {
      const A = pieces[ka], B = pieces[kb], pa = A.start[a], pb = B.start[b];
      const wa = A.fixed.has(a) ? 0 : 1, wb = B.fixed.has(b) ? 0 : 1;
      if (!wa && !wb) continue;
      const d = sub(pb, pa), c = (0.5 * w) / (wa + wb);
      for (let q = 0; q < 3; q++) { pa[q] += wa * c * 2 * d[q]; pb[q] -= wb * c * 2 * d[q]; }
    }
    // Kept smooth as it is drawn (cloth bends, it does not crumple under its own
    // lengths): drawn to its cut lengths alone, a sleeve folded through itself.
    if (SMOOTH > 0) pieces.forEach((pc, k) => {
      const was = pc.start.map((q) => q.slice());
      nbrs[k].forEach((nb, i) => {
        if (pc.fixed.has(i) || !nb.length) return;
        for (let q = 0; q < 3; q++) { let m = 0; for (const j of nb) m += was[j][q]; pc.start[i][q] += SMOOTH * (m / nb.length - was[i][q]); }
      });
    });
    if (it % 6 === 5 || it === passes - 1) pushOut();
  }
  return untangle(pieces, pushOut);
}

/** Whether segment p-q passes through triangle a-b-c (not at its ends). */
function segThroughTri(p: V3, q: V3, a: V3, b: V3, c: V3): boolean {
  const e1 = sub(b, a), e2 = sub(c, a), d = sub(q, p), h = cross(d, e2), det = dot(e1, h);
  if (Math.abs(det) < 1e-14) return false;
  const f = 1 / det, s0 = sub(p, a), u = f * dot(s0, h);
  if (u < 0 || u > 1) return false;
  const qv = cross(s0, e1), v = f * dot(d, qv);
  if (v < 0 || u + v > 1) return false;
  const t = f * dot(e2, qv);
  return t > 1e-6 && t < 1 - 1e-6;
}

/** At most this many passes putting right fitted pieces started through themselves or each other. */
const UNTANGLE_PASSES = 120;

/**
 * Fitted pieces started through themselves or each other, put right: each
 * point of an edge through a triangle it is not on, and the triangle's
 * corners, drawn halfway toward the mean of the points it shares a triangle
 * with (its sewn side held), and kept clear again, until nothing crosses.
 */
export function untangle(pieces: FitRelaxPiece[], keepClear: () => void = () => {}): boolean {
  const base: number[] = [];
  let total = 0;
  for (const pc of pieces) { base.push(total); total += pc.start.length; }
  const pos = (g: number) => { let k = pieces.length - 1; while (base[k] > g) k--; return pieces[k].start[g - base[k]]; };
  const fixed = (g: number) => { let k = pieces.length - 1; while (base[k] > g) k--; return pieces[k].fixed.has(g - base[k]); };
  const tris: number[] = [], nbr: Set<number>[] = Array.from({ length: total }, () => new Set());
  pieces.forEach((pc, k) => { for (let t = 0; t < pc.tris.length; t += 3) { const tr = [0, 1, 2].map((e) => base[k] + pc.tris[t + e]); tris.push(...tr); for (const a of tr) for (const b of tr) if (a !== b) nbr[a].add(b); } });
  // Points joined (one place in the end) are not crossing each other's cloth.
  const edges: [number, number][] = [];
  for (let a = 0; a < total; a++) for (const b of nbr[a]) if (a < b) edges.push([a, b]);
  const nt = tris.length / 3, cell = 0.02;
  for (let it = 0; it < UNTANGLE_PASSES; it++) {
    const grid = new Map<string, number[]>();
    for (let t = 0; t < nt; t++) {
      const P = [0, 1, 2].map((e) => pos(tris[3 * t + e]));
      const lo = [0, 1, 2].map((k) => Math.floor(Math.min(P[0][k], P[1][k], P[2][k]) / cell)), hi = [0, 1, 2].map((k) => Math.floor(Math.max(P[0][k], P[1][k], P[2][k]) / cell));
      for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let k = lo[2]; k <= hi[2]; k++) { const key = `${i},${j},${k}`; (grid.get(key) ?? grid.set(key, []).get(key)!).push(t); }
    }
    const hit = new Set<number>();
    for (const [a, b] of edges) {
      const pa = pos(a), pb = pos(b), seen = new Set<number>();
      const lo = [0, 1, 2].map((k) => Math.floor(Math.min(pa[k], pb[k]) / cell)), hi = [0, 1, 2].map((k) => Math.floor(Math.max(pa[k], pb[k]) / cell));
      for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let k = lo[2]; k <= hi[2]; k++) for (const t of grid.get(`${i},${j},${k}`) ?? []) {
        if (seen.has(t)) continue;
        seen.add(t);
        const x = tris[3 * t], y = tris[3 * t + 1], z = tris[3 * t + 2];
        if (x === a || y === a || z === a || x === b || y === b || z === b) continue;
        if (segThroughTri(pa, pb, pos(x), pos(y), pos(z))) for (const v of [a, b, x, y, z]) hit.add(v);
      }
    }
    if (!hit.size) return true;
    const was = new Map([...hit].map((v) => [v, pos(v).slice()]));
    for (const v of hit) {
      if (fixed(v)) continue;
      const nb = [...nbr[v]], q = pos(v), mean = [0, 0, 0];
      for (const w of nb) { const p = was.get(w) ?? pos(w); for (let k = 0; k < 3; k++) mean[k] += p[k] / nb.length; }
      for (let k = 0; k < 3; k++) q[k] = 0.5 * was.get(v)![k] + 0.5 * mean[k];
    }
    keepClear();
  }
  return false;
}

/**
 * Pieces worn over their part pushed back over the line they are sewn to
 * (GarmentAttachment.pushedBack), as a hand pushes a hood back: each one's
 * point furthest the way it goes from its seam drawn back over the seam on the
 * side it leans to, to where it would lie folded back about it (as far the
 * other side), before the scene starts; the cloth follows as it does, and settles.
 * `groups` the model's, `tacks` its held tacks (a fitted piece's seam), `x`
 * its particles (world, flat).
 */
export function pushedBackPulls(
  groups: { particles: number[]; flat?: { source?: string } }[], tacks: { particle: number; lift?: boolean }[], x: ArrayLike<number>, entries: Set<number>,
): { particle: number; to: number[]; via?: number[][] }[] {
  const tacked = new Set(tacks.filter((t) => !t.lift).map((t) => t.particle));
  const P = (i: number) => [x[3 * i], x[3 * i + 1], x[3 * i + 2]];
  const out: { particle: number; to: number[]; via?: number[][] }[] = [];
  for (const g of groups) {
    const m = g.flat?.source?.match(/^attached\.(\d+)$/);
    if (!m || !entries.has(Number(m[1]))) continue;
    const seam = g.particles.filter((p) => tacked.has(p)).map(P);
    if (seam.length < 2) continue;
    const mid = [0, 1, 2].map((k) => seam.reduce((s, q) => s + q[k], 0) / seam.length);
    // Its far point: furthest the way it goes from its seam (a hood's crown, over the head).
    const free = g.particles.filter((p) => !tacked.has(p));
    if (!free.length) continue;
    const cen = [0, 1, 2].map((k) => free.reduce((acc, p) => acc + x[3 * p + k], 0) / free.length), goes = sub(cen, mid), gl = len(goes) || 1;
    let far = -1, best = -Infinity;
    for (const p of free) { const d = dot(sub(P(p), mid), goes) / gl; if (d > best) { best = d; far = p; } }
    // Turned back about the seam on the side it leans to (a hood's nape, behind the neck).
    const lean = sub(P(far), mid);
    lean[2] = 0;
    let root = seam[0], rb = -Infinity;
    for (const sp of seam) { const d = dot(sub(sp, mid), lean); if (d > rb) { rb = d; root = sp; } }
    if (far < 0) continue;
    // Out from the seam's middle, level: the side of the line the piece goes over to.
    const outv = sub(root, mid);
    outv[2] = 0;
    const ol = len(outv) || 1, o = outv.map((v) => v / ol);
    // Held by that point, as a hand takes a hood by its crown: back from where
    // it is, clear of what it is over, round behind the seam, then down past it
    // as far as it was up, a little off what it lies on. (Drawn straight to its
    // place, a hood's crown went through the back of the head; held by several
    // points at once, the solver crawled.)
    const q = P(far), rel = sub(q, root), r = len(rel);
    const via = [q.map((v, c) => v + o[c] * r * 0.6), root.map((v, c) => v + o[c] * r * 0.9 + rel[c] * 0.3)];
    out.push({ particle: far, to: root.map((v, c) => v - rel[c] + o[c] * PUSHED_OFF), via });
  }
  return out;
}

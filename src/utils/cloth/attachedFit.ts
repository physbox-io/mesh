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
import { contourStep, edgeStep, findCrossings, regionStep, untangleMesh } from './clothUntangle';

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

/**
 * A pushed-back fitted piece (e.g. a hood with `up: false`) draped smoothly
 * down behind its line at start rather than worn up over the head and yanked
 * back: integrates a unit-speed path of length `away` from `onLine` that
 * sweeps front/side points around the outside of the neck/limb toward
 * `backDir` (+Y in form frame) and hangs straight down `-t0` clear of the
 * upper back and shoulders, preserving cut UV lengths so `relaxFitted`
 * settles it with 0 crossings and low strain.
 */
export function fitPointBack(
  axis: FitAxis, onLine: number[], away: number, _along: number, backDir: number[], off = 0, sideSign = 0, cowlLift = 0,
): { p: number[]; c: number[] } {
  const p0 = axis.fromWorld(onLine), { path, s0 } = axis;
  const c0 = path.at(s0), t0 = path.tangent(s0);
  const bProj = sub(backDir, t0.map((v) => v * dot(backDir, t0)));
  const bl = len(bProj);
  const back = bl > 1e-6 ? bProj.map((v) => v / bl) : [0, 1, 0];
  const left = cross(back, t0);
  const rel0 = sub(p0, c0);
  const rad0 = sub(rel0, t0.map((v) => v * dot(rel0, t0)));
  const r0 = Math.max(1e-4, len(rad0));
  const u0 = rad0.map((v) => v / r0);
  const q = p0.map((v, k) => v + u0[k] * off);
  const steps = Math.max(1, Math.ceil(away / 0.02));
  const ds = away / steps;
  for (let st = 0; st < steps && away > 1e-9; st++) {
    const v = sub(q, c0), h = dot(v, t0);
    const vr = sub(v, t0.map((x) => x * h));
    const r = Math.max(1e-4, len(vr));
    const ur = vr.map((x) => x / r);
    let phi = Math.atan2(dot(vr, left), dot(vr, back));
    if (Math.abs(phi) > Math.PI - 0.08 && sideSign !== 0) phi = sideSign * Math.abs(phi);
    const sgn = phi > 1e-6 ? 1 : phi < -1e-6 ? -1 : sideSign;
    // Unit tangent toward phi = 0 (sweeping around the outside of the neck toward the back).
    const tTowardBack = back.map((b, k) => (Math.sin(phi) * b - Math.cos(phi) * left[k]) * sgn);
    const wSweep = Math.sin(Math.abs(phi) / 2);
    const cosHalf = Math.cos(phi / 2);
    const wDown = cosHalf * cosHalf;
    const wUp = cowlLift * Math.max(0, -Math.cos(phi));
    // Clear the neck/shoulders at the sides and the upper back (which curves behind the nape) at the back.
    const rTarget = r0 + off + (cowlLift > 0 ? 0.035 : 0.03) + 0.065 * Math.max(0, Math.cos(phi));
    const wOut = r < rTarget ? Math.min(1.2, (rTarget - r) / 0.04) : 0;
    const dir = [0, 1, 2].map((k) => tTowardBack[k] * wSweep + t0[k] * (wUp - wDown) + ur[k] * wOut);
    const dl = len(dir) || 1;
    for (let k = 0; k < 3; k++) q[k] += (dir[k] / dl) * ds;
  }
  const vEnd = sub(q, c0), hEnd = dot(vEnd, t0);
  const cEnd = c0.map((v, k) => v + t0[k] * hEnd);
  return { p: axis.toWorld(q), c: axis.toWorld(cEnd) };
}

/** The host garment's surface, for keeping attached pieces from crossing it. */
export interface HostMesh {
  x: number[][];
  tris: number[];
  normalOf: (p: number) => number[];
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
  /** Host triangle corners each tacked local vertex is joined to (not counted as a crossing). */
  tackTris?: Map<number, number[]>;
}

/**
 * Fitted pieces drawn toward their cut lengths, their joins (`pairs`: piece
 * and point to piece and point) closed, each point kept `clear` off the form
 * (`clearOf`: the nearest point of a surface and its outward normal) and off
 * the garment where it is not near its seam. Whether they end clear of each other
 * and the host garment.
 */
export function relaxFitted(
  pieces: FitRelaxPiece[], pairs: [number, number, number, number][],
  clearOf: ((q: number[], reach?: number) => { p: number[]; n: number[]; h: number } | null)[], garment: ((q: number[], reach?: number) => { p: number[]; n: number[]; h: number; side: number } | null) | null,
  clear: number, passes = 150, host?: HostMesh,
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
  const pushOut = (only?: Set<number>) => {
    let base = 0;
    pieces.forEach((pc) => {
      pc.start.forEach((q, i) => {
        if (pc.fixed.has(i) || (only && !only.has(base + i))) return;
        for (const s of clearOf) { const hit = s(q, 0.06); if (hit && hit.h < clear) for (let k = 0; k < 3; k++) q[k] = hit.p[k] + hit.n[k] * clear; }
        // Off the garment's outside: by `clear` away from its seam, by a layer's breadth near it.
        // Only over or under it, not out past its edge (on past a cuff, pushed off the edge, a sleeve's first rows were all drawn up to it).
        if (garment) { const c = pc.farFromSeam.has(i) ? clear : NEAR_SEAM, hit = garment(q, 0.06); if (hit && hit.h < c && hit.side < Math.max(0.004, c)) for (let k = 0; k < 3; k++) q[k] = hit.p[k] + hit.n[k] * c; }
      });
      base += pc.start.length;
    });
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
  let ok = untangle(pieces, pushOut, host, HOST_CLEAR, pairs);
  const savedAfterFirst = !ok ? pieces.map((pc) => pc.start.map((q) => q.slice())) : null;
  for (let retry = 0; retry < 6 && !ok; retry++) {
    for (let s = 0; s < 4; s++) {
      pieces.forEach((pc, k) => {
        const was = pc.start.map((q) => q.slice());
        nbrs[k].forEach((nb, i) => {
          if (pc.fixed.has(i) || !nb.length) return;
          for (let q = 0; q < 3; q++) { let m = 0; for (const j of nb) m += was[j][q]; pc.start[i][q] = 0.5 * was[i][q] + 0.5 * (m / nb.length); }
        });
      });
      for (const [ka, a, kb, b] of pairs) {
        const A = pieces[ka], B = pieces[kb], pa = A.start[a], pb = B.start[b];
        const wa = A.fixed.has(a) ? 0 : 1, wb = B.fixed.has(b) ? 0 : 1;
        if (!wa && !wb) continue;
        const d = sub(pb, pa), c = 0.5 / (wa + wb);
        for (let q = 0; q < 3; q++) { pa[q] += wa * c * 2 * d[q]; pb[q] -= wb * c * 2 * d[q]; }
      }
    }
    pushOut();
    ok = untangle(pieces, () => {}, host, HOST_CLEAR, pairs);
  }
  if (!ok && savedAfterFirst) {
    pieces.forEach((pc, k) => {
      for (let i = 0; i < pc.start.length; i++) {
        pc.start[i][0] = savedAfterFirst[k][i][0];
        pc.start[i][1] = savedAfterFirst[k][i][1];
        pc.start[i][2] = savedAfterFirst[k][i][2];
      }
    });
  }
  return ok;
}

/** Whether segment p-q passes strictly through triangle a-b-c (not at its ends). */
function segThroughTri(p: V3, q: V3, a: V3, b: V3, c: V3): boolean {
  const e1 = sub(b, a), e2 = sub(c, a), d = sub(q, p), h = cross(d, e2), det = dot(e1, h);
  if (Math.abs(det) < 1e-18) return false;
  const f = 1 / det, s0 = sub(p, a), u = f * dot(s0, h);
  if (u <= 0 || u >= 1) return false;
  const qv = cross(s0, e1), v = f * dot(d, qv);
  if (v <= 0 || u + v >= 1) return false;
  const t = f * dot(e2, qv);
  return t > 0 && t < 1;
}

/** At most this many passes putting right fitted pieces started through themselves, each other, or the host. */
const UNTANGLE_PASSES = 120;
/** How far clear of a crossed host triangle plane an offending attached vertex is lifted, metres. */
const HOST_CLEAR = 0.005;

/**
 * Fitted pieces started through themselves, each other, or the host garment, put right:
 * self-crossings draw offending vertices halfway toward their neighbour mean, host crossings
 * lift offending vertices outward along the crossed host normal (its sewn side held),
 * and kept clear again, until nothing crosses.
 */
export function untangle(pieces: FitRelaxPiece[], keepClear: (moved?: Set<number>) => void = () => {}, host?: HostMesh, hostClear = HOST_CLEAR, pairs: [number, number, number, number][] = []): boolean {
  const base: number[] = [];
  let total = 0;
  for (const pc of pieces) { base.push(total); total += pc.start.length; }
  const uf = Int32Array.from({ length: total }, (_, i) => i);
  const rootOf = (i: number): number => { while (uf[i] !== i) { uf[i] = uf[uf[i]]; i = uf[i]; } return i; };
  for (const [ka, a, kb, b] of pairs) {
    const ra = rootOf(base[ka] + a), rb = rootOf(base[kb] + b);
    if (ra !== rb) uf[ra] = rb;
  }
  const pos = (g: number) => { let k = pieces.length - 1; while (base[k] > g) k--; return pieces[k].start[g - base[k]]; };
  const fixed = (g: number) => { let k = pieces.length - 1; while (base[k] > g) k--; return pieces[k].fixed.has(g - base[k]); };
  const tacked = new Map<number, number[]>();
  pieces.forEach((pc, k) => { if (pc.tackTris) for (const [loc, tri] of pc.tackTris) tacked.set(base[k] + loc, tri); });
  const tackJoined = (verts: number[], hostIds: number[]) => {
    if (!tacked.size) return false;
    for (const v of verts) {
      const tr = tacked.get(v);
      if (tr) for (const h of hostIds) if (tr.includes(h)) return true;
    }
    return false;
  };
  const tris: number[] = [], nbr: Set<number>[] = Array.from({ length: total }, () => new Set());
  pieces.forEach((pc, k) => { for (let t = 0; t < pc.tris.length; t += 3) { const tr = [0, 1, 2].map((e) => base[k] + pc.tris[t + e]); tris.push(...tr); for (const a of tr) for (const b of tr) if (a !== b) nbr[a].add(b); } });
  // Points joined (one place in the end) are not crossing each other's cloth.
  const edges: [number, number][] = [];
  for (let a = 0; a < total; a++) for (const b of nbr[a]) if (a < b) edges.push([a, b]);
  const nt = tris.length / 3, cell = 0.02;

  // Spatial grid & edges of host triangles near the pieces, built once since host is static.
  const hostGrid = new Map<string, number[]>();
  const hostEdges: [number, number][] = [];
  const hostTriNrm: number[][] = [];
  if (host && host.tris.length && total > 0) {
    const pLo = [Infinity, Infinity, Infinity], pHi = [-Infinity, -Infinity, -Infinity];
    for (let g = 0; g < total; g++) { const p = pos(g); for (let k = 0; k < 3; k++) { pLo[k] = Math.min(pLo[k], p[k]); pHi[k] = Math.max(pHi[k], p[k]); } }
    const pad = 0.25;
    const hEdgeSeen = new Set<string>();
    const hnt = host.tris.length / 3;
    for (let t = 0; t < hnt; t++) {
      const i0 = host.tris[3 * t], i1 = host.tris[3 * t + 1], i2 = host.tris[3 * t + 2];
      const P = [host.x[i0], host.x[i1], host.x[i2]];
      let outside = false;
      for (let k = 0; k < 3; k++) {
        const lo = Math.min(P[0][k], P[1][k], P[2][k]), hi = Math.max(P[0][k], P[1][k], P[2][k]);
        if (hi < pLo[k] - pad || lo > pHi[k] + pad) { outside = true; break; }
      }
      if (outside) { hostTriNrm.push([0, 0, 1]); continue; }
      const lo = [0, 1, 2].map((k) => Math.floor(Math.min(P[0][k], P[1][k], P[2][k]) / cell));
      const hi = [0, 1, 2].map((k) => Math.floor(Math.max(P[0][k], P[1][k], P[2][k]) / cell));
      for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let k = lo[2]; k <= hi[2]; k++) {
        const key = `${i},${j},${k}`;
        (hostGrid.get(key) ?? hostGrid.set(key, []).get(key)!).push(t);
      }
      const fn = cross(sub(P[1], P[0]), sub(P[2], P[0])), fl = len(fn);
      const avg = [0, 1, 2].map((k) => host.normalOf(i0)[k] + host.normalOf(i1)[k] + host.normalOf(i2)[k]);
      const al = len(avg);
      let n = fl > 1e-14 ? fn.map((v) => v / fl) : (al > 1e-12 ? avg.map((v) => v / al) : [0, 0, 1]);
      if (dot(n, avg) < 0) n = n.map((v) => -v);
      hostTriNrm.push(n);
      for (const [u, v] of [[i0, i1], [i1, i2], [i2, i0]]) {
        const key = u < v ? `${u},${v}` : `${v},${u}`;
        if (!hEdgeSeen.has(key)) { hEdgeSeen.add(key); hostEdges.push([u, v]); }
      }
    }
  }

  for (let it = 0; it < UNTANGLE_PASSES; it++) {
    const grid = new Map<string, number[]>();
    const curLo = [Infinity, Infinity, Infinity], curHi = [-Infinity, -Infinity, -Infinity];
    for (let t = 0; t < nt; t++) {
      const P = [0, 1, 2].map((e) => pos(tris[3 * t + e]));
      const tLo = [0, 1, 2].map((k) => Math.min(P[0][k], P[1][k], P[2][k])), tHi = [0, 1, 2].map((k) => Math.max(P[0][k], P[1][k], P[2][k]));
      for (let k = 0; k < 3; k++) { curLo[k] = Math.min(curLo[k], tLo[k]); curHi[k] = Math.max(curHi[k], tHi[k]); }
      const lo = tLo.map((v) => Math.floor(v / cell)), hi = tHi.map((v) => Math.floor(v / cell));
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
        const ra = rootOf(a), rb = rootOf(b), rx = rootOf(x), ry = rootOf(y), rz = rootOf(z);
        if (rx === ra || ry === ra || rz === ra || rx === rb || ry === rb || rz === rb) continue;
        if (segThroughTri(pa, pb, pos(x), pos(y), pos(z))) for (const v of [a, b, x, y, z]) hit.add(v);
      }
    }
    const hostPush = new Map<number, { sum: number[]; cnt: number }>();
    const addPush = (v: number, dx: number[]) => {
      if (fixed(v)) return;
      const e = hostPush.get(v) ?? hostPush.set(v, { sum: [0, 0, 0], cnt: 0 }).get(v)!;
      for (let k = 0; k < 3; k++) e.sum[k] += dx[k];
      e.cnt++;
    };
    let hostCrossCount = 0;
    if (host && hostGrid.size) {
      // Attached edges crossing host triangles.
      for (const [a, b] of edges) {
        const pa = pos(a), pb = pos(b), seen = new Set<number>();
        const lo = [0, 1, 2].map((k) => Math.floor(Math.min(pa[k], pb[k]) / cell)), hi = [0, 1, 2].map((k) => Math.floor(Math.max(pa[k], pb[k]) / cell));
        for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let k = lo[2]; k <= hi[2]; k++) for (const t of hostGrid.get(`${i},${j},${k}`) ?? []) {
          if (seen.has(t)) continue;
          seen.add(t);
          const i0 = host.tris[3 * t], i1 = host.tris[3 * t + 1], i2 = host.tris[3 * t + 2];
          if (tackJoined([a, b], [i0, i1, i2])) continue;
          if (!segThroughTri(pa, pb, host.x[i0], host.x[i1], host.x[i2])) continue;
          hostCrossCount++;
          const n = hostTriNrm[t], p0 = host.x[i0];
          const ha = dot(sub(pa, p0), n), hb = dot(sub(pb, p0), n);
          let pushed = false;
          if (ha < hostClear && !fixed(a)) { addPush(a, n.map((c) => c * (hostClear - ha))); pushed = true; }
          if (hb < hostClear && !fixed(b)) { addPush(b, n.map((c) => c * (hostClear - hb))); pushed = true; }
          if (!pushed) {
            if (!fixed(a)) addPush(a, n.map((c) => c * hostClear));
            if (!fixed(b)) addPush(b, n.map((c) => c * hostClear));
          }
        }
      }
      // Host edges crossing attached triangles.
      for (const [h0, h1] of hostEdges) {
        const p0 = host.x[h0], p1 = host.x[h1];
        if (Math.max(p0[0], p1[0]) < curLo[0] || Math.min(p0[0], p1[0]) > curHi[0] ||
            Math.max(p0[1], p1[1]) < curLo[1] || Math.min(p0[1], p1[1]) > curHi[1] ||
            Math.max(p0[2], p1[2]) < curLo[2] || Math.min(p0[2], p1[2]) > curHi[2]) continue;
        const seen = new Set<number>();
        const lo = [0, 1, 2].map((k) => Math.floor(Math.min(p0[k], p1[k]) / cell)), hi = [0, 1, 2].map((k) => Math.floor(Math.max(p0[k], p1[k]) / cell));
        for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let k = lo[2]; k <= hi[2]; k++) for (const t of grid.get(`${i},${j},${k}`) ?? []) {
          if (seen.has(t)) continue;
          seen.add(t);
          const a = tris[3 * t], b = tris[3 * t + 1], c = tris[3 * t + 2];
          if (tackJoined([a, b, c], [h0, h1])) continue;
          if (!segThroughTri(p0, p1, pos(a), pos(b), pos(c))) continue;
          hostCrossCount++;
          const n0 = host.normalOf(h0), n1 = host.normalOf(h1);
          const nav = [n0[0] + n1[0], n0[1] + n1[1], n0[2] + n1[2]], nl = len(nav);
          const n = nl > 1e-12 ? nav.map((v) => v / nl) : [0, 0, 1];
          const hRef = Math.max(dot(p0, n), dot(p1, n));
          for (const v of [a, b, c]) {
            const hv = dot(pos(v), n);
            if (hv < hRef + hostClear) addPush(v, n.map((q) => q * (hRef + hostClear - hv)));
          }
        }
      }
    }
    if (!hit.size && !hostCrossCount) return true;
    const smooth = new Set(hit);
    if (it >= 10 && smooth.size) {
      const expand = it >= 40 ? 2 : 1;
      for (let r = 0; r < expand; r++) for (const v of [...smooth]) for (const w of nbr[v]) smooth.add(w);
    }
    const moved = new Set<number>();
    const was = new Map([...smooth].map((v) => [v, pos(v).slice()]));
    for (const v of smooth) {
      if (fixed(v)) continue;
      moved.add(v);
      const nb = [...nbr[v]], q = pos(v), mean = [0, 0, 0];
      for (const w of nb) { const p = was.get(w) ?? pos(w); for (let k = 0; k < 3; k++) mean[k] += p[k] / nb.length; }
      for (let k = 0; k < 3; k++) q[k] = 0.5 * was.get(v)![k] + 0.5 * mean[k];
    }
    for (const [v, { sum, cnt }] of hostPush) {
      moved.add(v);
      const q = pos(v);
      for (let k = 0; k < 3; k++) q[k] += sum[k] / cnt;
    }
    for (const [ka, a, kb, b] of pairs) {
      const ga = base[ka] + a, gb = base[kb] + b;
      if (!moved.has(ga) && !moved.has(gb)) continue;
      const wa = fixed(ga) ? 0 : 1, wb = fixed(gb) ? 0 : 1;
      if (!wa && !wb) continue;
      const pa = pos(ga), pb = pos(gb), d = sub(pb, pa), c = 0.5 / (wa + wb);
      for (let k = 0; k < 3; k++) { pa[k] += wa * c * 2 * d[k]; pb[k] -= wb * c * 2 * d[k]; }
      if (wa) moved.add(ga);
      if (wb) moved.add(gb);
    }
    keepClear(moved);
  }
  // Fallback: contour/region/edge untangling (Volino & Magnenat-Thalmann) on remaining
  // crossings, holding sewn vertices and host triangles fixed.
  if (total > 0) {
    const hostMap = new Map<number, number>();
    const T = tris.slice();
    if (host && hostGrid.size) {
      // Only include host triangles overlapping the pieces' bounding box (+2 cm pad),
      // instead of the entire garment host mesh.
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let g = 0; g < total; g++) {
        const p = pos(g);
        for (let k = 0; k < 3; k++) {
          if (p[k] < lo[k]) lo[k] = p[k];
          if (p[k] > hi[k]) hi[k] = p[k];
        }
      }
      const pad = 0.02;
      const usedHostTris = new Set<number>();
      for (const list of hostGrid.values()) {
        for (const t of list) {
          if (usedHostTris.has(t)) continue;
          const a = host.x[host.tris[3 * t]], b = host.x[host.tris[3 * t + 1]], c = host.x[host.tris[3 * t + 2]];
          if (
            Math.max(a[0], b[0], c[0]) < lo[0] - pad || Math.min(a[0], b[0], c[0]) > hi[0] + pad ||
            Math.max(a[1], b[1], c[1]) < lo[1] - pad || Math.min(a[1], b[1], c[1]) > hi[1] + pad ||
            Math.max(a[2], b[2], c[2]) < lo[2] - pad || Math.min(a[2], b[2], c[2]) > hi[2] + pad
          ) continue;
          usedHostTris.add(t);
        }
      }
      for (const t of usedHostTris) {
        for (let e = 0; e < 3; e++) {
          const hp = host.tris[3 * t + e];
          let hiIdx = hostMap.get(hp);
          if (hiIdx === undefined) { hiIdx = total + hostMap.size; hostMap.set(hp, hiIdx); }
          T.push(hiIdx);
        }
      }
    }
    const nAll = total + hostMap.size;
    const X = new Float64Array(3 * nAll), w = new Float64Array(nAll);
    for (let g = 0; g < total; g++) {
      const p = pos(g);
      X[3 * g] = p[0]; X[3 * g + 1] = p[1]; X[3 * g + 2] = p[2];
      w[g] = fixed(g) ? 0 : 1;
    }
    if (host) for (const [hp, hi] of hostMap) {
      const p = host.x[hp];
      X[3 * hi] = p[0]; X[3 * hi + 1] = p[1]; X[3 * hi + 2] = p[2];
    }
    const stitchPairs: number[] = [];
    for (const [ka, a, kb, b] of pairs) stitchPairs.push(base[ka] + a, base[kb] + b);
    for (const [v, hTri] of tacked) {
      for (const hp of hTri) {
        const hi = hostMap.get(hp);
        if (hi !== undefined) stitchPairs.push(v, hi);
      }
    }
    const um = untangleMesh(nAll, Int32Array.from(T), stitchPairs);
    let cx = findCrossings(X, um);
    if (!cx.length) return true;
    const initC = cx.length;
    let bestC = initC;
    const bestX = X.slice(0, 3 * total);
    const dx = new Float64Array(3 * nAll), count = new Float64Array(nAll);
    const modes = [contourStep, regionStep, edgeStep];
    for (let it = 0, mode = 0; it < 120 && cx.length && mode < modes.length; it++) {
      if (!modes[mode](X, w, um, cx, 0.0025, dx, count)) { mode++; continue; }
      for (let k = 0; k < 3 * total; k++) X[k] += dx[k];
      // Keep sewn inter-piece seam pairs welded so the two halves never tear apart during untangling.
      for (const [ka, a, kb, b] of pairs) {
        const ga = base[ka] + a, gb = base[kb] + b;
        const wa = w[ga], wb = w[gb], ws = wa + wb;
        if (!ws) continue;
        const a3 = 3 * ga, b3 = 3 * gb;
        const mx = (X[a3] * wb + X[b3] * wa) / ws;
        const my = (X[a3 + 1] * wb + X[b3 + 1] * wa) / ws;
        const mz = (X[a3 + 2] * wb + X[b3 + 2] * wa) / ws;
        if (wa) { X[a3] = mx; X[a3 + 1] = my; X[a3 + 2] = mz; }
        if (wb) { X[b3] = mx; X[b3 + 1] = my; X[b3 + 2] = mz; }
      }
      cx = findCrossings(X, um);
      if (cx.length < bestC) { bestC = cx.length; bestX.set(X.subarray(0, 3 * total), 0); }
    }
    if (bestC < initC) {
      for (let g = 0; g < total; g++) {
        if (fixed(g)) continue;
        const p = pos(g);
        p[0] = bestX[3 * g]; p[1] = bestX[3 * g + 1]; p[2] = bestX[3 * g + 2];
      }
      if (bestC === 0) return true;
    }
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
